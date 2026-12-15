import { Hono } from "hono";
import type { AppEnv } from "./types";

// Transfers feed (/transfers and the home page's "Latest moves"). Public.
//
// Every move comes from data the site already keeps:
// - a join is a team_members row (still on the team) or a team_history row (left since), dated joined_at;
// - a leave is a team_history row, dated left_at. team_history is written by a trigger whenever a player
//   leaves, is removed, or the team is disbanded (tracked from 2026-12-02 on);
// - the player who joined at the moment a team was made "created" it rather than joined it;
// - a leave from a team that no longer exists is shown as the team disbanding.
// Hidden 1v1 entries (teams.solo_user_id) never have members, but are filtered out anyway.

export const transfers = new Hono<AppEnv>();

/** A join within this long of the team being made counts as creating it. */
const FOUNDED_WINDOW = 60_000;
const DAY = 86_400_000;
export const TRANSFER_PERIODS: Record<string, { label: string; days: number | null }> = {
  "7d": { label: "Last 7 days", days: 7 },
  "30d": { label: "Last 30 days", days: 30 },
  "90d": { label: "Last 90 days", days: 90 },
  all: { label: "All time", days: null },
};
const PER_PAGE = 50;

export interface Move {
  kind: "join" | "found" | "leave" | "disband";
  at: number;
  user_id: number;
  username: string;
  ign: string | null;
  avatar_at: number | null;
  team_id: number;
  team_name: string;
  team_tag: string;
  logo_at: number | null;
  /** false when the team has since been disbanded (no team page to link to). */
  team_exists: number;
  role: string | null;
  /** On the team right now (for joins). */
  current: number;
}

// One row per move. Current members' names/tags come from the team; past ones from the name kept at the time
// (or the team's current name when it still exists).
const MOVES_SQL = `
  SELECT CASE WHEN ABS(m.joined_at - t.created_at) <= ${FOUNDED_WINDOW} AND t.owner_id = m.user_id THEN 'found' ELSE 'join' END AS kind,
         m.joined_at AS at, m.user_id, t.id AS team_id, t.name AS team_name, t.tag AS team_tag, t.logo_at, 1 AS team_exists,
         CASE WHEN t.owner_id = m.user_id THEN 'owner' WHEN t.captain_id = m.user_id THEN 'captain'
              WHEN t.coach_id = m.user_id THEN 'coach' ELSE COALESCE(m.roster_role, 'player') END AS role,
         1 AS current
    FROM team_members m JOIN teams t ON t.id = m.team_id
   WHERE t.solo_user_id IS NULL
  UNION ALL
  SELECT CASE WHEN t.id IS NOT NULL AND ABS(h.joined_at - t.created_at) <= ${FOUNDED_WINDOW} AND h.role = 'owner' THEN 'found' ELSE 'join' END,
         h.joined_at, h.user_id, h.team_id, COALESCE(t.name, h.team_name), COALESCE(t.tag, h.team_tag), t.logo_at,
         t.id IS NOT NULL, h.role, 0
    FROM team_history h LEFT JOIN teams t ON t.id = h.team_id
   WHERE t.solo_user_id IS NULL
  UNION ALL
  SELECT CASE WHEN t.id IS NULL THEN 'disband' ELSE 'leave' END,
         h.left_at, h.user_id, h.team_id, COALESCE(t.name, h.team_name), COALESCE(t.tag, h.team_tag), t.logo_at,
         t.id IS NOT NULL, h.role, 0
    FROM team_history h LEFT JOIN teams t ON t.id = h.team_id
   WHERE t.solo_user_id IS NULL`;

interface MoveQuery {
  type?: "all" | "joins" | "leaves";
  teamId?: number | null;
  userId?: number | null;
  since?: number | null;
  q?: string;
  limit: number;
  offset?: number;
}

