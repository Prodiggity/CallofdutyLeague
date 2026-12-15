import { Hono } from "hono";
import type { Context } from "hono";
import { bannedMessage, isBanned, requireUser } from "./auth";
import { eventAlert } from "./discord";
import { bestOfFor, canManage, checkNeutral, handle, isEventAdmin, leadTeams, loadMatch, matchWhere, ResultError } from "./events";
import type { EventRow, MatchRow } from "./events";
import { sniff } from "./images";
import { rateSheet } from "./impact";
import { readScoreboard } from "./scoreboard";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";
import { buildVeto, DEFAULT_ORDER, MODE_NAMES, MODES, vetoState } from "./veto";
import type { Mode, Veto } from "./veto";

// Player stats from match scoreboards, for league and tournament matches (8s has its own rating).
//
// Once a match is final, one team's owner, captain or coach types in the scoreboard of each map
// that was played: every player's kills, deaths and damage, plus the mode's objective stats. The
// other team's owner, captain or coach confirms it (or enters what they think is right, which flags
// it for the host and event admins). Only confirmed stats count on profiles, team pages and the
// Rankings leaderboard. Stats are optional: they never hold up a result.

export const stats = new Hono<AppEnv>();

/** What each mode records besides kills, deaths and damage. Times are in seconds. */
export const OBJECTIVE: Record<Mode, { key: Field; label: string; short: string; time?: boolean }[]> = {
  hardpoint: [{ key: "hill_time", label: "Hill time", short: "Hill", time: true }],
  snd: [
    { key: "plants", label: "Plants", short: "Plants" },
    { key: "defuses", label: "Defuses", short: "Defuses" },
  ],
  hijack: [{ key: "obj_time", label: "Objective time", short: "Obj", time: true }],
};
type Field = "kills" | "deaths" | "damage" | "hill_time" | "obj_time" | "plants" | "defuses";
const LIMITS: Record<Field, number> = {
  kills: 300, deaths: 300, damage: 60000, hill_time: 1800, obj_time: 1800, plants: 13, defuses: 13,
};
const fieldsFor = (mode: Mode): Field[] => ["kills", "deaths", "damage", ...OBJECTIVE[mode].map((o) => o.key)];

/** One map's scoreboard: user id -> that player's numbers. */
type Line = Partial<Record<Field, number>>;
type Sheet = Record<string, Record<string, Line>>; // map number -> user id -> line

interface StatsMatch extends MatchRow {
  updated_at: number | null;
  stats_status: string | null;
  stats_team_id: number | null;
}

const parse = <T>(json: string | null): T | null => (json ? (JSON.parse(json) as T) : null);

/** The maps that were played, each with its mode and map name (from the veto when there was one). */
export async function playedMaps(db: D1Database, event: EventRow, match: MatchRow) {
  const scores = parse<[number, number][]>(match.map_scores);
  let count = scores ? scores.length : 0;
  if (!scores && match.forfeit_team_id === null && match.score1 !== null && match.score2 !== null) count = match.score1 + match.score2;
  if (match.status !== "completed" || match.is_bye) count = 0;
  const veto = parse<Veto>(match.veto);
  let modes: Mode[] = veto ? veto.games.map((g) => g.mode) : [];
  if (!veto && count) {
    // No veto was run: the modes the CDL order (or the event's single mode) says were played.
    const rules = await db.prepare("SELECT content FROM site_rules WHERE id = 1").first<{ content: string }>();
    const plan = buildVeto(rules?.content ?? "", bestOfFor(event, match), event.game_mode);
    const single = MODES.includes(event.game_mode as Mode) ? (event.game_mode as Mode) : null;
    modes = plan ? plan.games.map((g) => g.mode) : single ? Array<Mode>(7).fill(single) : DEFAULT_ORDER;
  }
  const names = veto ? vetoState(veto).maps : {};
  return Array.from({ length: count }, (_, i) => ({
    n: i + 1,
    mode: (modes[i] ?? DEFAULT_ORDER[i] ?? "hardpoint") as Mode,
    map: names[i + 1] ?? null,
    // [team1, team2] score, when map scores were entered.
    score: scores ? scores[i] : null,
  }));
}

