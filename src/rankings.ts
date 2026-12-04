import { Hono } from "hono";
import { placements } from "./profiles";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// Rankings (/rankings), seasons, the home page summary and site-wide search. All public.
//
// Records follow the same rules as player and team profiles:
// - a team gets every finished match it played (byes don't count);
// - a player gets a match if the site saved them as playing it (match_players), otherwise if they
//   were picked for that tournament entry (event_players), otherwise if they were on the team
//   when the result came in (older matches);
// - trophies (1st, 2nd, 3rd, top 4, top 8) come from where a team finished in a finished event,
//   and count for the players who were picked for it, or on the team when it ended.

export const rankings = new Hono<AppEnv>();

interface Season {
  id: number;
  name: string;
  started_at: number;
  ended_at: number | null;
}

interface MatchRow {
  id: number;
  event_id: number;
  round: number;
  team1_id: number | null;
  team2_id: number | null;
  score1: number | null;
  score2: number | null;
  winner_id: number | null;
  is_bye: number;
  status: string;
  updated_at: number;
  stage: string | null;
  bracket: string | null;
  label: string | null;
}

interface Line {
  wins: number;
  losses: number;
  maps_won: number;
  maps_lost: number;
  /** Trophy counts: titles, runner-up, 3rd place, top 4, top 8. */
  firsts: number;
  seconds: number;
  thirds: number;
  top4: number;
  top8: number;
}

const blank = (): Line => ({ wins: 0, losses: 0, maps_won: 0, maps_lost: 0, firsts: 0, seconds: 0, thirds: 0, top4: 0, top8: 0 });

function addPlace(line: Line, place: number) {
  if (place === 1) line.firsts++;
  else if (place === 2) line.seconds++;
  else if (place === 3) line.thirds++;
  else if (place === 4) line.top4++;
  else if (place === 8) line.top8++;
}

const ids = (list: number[]) => JSON.stringify([...new Set(list)]);

export async function listSeasons(db: D1Database) {
  return (await db.prepare("SELECT id, name, started_at, ended_at FROM seasons ORDER BY started_at DESC, id DESC").all<Season>()).results;
}

/**
 * Team and player leaderboards. seasonId: a season's id, or null for all time.
 * Returns every team and player with at least one counted match or trophy.
 */