export async function listMoves(db: D1Database, f: MoveQuery) {
  const where: string[] = [];
  const binds: (string | number)[] = [];
  if (f.type === "joins") where.push("mv.kind IN ('join', 'found')");
  if (f.type === "leaves") where.push("mv.kind IN ('leave', 'disband')");
  if (f.teamId) { where.push("mv.team_id = ?"); binds.push(f.teamId); }
  if (f.userId) { where.push("mv.user_id = ?"); binds.push(f.userId); }
  if (f.since) { where.push("mv.at >= ?"); binds.push(f.since); }
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    where.push("(u.username LIKE ? ESCAPE '\\' OR u.ign LIKE ? ESCAPE '\\' OR mv.team_name LIKE ? ESCAPE '\\' OR mv.team_tag LIKE ? ESCAPE '\\')");
    binds.push(like, like, like, like);
  }
  const sql = `SELECT mv.*, u.username, u.ign, u.avatar_at FROM (${MOVES_SQL}) mv JOIN users u ON u.id = mv.user_id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY mv.at DESC, CASE mv.kind WHEN 'leave' THEN 0 WHEN 'disband' THEN 0 ELSE 1 END, mv.user_id
    LIMIT ? OFFSET ?`;
  // One extra row tells the page whether there's more.
  const rows = (await db.prepare(sql).bind(...binds, f.limit + 1, f.offset ?? 0).all<Move>()).results;
  return { moves: rows.slice(0, f.limit), more: rows.length > f.limit };
}

// ---- The Transfers page: ?type=all|joins|leaves&period=7d|30d|90d|all&q=&team=<id>&page=N ----
transfers.get("/transfers", async (c) => {
  const db = c.env.DB;
  const type = (["joins", "leaves"] as const).find((t) => t === c.req.query("type")) ?? "all";
  const period = c.req.query("period") && TRANSFER_PERIODS[c.req.query("period")!] ? c.req.query("period")! : "30d";
  const days = TRANSFER_PERIODS[period].days;
  const q = String(c.req.query("q") ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
  const teamId = Number(c.req.query("team")) || null;
  const page = Math.max(1, Math.min(200, Number(c.req.query("page")) || 1));

  const team = teamId
    ? await db
        .prepare("SELECT id, name, tag, logo_at FROM teams WHERE id = ? AND solo_user_id IS NULL")
        .bind(teamId)
        .first<{ id: number; name: string; tag: string; logo_at: number | null }>()
    : null;
  const { moves, more } = await listMoves(db, {
    type,
    teamId,
    since: days ? Date.now() - days * DAY : null,
    q: q.length >= 2 ? q : "",
    limit: PER_PAGE,
    offset: (page - 1) * PER_PAGE,
  });

  // Counts for the tabs and the summary line, over the same period (not narrowed by type or search).
  const since = days ? Date.now() - days * DAY : 0;
  const counts = await db
    .prepare(
      `SELECT SUM(kind IN ('join', 'found')) AS joins, SUM(kind IN ('leave', 'disband')) AS leaves,
              COUNT(DISTINCT CASE WHEN kind = 'found' THEN team_id END) AS new_teams,
              COUNT(DISTINCT CASE WHEN kind = 'disband' THEN team_id END) AS disbanded
         FROM (${MOVES_SQL}) WHERE at >= ?1 ${teamId ? "AND team_id = ?2" : ""}`,
    )
    .bind(...(teamId ? [since, teamId] : [since]))
    .first<{ joins: number | null; leaves: number | null; new_teams: number | null; disbanded: number | null }>();

  return c.json({
    type,
    period,
    periods: Object.entries(TRANSFER_PERIODS).map(([value, p]) => ({ value, label: p.label })),
    q,
    page,
    per_page: PER_PAGE,
    more,
    team,
    team_id: teamId,
    counts: {
      joins: counts?.joins ?? 0,
      leaves: counts?.leaves ?? 0,
      new_teams: counts?.new_teams ?? 0,
      disbanded: counts?.disbanded ?? 0,
    },
    moves,
  });
});