async function playersOf(db: D1Database, matchId: number) {
  const r = await db
    .prepare(
      `SELECT p.team_id, u.id, u.username, u.ign, u.avatar_at FROM match_players p JOIN users u ON u.id = p.user_id
        WHERE p.match_id = ? ORDER BY u.ign COLLATE NOCASE, u.username`,
    )
    .bind(matchId)
    .all<{ team_id: number; id: number; username: string; ign: string | null; avatar_at: number | null }>();
  return r.results;
}

/**
 * Checks a submitted scoreboard and returns it in one fixed shape, so two teams' versions can be
 * compared exactly. Maps can be left out (no stats for that map), but a map that's in must have
 * every field for every player who played.
 */
function cleanSheet(raw: unknown, maps: { n: number; mode: Mode }[], players: { id: number; ign: string | null; username: string }[]): Sheet {
  if (!raw || typeof raw !== "object") throw new ResultError(400, "Enter the stats for at least one map.");
  const input = raw as Record<string, unknown>;
  const out: Sheet = {};
  for (const m of maps) {
    const sheet = input[String(m.n)];
    if (sheet === undefined || sheet === null) continue;
    if (typeof sheet !== "object") throw new ResultError(400, `Map ${m.n}: the stats couldn't be read.`);
    const rows = sheet as Record<string, unknown>;
    // A map with nothing typed in at all just has no stats.
    const typed = players.some((p) => {
      const line = rows[String(p.id)] as Record<string, unknown> | undefined;
      return line && fieldsFor(m.mode).some((f) => line[f] !== undefined && line[f] !== null && line[f] !== "");
    });
    if (!typed) continue;
    const map: Record<string, Line> = {};
    for (const p of players) {
      const line = (rows[String(p.id)] ?? {}) as Record<string, unknown>;
      const clean: Line = {};
      for (const f of fieldsFor(m.mode)) {
        const v = line[f];
        const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
        const who = p.ign || p.username;
        if (!Number.isInteger(n) || n < 0)
          throw new ResultError(400, `Map ${m.n} (${MODE_NAMES[m.mode]}): fill in every box for ${who}. Use 0 if they had none.`);
        if (n > LIMITS[f]) throw new ResultError(400, `Map ${m.n}: ${who}'s ${f.replace("_", " ")} looks too high. Check it.`);
        clean[f] = n;
      }
      if ((clean.damage ?? 0) > 0 && clean.damage! < clean.kills!)
        throw new ResultError(400, `Map ${m.n}: ${p.ign || p.username} has fewer damage points than kills. Check the damage.`);
      map[String(p.id)] = clean;
    }
    out[String(m.n)] = map;
  }
  if (!Object.keys(out).length) throw new ResultError(400, "Enter the stats for at least one map.");
  return out;
}

const sheetJson = (s: Sheet) =>
  JSON.stringify(
    Object.keys(s)
      .sort((a, b) => Number(a) - Number(b))
      .map((n) => [n, Object.keys(s[n]).sort((a, b) => Number(a) - Number(b)).map((u) => [u, s[n][u]])]),
  );