export async function computeRankings(db: D1Database, seasonId: number | null) {
  const evs = (
    await db
      .prepare(`SELECT id, kind, status, champion_id FROM events WHERE ?1 IS NULL OR season_id = ?1`)
      .bind(seasonId)
      .all<{ id: number; kind: string; status: string; champion_id: number | null }>()
  ).results;
  if (!evs.length) return { teams: [], players: [] };
  const eventIds = ids(evs.map((e) => e.id));

  const [matchRows, picks, saved, members, history] = await Promise.all([
    db
      .prepare(
        `SELECT id, event_id, round, team1_id, team2_id, score1, score2, winner_id, is_bye, status, updated_at, stage, bracket, label
           FROM matches WHERE event_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(eventIds)
      .all<MatchRow>(),
    db.prepare("SELECT event_id, team_id, user_id FROM event_players WHERE event_id IN (SELECT value FROM json_each(?))").bind(eventIds).all<{ event_id: number; team_id: number; user_id: number }>(),
    db
      .prepare(
        `SELECT mp.match_id, mp.team_id, mp.user_id FROM match_players mp JOIN matches m ON m.id = mp.match_id
          WHERE m.event_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(eventIds)
      .all<{ match_id: number; team_id: number; user_id: number }>(),
    db.prepare("SELECT team_id, user_id, joined_at FROM team_members").all<{ team_id: number; user_id: number; joined_at: number }>(),
    db.prepare("SELECT team_id, user_id, joined_at, left_at FROM team_history").all<{ team_id: number; user_id: number; joined_at: number; left_at: number }>(),
  ]);
  const all = matchRows.results;
  const played = all.filter((m) => m.status === "completed" && !m.is_bye && m.team1_id && m.team2_id);

  // Who was on each team, and when.
  const stints = new Map<number, { user_id: number; from: number; to: number | null }[]>();
  for (const s of [...members.results.map((m) => ({ ...m, left_at: null as number | null })), ...history.results]) {
    if (!stints.has(s.team_id)) stints.set(s.team_id, []);
    stints.get(s.team_id)!.push({ user_id: s.user_id, from: s.joined_at, to: s.left_at });
  }
  const onTeamAt = (teamId: number, at: number) =>
    [...new Set((stints.get(teamId) ?? []).filter((s) => s.from <= at && (s.to === null || s.to >= at)).map((s) => s.user_id))];

  const pickedBy = new Map<string, number[]>(); // "event:team" -> users picked for that entry
  const pickEvents = new Set<number>();
  for (const p of picks.results) {
    pickEvents.add(p.event_id);
    const k = `${p.event_id}:${p.team_id}`;
    if (!pickedBy.has(k)) pickedBy.set(k, []);
    pickedBy.get(k)!.push(p.user_id);
  }
  const savedBy = new Map<string, number[]>(); // "match:team" -> users saved as playing
  const savedMatches = new Set<number>();
  for (const s of saved.results) {
    savedMatches.add(s.match_id);
    const k = `${s.match_id}:${s.team_id}`;
    if (!savedBy.has(k)) savedBy.set(k, []);
    savedBy.get(k)!.push(s.user_id);
  }
  const playersFor = (m: MatchRow, teamId: number) =>
    savedMatches.has(m.id) ? savedBy.get(`${m.id}:${teamId}`) ?? []
    : pickEvents.has(m.event_id) ? pickedBy.get(`${m.event_id}:${teamId}`) ?? []
    : onTeamAt(teamId, m.updated_at);

  const teamLines = new Map<number, Line>();
  const playerLines = new Map<number, Line>();
  const line = (map: Map<number, Line>, id: number) => {
    if (!map.has(id)) map.set(id, blank());
    return map.get(id)!;
  };

  for (const m of played) {
    for (const [teamId, us, them] of [
      [m.team1_id!, m.score1 ?? 0, m.score2 ?? 0],
      [m.team2_id!, m.score2 ?? 0, m.score1 ?? 0],
    ] as const) {
      const won = m.winner_id === teamId;
      for (const l of [line(teamLines, teamId), ...playersFor(m, teamId).map((u) => line(playerLines, u))]) {
        if (won) l.wins++;
        else l.losses++;
        l.maps_won += us;
        l.maps_lost += them;
      }
    }
  }

  // Trophies from finished events.
  const byEvent = new Map<number, MatchRow[]>();
  for (const m of all) {
    if (!byEvent.has(m.event_id)) byEvent.set(m.event_id, []);
    byEvent.get(m.event_id)!.push(m);
  }
  for (const e of evs) {
    if (e.status !== "completed") continue;
    const ms = byEvent.get(e.id) ?? [];
    const finishedAt = ms.length ? Math.max(...ms.map((m) => m.updated_at)) : 0;
    for (const [teamId, place] of placements(e.kind, e.champion_id, ms)) {
      addPlace(line(teamLines, teamId), place);
      const users = pickEvents.has(e.id) ? pickedBy.get(`${e.id}:${teamId}`) ?? [] : onTeamAt(teamId, finishedAt);
      for (const u of users) addPlace(line(playerLines, u), place);
    }
  }

  // Names and pictures. 1v1 entries are hidden personal teams: they only count for the player.
  const [teamInfo, userInfo] = await Promise.all([
    db
      .prepare("SELECT id, name, tag, logo_at FROM teams WHERE solo_user_id IS NULL AND id IN (SELECT value FROM json_each(?))")
      .bind(ids([...teamLines.keys()]))
      .all<{ id: number; name: string; tag: string; logo_at: number | null }>(),
    db
      .prepare("SELECT id, username, ign, avatar_at, platform FROM users WHERE id IN (SELECT value FROM json_each(?))")
      .bind(ids([...playerLines.keys()]))
      .all<{ id: number; username: string; ign: string | null; avatar_at: number | null; platform: string | null }>(),
  ]);

  const byWins = (a: Line, b: Line) =>
    b.wins - a.wins || a.losses - b.losses || (b.maps_won - b.maps_lost) - (a.maps_won - a.maps_lost) || b.firsts - a.firsts;
  return {
    teams: teamInfo.results.map((t) => ({ ...t, ...teamLines.get(t.id)! })).sort(byWins),
    players: userInfo.results.map((u) => ({ ...u, ...playerLines.get(u.id)! })).sort(byWins),
  };
}

/** "current" (the running season, else all time), "all", or a season id. */
function pickSeason(param: string | undefined, seasons: Season[]) {
  if (param === "all") return null;
  if (param && param !== "current") {
    const s = seasons.find((x) => String(x.id) === param);
    return s ?? undefined;
  }
  return seasons.find((s) => s.ended_at === null) ?? null;
}

// ---- Leaderboards ----
rankings.get("/rankings", async (c) => {
  const db = c.env.DB;
  const seasons = await listSeasons(db);
  const season = pickSeason(c.req.query("season"), seasons);
  if (season === undefined) return fail(c, 404, "Season not found.");
  const { teams, players } = await computeRankings(db, season?.id ?? null);
  return c.json({ season, seasons, teams: teams.slice(0, 500), players: players.slice(0, 500) });
});

// ---- Seasons (public list) ----
rankings.get("/seasons", async (c) => {
  const db = c.env.DB;
  const seasons = await listSeasons(db);
  const counts = (
    await db.prepare("SELECT season_id, kind, COUNT(*) AS n FROM events WHERE season_id IS NOT NULL GROUP BY season_id, kind").all<{ season_id: number; kind: string; n: number }>()
  ).results;
  return c.json({
    seasons: seasons.map((s) => ({
      ...s,
      leagues: counts.find((x) => x.season_id === s.id && x.kind === "league")?.n ?? 0,
      tournaments: counts.find((x) => x.season_id === s.id && x.kind === "tournament")?.n ?? 0,
    })),
  });
});

// ---- Home page: what's on, recent results, champions and the top of the rankings ----
rankings.get("/home", async (c) => {
  const db = c.env.DB;
  const seasons = await listSeasons(db);
  const current = seasons.find((s) => s.ended_at === null) ?? null;
  const eventCols = `e.id, e.kind, e.name, e.status, e.starts_at, e.max_teams, e.best_of, e.team_size, e.game_mode, e.playoff_format,
    s.name AS season_name, (SELECT COUNT(*) FROM event_teams et WHERE et.event_id = e.id) AS team_count,
    e.logo_at, e.series_id, (SELECT logo_at FROM series WHERE id = e.series_id) AS series_logo_at,
    (SELECT is_partner FROM users WHERE id = e.organizer_id) AS partner`;
  const [counts, upcoming, live, results, champions] = await Promise.all([
    db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM users) AS players,
                (SELECT COUNT(*) FROM teams WHERE solo_user_id IS NULL) AS teams,
                (SELECT COUNT(*) FROM events WHERE status != 'completed') AS active_events,
                (SELECT COUNT(*) FROM matches WHERE status = 'completed' AND is_bye = 0) AS matches_played`,
      )
      .first<{ players: number; teams: number; active_events: number; matches_played: number }>(),
    db
      .prepare(
        `SELECT ${eventCols} FROM events e LEFT JOIN seasons s ON s.id = e.season_id WHERE e.status = 'registration'
          ORDER BY partner DESC, e.starts_at IS NULL, e.starts_at, e.created_at DESC LIMIT 8`,
      )
      .all(),
    db
      .prepare(
        `SELECT ${eventCols}, e.phase FROM events e LEFT JOIN seasons s ON s.id = e.season_id WHERE e.status = 'in_progress'
          ORDER BY partner DESC, COALESCE(e.started_at, e.created_at) DESC LIMIT 8`,
      )
      .all(),
    db
      .prepare(
        `SELECT m.id, m.event_id, e.name AS event_name, e.kind, m.label, m.stage, m.week, m.score1, m.score2, m.winner_id, m.updated_at,
                m.team1_id, COALESCE(u1.username, t1.name) AS team1_name, t1.tag AS team1_tag, t1.logo_at AS team1_logo_at,
                m.team2_id, COALESCE(u2.username, t2.name) AS team2_name, t2.tag AS team2_tag, t2.logo_at AS team2_logo_at,
                t1.solo_user_id AS team1_solo, t2.solo_user_id AS team2_solo, m.forfeit_team_id
           FROM matches m JOIN events e ON e.id = m.event_id
           JOIN teams t1 ON t1.id = m.team1_id LEFT JOIN users u1 ON u1.id = t1.solo_user_id
           JOIN teams t2 ON t2.id = m.team2_id LEFT JOIN users u2 ON u2.id = t2.solo_user_id
          WHERE m.status = 'completed' AND m.is_bye = 0
          ORDER BY m.updated_at DESC LIMIT 10`,
      )
      .all(),
    db
      .prepare(
        `SELECT e.id, e.kind, e.name, e.team_size, s.name AS season_name, ct.id AS team_id, COALESCE(cu.username, ct.name) AS champion_name,
                ct.tag AS champion_tag, ct.logo_at AS champion_logo_at, ct.solo_user_id AS champion_solo, cu.avatar_at AS champion_avatar_at,
                (SELECT MAX(updated_at) FROM matches WHERE event_id = e.id) AS finished_at
           FROM events e LEFT JOIN seasons s ON s.id = e.season_id
           JOIN teams ct ON ct.id = e.champion_id LEFT JOIN users cu ON cu.id = ct.solo_user_id
          WHERE e.status = 'completed'
          ORDER BY finished_at DESC LIMIT 6`,
      )
      .all(),
  ]);
  // Top 5 for the running season if it has any results yet, otherwise all time.
  let board = await computeRankings(db, current?.id ?? null);
  let boardSeason = current;
  if (current && !board.teams.length && !board.players.length) {
    board = await computeRankings(db, null);
    boardSeason = null;
  }
  return c.json({
    counts,
    season: current,
    upcoming: upcoming.results,
    live: live.results,
    results: results.results,
    champions: champions.results,
    top: { season: boardSeason, teams: board.teams.slice(0, 5), players: board.players.slice(0, 5) },
  });
});

// ---- Site-wide search: players, teams and events ----
const PER_KIND = 25;
rankings.get("/search", async (c) => {
  const db = c.env.DB;
  const q = String(c.req.query("q") ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
  if (q.length < 2) return c.json({ q, players: [], teams: [], events: [] });
  // Match anywhere in the name; % and _ typed by the user are matched literally.
  const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const starts = `${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const [players, teams, events] = await Promise.all([
    db
      .prepare(
        `SELECT id, username, ign, avatar_at, platform, play_role, looking_for_team FROM users
          WHERE username LIKE ?1 ESCAPE '\\' OR ign LIKE ?1 ESCAPE '\\'
          ORDER BY (username LIKE ?2 ESCAPE '\\' OR ign LIKE ?2 ESCAPE '\\') DESC, username COLLATE NOCASE LIMIT ${PER_KIND}`,
      )
      .bind(like, starts)
      .all(),
    db
      .prepare(
        `SELECT t.id, t.name, t.tag, t.logo_at, (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS members
           FROM teams t
          WHERE t.solo_user_id IS NULL AND (t.name LIKE ?1 ESCAPE '\\' OR t.tag LIKE ?1 ESCAPE '\\')
          ORDER BY (t.name LIKE ?2 ESCAPE '\\' OR t.tag LIKE ?2 ESCAPE '\\') DESC, t.name COLLATE NOCASE LIMIT ${PER_KIND}`,
      )
      .bind(like, starts)
      .all(),
    db
      .prepare(
        `SELECT e.id, e.kind, e.name, e.status, e.team_size, e.starts_at, s.name AS season_name,
                e.logo_at, e.series_id, (SELECT logo_at FROM series WHERE id = e.series_id) AS series_logo_at,
                (SELECT COUNT(*) FROM event_teams et WHERE et.event_id = e.id) AS team_count
           FROM events e LEFT JOIN seasons s ON s.id = e.season_id
          WHERE e.name LIKE ?1 ESCAPE '\\'
          ORDER BY CASE e.status WHEN 'registration' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END, e.created_at DESC LIMIT ${PER_KIND}`,
      )
      .bind(like)
      .all(),
  ]);
  return c.json({ q, players: players.results, teams: teams.results, events: events.results });
});

// ---- Admin: start, rename and end seasons (mounted under /api/admin, admins only) ----
export const adminSeasons = new Hono<AppEnv>();
const SEASON_NAME = /^[A-Za-z0-9][A-Za-z0-9 '&:.,!()#-]{1,39}$/;

adminSeasons.post("/seasons", async (c) => {
  const db = c.env.DB;
  const me = c.get("user")!;
  const body = await readJson(c);
  const name = String(body.name ?? "").trim().replace(/\s+/g, " ");
  if (!SEASON_NAME.test(name)) return fail(c, 400, "Season names are 2 to 40 letters, numbers, spaces and simple punctuation.");
  if (await db.prepare("SELECT 1 AS x FROM seasons WHERE name = ? COLLATE NOCASE").bind(name).first())
    return fail(c, 400, "There's already a season with that name.");
  const now = Date.now();
  // Starting a season ends the one running now. Optionally, events that don't have a season yet join the new one.
  const statements = [
    db.prepare("UPDATE seasons SET ended_at = ? WHERE ended_at IS NULL").bind(now),
    db.prepare("INSERT INTO seasons (name, started_at, created_by) VALUES (?, ?, ?)").bind(name, now, me.id),
  ];
  if (body.include_unassigned === true)
    statements.push(db.prepare("UPDATE events SET season_id = (SELECT id FROM seasons WHERE ended_at IS NULL) WHERE season_id IS NULL"));
  await db.batch(statements);
  return c.json({ ok: true }, 201);
});

adminSeasons.put("/seasons/:id", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const name = String(body.name ?? "").trim().replace(/\s+/g, " ");
  if (!SEASON_NAME.test(name)) return fail(c, 400, "Season names are 2 to 40 letters, numbers, spaces and simple punctuation.");
  if (await db.prepare("SELECT 1 AS x FROM seasons WHERE name = ? COLLATE NOCASE AND id != ?").bind(name, c.req.param("id")).first())
    return fail(c, 400, "There's already a season with that name.");
  const r = await db.prepare("UPDATE seasons SET name = ? WHERE id = ?").bind(name, c.req.param("id")).run();
  if (!r.meta.changes) return fail(c, 404, "Season not found.");
  return c.json({ ok: true });
});

adminSeasons.post("/seasons/:id/end", async (c) => {
  const r = await c.env.DB.prepare("UPDATE seasons SET ended_at = ? WHERE id = ? AND ended_at IS NULL").bind(Date.now(), c.req.param("id")).run();
  if (!r.meta.changes) return fail(c, 400, "That season isn't running.");
  return c.json({ ok: true });
});

// Move one event into a season (or out of seasons), e.g. to file events from before seasons existed.
adminSeasons.put("/events/:id/season", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const seasonId = body.season_id === null || body.season_id === "" ? null : Number(body.season_id);
  if (seasonId !== null && !(await db.prepare("SELECT 1 AS x FROM seasons WHERE id = ?").bind(seasonId).first()))
    return fail(c, 404, "Season not found.");
  const r = await db.prepare("UPDATE events SET season_id = ? WHERE id = ?").bind(seasonId, c.req.param("id")).run();
  if (!r.meta.changes) return fail(c, 404, "Event not found.");
  return c.json({ ok: true });
});
