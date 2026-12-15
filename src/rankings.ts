import { listedSql } from "./visibility";
import { Hono } from "hono";
import { placements } from "./profiles";
import { listMoves } from "./transfers";
import type { AppEnv } from "./types";
import { fail } from "./util";

// Rankings (/rankings), the home page summary and site-wide search. All public.
//
// Records follow the same rules as player and team profiles:
// - a team gets every finished match it played (byes don't count);
// - a player gets a match if the site saved them as playing it (match_players), otherwise if they
//   were picked for that tournament entry (event_players), otherwise if they were on the team
//   when the result came in (older matches);
// - trophies (1st, 2nd, 3rd, top 4, top 8) come from where a team finished in a finished event,
//   and count for the players who were picked for it, or on the team when it ended.

export const rankings = new Hono<AppEnv>();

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

/**
 * Team and player leaderboards. since: only count matches played (and events finished) at or
 * after this time in ms, or null for all time.
 * Returns every team and player with at least one counted match or trophy.
 */
export async function computeRankings(db: D1Database, since: number | null = null) {
  const evs = (
    await db.prepare("SELECT id, kind, status, champion_id FROM events").all<{ id: number; kind: string; status: string; champion_id: number | null }>()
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
  const played = all.filter((m) => m.status === "completed" && !m.is_bye && m.team1_id && m.team2_id && (since === null || m.updated_at >= since));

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
    if (since !== null && finishedAt < since) continue;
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

/** Time filters for the leaderboards: all time (default), or recent results only. */
const PERIODS: Record<string, { label: string; since: () => number | null }> = {
  all: { label: "All time", since: () => null },
  "30d": { label: "Last 30 days", since: () => Date.now() - 30 * 86_400_000 },
  "90d": { label: "Last 90 days", since: () => Date.now() - 90 * 86_400_000 },
  year: { label: "This year", since: () => Date.UTC(new Date().getUTCFullYear(), 0, 1) },
};

// ---- Leaderboards ----
rankings.get("/rankings", async (c) => {
  const key = c.req.query("period") || "all";
  const period = PERIODS[key];
  if (!period) return fail(c, 404, "Unknown time period.");
  const { teams, players } = await computeRankings(c.env.DB, period.since());
  return c.json({
    period: key,
    periods: Object.entries(PERIODS).map(([value, p]) => ({ value, label: p.label })),
    teams: teams.slice(0, 500),
    players: players.slice(0, 500),
  });
});

// ---- Home page: what's on, recent results, champions and the top of the rankings ----
rankings.get("/home", async (c) => {
  const db = c.env.DB;
  const eventCols = `e.id, e.kind, e.name, e.status, e.starts_at, e.max_teams, e.best_of, e.team_size, e.game_mode, e.playoff_format,
    (SELECT COUNT(*) FROM event_teams et WHERE et.event_id = e.id) AS team_count,
    e.logo_at, e.series_id, (SELECT logo_at FROM series WHERE id = e.series_id) AS series_logo_at,
    (SELECT is_partner FROM users WHERE id = e.organizer_id) AS partner`;
  const [counts, upcoming, live, results, champions, moves] = await Promise.all([
    db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM users) AS players,
                (SELECT COUNT(*) FROM teams WHERE solo_user_id IS NULL) AS teams,
                (SELECT COUNT(*) FROM events WHERE status != 'completed' AND visibility = 'public') AS active_events,
                (SELECT COUNT(*) FROM matches WHERE status = 'completed' AND is_bye = 0) AS matches_played`,
      )
      .first<{ players: number; teams: number; active_events: number; matches_played: number }>(),
    db
      .prepare(
        `SELECT ${eventCols} FROM events e WHERE e.status = 'registration' AND ${listedSql("e")}
          ORDER BY partner DESC, e.starts_at IS NULL, e.starts_at, e.created_at DESC LIMIT 8`,
      )
      .all(),
    db
      .prepare(
        `SELECT ${eventCols}, e.phase FROM events e WHERE e.status = 'in_progress' AND ${listedSql("e")}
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
          WHERE m.status = 'completed' AND m.is_bye = 0 AND ${listedSql("e")}
          ORDER BY m.updated_at DESC LIMIT 10`,
      )
      .all(),
    db
      .prepare(
        `SELECT e.id, e.kind, e.name, e.team_size, ct.id AS team_id, COALESCE(cu.username, ct.name) AS champion_name,
                ct.tag AS champion_tag, ct.logo_at AS champion_logo_at, ct.solo_user_id AS champion_solo, cu.avatar_at AS champion_avatar_at,
                (SELECT MAX(updated_at) FROM matches WHERE event_id = e.id) AS finished_at
           FROM events e
           JOIN teams ct ON ct.id = e.champion_id LEFT JOIN users cu ON cu.id = ct.solo_user_id
          WHERE e.status = 'completed' AND ${listedSql("e")}
          ORDER BY finished_at DESC LIMIT 6`,
      )
      .all(),
    // "Latest moves": the newest team joins and leaves (see src/transfers.ts).
    listMoves(db, { limit: 6 }),
  ]);
  // Top 5 of all time.
  const board = await computeRankings(db);
  return c.json({
    counts,
    upcoming: upcoming.results,
    live: live.results,
    results: results.results,
    champions: champions.results,
    moves: moves.moves,
    top: { teams: board.teams.slice(0, 5), players: board.players.slice(0, 5) },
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
        `SELECT e.id, e.kind, e.name, e.status, e.team_size, e.starts_at,
                e.logo_at, e.series_id, (SELECT logo_at FROM series WHERE id = e.series_id) AS series_logo_at,
                (SELECT COUNT(*) FROM event_teams et WHERE et.event_id = e.id) AS team_count
           FROM events e
          WHERE e.name LIKE ?1 ESCAPE '\\' AND ${listedSql("e")}
          ORDER BY CASE e.status WHEN 'registration' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END, e.created_at DESC LIMIT ${PER_KIND}`,
      )
      .bind(like)
      .all(),
  ]);
  return c.json({ q, players: players.results, teams: teams.results, events: events.results });
});