/** Saves a scoreboard as the match's confirmed stats. */
async function makeFinal(db: D1Database, event: EventRow, match: StatsMatch, sheet: Sheet, teamOf: Map<number, number>) {
  const maps = await playedMaps(db, event, match);
  const now = Date.now();
  const playedAt = match.updated_at ?? now;
  const ratings = rateSheet(sheet, maps);
  const inserts: D1PreparedStatement[] = [];
  for (const m of maps) {
    const rows = sheet[String(m.n)];
    if (!rows) continue;
    for (const [uid, line] of Object.entries(rows)) {
      const teamId = teamOf.get(Number(uid));
      if (teamId === undefined) continue;
      const won = m.score ? (m.score[0] > m.score[1] ? match.team1_id : match.team2_id) === teamId : false;
      inserts.push(
        db
          .prepare(
            `INSERT INTO player_map_stats (match_id, map_no, event_id, team_id, user_id, mode, map_name, won, kills, deaths, damage,
               hill_time, obj_time, plants, defuses, played_at, rating) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(match.id, m.n, event.id, teamId, Number(uid), m.mode, m.map, won ? 1 : 0, line.kills ?? 0, line.deaths ?? 0, line.damage ?? 0,
            line.hill_time ?? null, line.obj_time ?? null, line.plants ?? null, line.defuses ?? null, playedAt,
            ratings[String(m.n)]?.[uid] ?? null),
      );
    }
  }
  await db.batch([
    db.prepare("DELETE FROM player_map_stats WHERE match_id = ?").bind(match.id),
    ...inserts,
    db.prepare("DELETE FROM match_stat_reports WHERE match_id = ?").bind(match.id),
    db.prepare("UPDATE matches SET stats_status = 'final' WHERE id = ?").bind(match.id),
  ]);
}

async function matchName(db: D1Database, match: MatchRow) {
  const r = await db
    .prepare("SELECT GROUP_CONCAT(name, ' vs ') AS v FROM (SELECT COALESCE(u.username, t.name) AS name FROM teams t LEFT JOIN users u ON u.id = t.solo_user_id WHERE t.id IN (?, ?) ORDER BY t.id = ? DESC)")
    .bind(match.team1_id, match.team2_id, match.team1_id)
    .first<{ v: string | null }>();
  return r?.v ?? "a match";
}

function notifyLeads(db: D1Database, teamId: number, eventId: number, message: string, link: string) {
  return db
    .prepare(
      `INSERT INTO notifications (user_id, event_id, message, link, created_at)
       SELECT DISTINCT id, ?1, ?2, ?3, ?4 FROM (SELECT owner_id AS id FROM teams WHERE id = ?5 UNION SELECT captain_id FROM teams WHERE id = ?5
         UNION SELECT coach_id FROM teams WHERE id = ?5) WHERE id IS NOT NULL`,
    )
    .bind(eventId, message, link, Date.now(), teamId);
}

/** Loads a match whose stats can be entered: finished, with maps played and saved players. */
async function loadStatsMatch(c: Context<AppEnv>) {
  const { match, event } = await loadMatch(c);
  const m = match as StatsMatch;
  if (m.status !== "completed" || m.is_bye) throw new ResultError(409, "Stats can be entered once the match has a final score.");
  const db = c.env.DB;
  const [maps, players] = await Promise.all([playedMaps(db, event, m), playersOf(db, m.id)]);
  if (!maps.length) throw new ResultError(409, "No maps were played in this match (a forfeit), so there are no stats.");
  if (!players.length) throw new ResultError(409, "This match doesn't have its lineups saved, so stats can't be entered.");
  return { match: m, event, maps, players, teamOf: new Map(players.map((p) => [p.id, p.team_id])) };
}

// ---- The match page's Stats tab ----
stats.get(
  "/matches/:id/stats",
  handle(async (c) => {
    const user = c.get("user");
    const { match: base, event } = await loadMatch(c);
    const match = base as StatsMatch;
    const db = c.env.DB;
    const [maps, players, finals, reports, shots] = await Promise.all([
      playedMaps(db, event, match),
      playersOf(db, match.id),
      db.prepare("SELECT * FROM player_map_stats WHERE match_id = ?").bind(match.id).all<Record<string, number | string | null>>(),
      db.prepare("SELECT team_id, data, created_at FROM match_stat_reports WHERE match_id = ?").bind(match.id).all<{ team_id: number; data: string; created_at: number }>(),
      db.prepare("SELECT map_no, updated_at FROM match_stat_shots WHERE match_id = ?").bind(match.id).all<{ map_no: number; updated_at: number }>(),
    ]);
    const final: Sheet = {};
    const finalRatings: Record<string, Record<string, number | null>> = {};
    for (const r of finals.results) {
      (finalRatings[String(r.map_no)] ??= {})[String(r.user_id)] = r.rating as number | null;
      const line: Line = {};
      for (const f of fieldsFor(r.mode as Mode)) line[f] = r[f] as number;
      (final[String(r.map_no)] ??= {})[String(r.user_id)] = line;
    }
    const leads = user ? await leadTeams(db, user.id, match) : [];
    const manage = user ? await canManage(c, user, event) : false;
    let neutral = false;
    if (manage) neutral = !players.some((p) => p.id === user!.id) && !(await db
      .prepare("SELECT 1 AS x FROM team_members WHERE user_id = ?1 AND team_id IN (?2, ?3) UNION SELECT 1 FROM teams WHERE solo_user_id = ?1 AND id IN (?2, ?3)")
      .bind(user!.id, match.team1_id ?? 0, match.team2_id ?? 0)
      .first());
    return c.json({
      status: match.stats_status,
      report_team_id: match.stats_team_id,
      open: match.status === "completed" && !match.is_bye && maps.length > 0 && players.length > 0,
      maps,
      players,
      objective: OBJECTIVE,
      limits: LIMITS,
      final: match.stats_status === "final" ? final : null,
      reports: Object.fromEntries(reports.results.map((r) => {
        const sheet = JSON.parse(r.data) as Sheet;
        return [r.team_id, { sheet, at: r.created_at, ratings: rateSheet(sheet, maps) }];
      })),
      // Impact ratings (src/impact.ts): map number -> user id -> rating.
      ratings: match.stats_status === "final" ? finalRatings : null,
      shots: Object.fromEntries(shots.results.map((s) => [s.map_no, s.updated_at])),
      // Screenshots can be read into stats automatically (Cloudflare Workers AI).
      can_read: !!c.env.AI,
      viewer: {
        lead_team_ids: leads,
        can_settle: manage && neutral,
        is_official: manage || (!!user && (await isEventAdmin(c, user, event))),
        banned: !!user && isBanned(user.banned_until),
      },
    });
  }),
);


// A team's owner, captain or coach enters the scoreboards (first version), changes their own, or
// answers the other team's: the same numbers confirm them, different ones flag them for the host.
stats.post(
  "/matches/:id/stats",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user));
    const { match, event, maps, players, teamOf } = await loadStatsMatch(c);
    if (match.stats_status === "final") return fail(c, 409, "These stats are already confirmed. Ask the host if something's wrong.");
    const db = c.env.DB;
    const leads = await leadTeams(db, user.id, match);
    if (!leads.length) return fail(c, 403, "Only the owners, captains and coaches of the two teams in this match can enter its stats.");
    const myTeam = leads[0];
    const sheet = cleanSheet((await readJson(c)).maps, maps, players);
    const json = sheetJson(sheet);
    const now = Date.now();
    const save = db
      .prepare(
        `INSERT INTO match_stat_reports (match_id, team_id, data, by_user, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (match_id, team_id) DO UPDATE SET data = excluded.data, by_user = excluded.by_user, created_at = excluded.created_at`,
      )
      .bind(match.id, myTeam, JSON.stringify(sheet), user.id, now);
    const other = myTeam === match.team1_id ? match.team2_id! : match.team1_id!;
    const theirs = await db.prepare("SELECT data FROM match_stat_reports WHERE match_id = ? AND team_id = ?").bind(match.id, other).first<{ data: string }>();
    const name = await matchName(db, match);
    const link = `/match?id=${match.id}#stats`;

    // Nothing from the other team yet (or the viewer runs both teams): wait for them.
    if (!theirs || leads.length === 2) {
      const first = match.stats_status === null;
      await db.batch([
        save,
        db.prepare("UPDATE matches SET stats_status = 'pending', stats_team_id = COALESCE(stats_team_id, ?) WHERE id = ?").bind(myTeam, match.id),
        ...(first && leads.length === 1
          ? [notifyLeads(db, other, event.id, `Player stats were entered for ${name} (${event.name}, ${matchWhere(event.kind, match)}). Check them and confirm.`, link)]
          : []),
      ]);
      return c.json({ ok: true, state: "waiting" });
    }
    if (sheetJson(JSON.parse(theirs.data) as Sheet) === json) {
      await db.batch([save]);
      await makeFinal(db, event, match, sheet, teamOf);
      return c.json({ ok: true, state: "confirmed" });
    }
    await db.batch([save, db.prepare("UPDATE matches SET stats_status = 'disputed' WHERE id = ?").bind(match.id)]);
    if (match.stats_status !== "disputed") {
      const message = `Disputed player stats in ${event.name} (${matchWhere(event.kind, match)}): ${name}. The two teams entered different numbers.`;
      await db.batch([
        db
          .prepare(
            `INSERT INTO notifications (user_id, event_id, message, link, created_at)
             SELECT id, ?, ?, ?, ? FROM (SELECT ? AS id UNION SELECT user_id FROM event_admins WHERE event_id = ?)`,
          )
          .bind(event.id, message, link, now, event.organizer_id, event.id),
        eventAlert(db, "staff_disputes", event.id, message, link),
      ]);
    }
    return c.json({ ok: true, state: "disputed" });
  }),
);

// The host or an event admin (not playing in it) sets the stats: picks one team's version, or types them.
stats.post(
  "/matches/:id/stats/final",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event, maps, players, teamOf } = await loadStatsMatch(c);
    if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can set the stats.");
    await checkNeutral(c, match);
    const body = await readJson(c);
    let sheet: Sheet;
    if (body.use_team_id !== undefined) {
      const r = await c.env.DB.prepare("SELECT data FROM match_stat_reports WHERE match_id = ? AND team_id = ?")
        .bind(match.id, Number(body.use_team_id))
        .first<{ data: string }>();
      if (!r) return fail(c, 404, "That team hasn't entered stats for this match.");
      sheet = cleanSheet(JSON.parse(r.data), maps, players);
    } else sheet = cleanSheet(body.maps, maps, players);
    await makeFinal(c.env.DB, event, match, sheet, teamOf);
    return c.json({ ok: true });
  }),
);

// The host or an event admin clears the stats (both teams' versions too), e.g. so they can be entered again.
stats.delete(
  "/matches/:id/stats",
  requireUser,
  handle(async (c) => {
    const { match, event } = await loadMatch(c);
    if (!(await canManage(c, c.get("user"), event))) return fail(c, 403, "Only the host or an event admin can clear the stats.");
    await checkNeutral(c, match);
    await c.env.DB.batch(clearStats(c.env.DB, "match_id = ?", match.id));
    return c.json({ ok: true });
  }),
);

/** Statements that remove stats (not screenshots) for the matches picked by `where` (a condition on match_id). */
export function clearStats(db: D1Database, where: string, ...binds: (number | string)[]) {
  const ids = where.replace(/match_id/g, "id");
  return [
    db.prepare(`DELETE FROM player_map_stats WHERE ${where}`).bind(...binds),
    db.prepare(`DELETE FROM match_stat_reports WHERE ${where}`).bind(...binds),
    db.prepare(`UPDATE matches SET stats_status = NULL, stats_team_id = NULL WHERE ${ids} AND stats_status IS NOT NULL`).bind(...binds),
  ];
}

// ---- Scoreboard screenshots (optional, one per map) ----
const SHOT_BYTES = 400 * 1024;

stats.put(
  "/matches/:id/stats/shots/:n",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user));
    const { match, event, maps } = await loadStatsMatch(c);
    const n = Number(c.req.param("n"));
    if (!maps.some((m) => m.n === n)) return fail(c, 400, "That map wasn't played.");
    const leads = await leadTeams(c.env.DB, user.id, match);
    const official = await canManage(c, user, event);
    if (!leads.length && !official) return fail(c, 403, "Only the two teams' owners, captains and coaches (or the host) can add screenshots.");
    if (match.stats_status === "final" && !official) return fail(c, 409, "These stats are confirmed, so only the host can change the screenshots.");
    const buf = new Uint8Array(await c.req.arrayBuffer());
    if (!buf.length) return fail(c, 400, "Choose a screenshot to upload.");
    if (buf.length > SHOT_BYTES) return fail(c, 400, "That screenshot is too large. Try a smaller one.");
    const type = sniff(buf);
    if (!type) return fail(c, 400, "Screenshots must be PNG, JPEG or WebP.");
    let s = "";
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO match_stat_shots (match_id, map_no, content_type, data, by_user, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (match_id, map_no) DO UPDATE SET content_type = excluded.content_type, data = excluded.data, by_user = excluded.by_user, updated_at = excluded.updated_at`,
    )
      .bind(match.id, n, type, btoa(s), user.id, now)
      .run();
    return c.json({ ok: true, updated_at: now });
  }),
);

stats.delete(
  "/matches/:id/stats/shots/:n",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    const m = match as StatsMatch;
    const leads = await leadTeams(c.env.DB, user.id, match);
    const official = await canManage(c, user, event);
    if (!leads.length && !official) return fail(c, 403, "Only the two teams' owners, captains and coaches (or the host) can remove screenshots.");
    if (m.stats_status === "final" && !official) return fail(c, 409, "These stats are confirmed, so only the host can change the screenshots.");
    await c.env.DB.prepare("DELETE FROM match_stat_shots WHERE match_id = ? AND map_no = ?").bind(match.id, Number(c.req.param("n"))).run();
    return c.json({ ok: true });
  }),
);

// Reads a map's uploaded screenshot with Cloudflare's AI and returns the stats it found, by player.
// The page fills them in and sends them as that team's version (or the host's), so the other team
// still confirms. Nothing is saved here.
stats.post(
  "/matches/:id/stats/read/:n",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user));
    const { match, event, maps, players } = await loadStatsMatch(c);
    const n = Number(c.req.param("n"));
    const map = maps.find((m) => m.n === n);
    if (!map) return fail(c, 400, "That map wasn't played.");
    const db = c.env.DB;
    const leads = await leadTeams(db, user.id, match);
    if (!leads.length && !(await canManage(c, user, event))) return fail(c, 403, "Only the two teams' owners, captains and coaches (or the host) can do this.");
    const shot = await db.prepare("SELECT content_type, data FROM match_stat_shots WHERE match_id = ? AND map_no = ?").bind(match.id, n).first<{ content_type: string; data: string }>();
    if (!shot) return fail(c, 404, "Upload the scoreboard screenshot for this map first.");
    if (!c.env.AI) return fail(c, 409, "Reading screenshots isn't set up on this site yet. Type the stats in instead.");
    const teams = await db
      .prepare("SELECT t.id, COALESCE(u.username, t.name) AS name FROM teams t LEFT JOIN users u ON u.id = t.solo_user_id WHERE t.id IN (?, ?)")
      .bind(match.team1_id, match.team2_id)
      .all<{ id: number; name: string }>();
    const teamName = (id: number) => teams.results.find((t) => t.id === id)?.name ?? "?";
    try {
      const result = await readScoreboard(c.env, { type: shot.content_type, data: shot.data }, map.mode,
        players.map((p) => ({ id: p.id, ign: p.ign, username: p.username, team: teamName(p.team_id) })));
      return c.json({ ok: true, map: n, ...result });
    } catch (err) {
      console.error("scoreboard read", err);
      return fail(c, 409, "The screenshot couldn't be read right now (the free daily limit may be used up). Type the stats in instead, or try again later.");
    }
  }),
);

// Anyone can look at a screenshot (it's evidence for the stats on a public match page).
stats.get("/matches/:id/stats/shots/:n", async (c) => {
  const row = await c.env.DB.prepare("SELECT content_type, data FROM match_stat_shots WHERE match_id = ? AND map_no = ?")
    .bind(Number(c.req.param("id")), Number(c.req.param("n")))
    .first<{ content_type: string; data: string }>();
  if (!row) return c.json({ error: "Screenshot not found." }, 404);
  const bin = atob(row.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: { "Content-Type": row.content_type, "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
});

// ---- Totals for profiles, team pages and the leaderboard ----
/** Sums for a group of player_map_stats rows (table alias p). Averages are worked out on the page. */
export const totals = (p: string) => `COUNT(*) AS maps, SUM(${p}.won) AS maps_won, SUM(${p}.kills) AS kills, SUM(${p}.deaths) AS deaths, SUM(${p}.damage) AS damage,
  SUM(${p}.hill_time) AS hill_time, SUM(CASE WHEN ${p}.mode = 'hardpoint' THEN 1 ELSE 0 END) AS hp_maps,
  SUM(${p}.obj_time) AS obj_time, SUM(CASE WHEN ${p}.mode = 'hijack' THEN 1 ELSE 0 END) AS hijack_maps,
  SUM(${p}.plants) AS plants, SUM(${p}.defuses) AS defuses,
  SUM(CASE WHEN ${p}.mode = 'snd' THEN 1 ELSE 0 END) AS snd_maps, AVG(${p}.rating) AS rating`;

const modeFilter = (mode: string | undefined) => (mode && MODES.includes(mode as Mode) ? mode : null);

// A player's stats: overall, per mode, per event and their latest matches with stats.
stats.get("/players/:username/stats", async (c) => {
  const db = c.env.DB;
  const u = await db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").bind(c.req.param("username")).first<{ id: number }>();
  if (!u) return fail(c, 404, "Player not found.");
  const [overall, byMode, byEvent, recent] = await Promise.all([
    db.prepare(`SELECT ${totals("s")} FROM player_map_stats s WHERE user_id = ?`).bind(u.id).first(),
    db.prepare(`SELECT mode, ${totals("s")} FROM player_map_stats s WHERE user_id = ? GROUP BY mode`).bind(u.id).all(),
    db
      .prepare(
        `SELECT s.event_id, e.name, e.kind, MAX(s.played_at) AS last_at, ${totals("s")}
           FROM player_map_stats s JOIN events e ON e.id = s.event_id WHERE s.user_id = ? GROUP BY s.event_id ORDER BY last_at DESC LIMIT 25`,
      )
      .bind(u.id)
      .all(),
    db
      .prepare(
        `SELECT s.match_id, s.team_id, s.event_id, e.name AS event_name, MAX(s.played_at) AS played_at, COUNT(*) AS maps,
                SUM(s.kills) AS kills, SUM(s.deaths) AS deaths, SUM(s.damage) AS damage, AVG(s.rating) AS rating,
                (SELECT COALESCE(ou.username, t.name) FROM matches m JOIN teams t ON t.id = CASE WHEN m.team1_id = s.team_id THEN m.team2_id ELSE m.team1_id END
                   LEFT JOIN users ou ON ou.id = t.solo_user_id WHERE m.id = s.match_id) AS opponent,
                (SELECT m.winner_id = s.team_id FROM matches m WHERE m.id = s.match_id) AS won
           FROM player_map_stats s JOIN events e ON e.id = s.event_id WHERE s.user_id = ?
          GROUP BY s.match_id ORDER BY played_at DESC LIMIT 10`,
      )
      .bind(u.id)
      .all(),
  ]);
  return c.json({ overall, by_mode: byMode.results, by_event: byEvent.results, recent: recent.results, mode_names: MODE_NAMES });
});

// A team's players' stats while playing for this team.
stats.get("/teams/:id/stats", async (c) => {
  const db = c.env.DB;
  const id = Number(c.req.param("id"));
  const mode = modeFilter(c.req.query("mode"));
  const players = await db
    .prepare(
      `SELECT u.id, u.username, u.ign, u.avatar_at, ${totals("s")},
              EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = ?1 AND tm.user_id = u.id) AS current
         FROM player_map_stats s JOIN users u ON u.id = s.user_id
        WHERE s.team_id = ?1 AND (?2 IS NULL OR s.mode = ?2) GROUP BY u.id ORDER BY maps DESC`,
    )
    .bind(id, mode)
    .all();
  return c.json({ mode: mode ?? "all", players: players.results, mode_names: MODE_NAMES });
});

const PERIODS: Record<string, () => number | null> = {
  all: () => null,
  "30d": () => Date.now() - 30 * 86_400_000,
  "90d": () => Date.now() - 90 * 86_400_000,
  year: () => Date.UTC(new Date().getUTCFullYear(), 0, 1),
};

// The Rankings page's Player stats leaderboard: every player with confirmed stats in the period.
stats.get("/stats/leaderboard", async (c) => {
  const key = c.req.query("period") || "all";
  if (!PERIODS[key]) return fail(c, 404, "Unknown time period.");
  const mode = modeFilter(c.req.query("mode"));
  const kind = c.req.query("kind") === "league" || c.req.query("kind") === "tournament" ? c.req.query("kind")! : null;
  const r = await c.env.DB.prepare(
    `SELECT u.id, u.username, u.ign, u.avatar_at, ${totals("s")}
       FROM player_map_stats s JOIN users u ON u.id = s.user_id JOIN events e ON e.id = s.event_id
      WHERE (?1 IS NULL OR s.played_at >= ?1) AND (?2 IS NULL OR s.mode = ?2) AND (?3 IS NULL OR e.kind = ?3)
        AND (u.banned_until IS NULL OR u.banned_until < ?4)
      GROUP BY u.id ORDER BY maps DESC LIMIT 2000`,
  )
    .bind(PERIODS[key](), mode, kind, Date.now())
    .all();
  return c.json({ period: key, mode: mode ?? "all", kind: kind ?? "all", players: r.results, mode_names: MODE_NAMES });
});
