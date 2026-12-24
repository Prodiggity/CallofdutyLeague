import { Hono } from "hono";
import { matchWhere } from "./events";
import type { EventRow, MatchRow } from "./events";
import { pickWindow } from "./schedule";
import { listedSql } from "./visibility";
import type { AppEnv } from "./types";

// This week's matches: the scrolling match bar under the top menu (matchBar in app.js). Public.
//
// The browser asks for its own week (Monday 00:00 to the next Monday, in the viewer's time zone), so the
// bar only ever holds the current week: when a new week starts, last week's matches drop off by themselves.
//
// A match is in the week when:
// - it has an agreed time (league matches) in the week, finished or not, or
// - it finished in the week without an agreed time (tournament matches, forfeits), or
// - it's a tournament match that became ready to play in the week and hasn't been played yet, or
// - it's a league match of the league week being played now that has no agreed time yet (shown as TBA).
// Byes and matches with a team still to be decided are left out. Private events (visibility.ts) never
// show here.

export const ticker = new Hono<AppEnv>();

const DAY = 86_400_000;
/** A week plus an hour either side for clock changes. */
const MAX_SPAN = 7 * DAY + 2 * 3_600_000;
const MAX_MATCHES = 120;

export interface TickerMatch {
  id: number;
  event_id: number;
  at: number;
  status: "pending" | "completed";
  /** true when the time is an agreed time (else when it finished, or became ready). */
  scheduled: boolean;
  /** true for a league match whose teams haven't agreed a time yet ("at" is then the start of its league week). */
  tba: boolean;
  where: string;
  score1: number | null;
  score2: number | null;
  winner: 1 | 2 | null;
  forfeit: boolean;
  team1: { name: string; tag: string };
  team2: { name: string; tag: string };
}

export interface TickerEvent {
  id: number;
  name: string;
  kind: "league" | "tournament";
  logo_at: number | null;
  series_id: number | null;
  series_logo_at: number | null;
  matches: TickerMatch[];
}

type TickerRow = Pick<
  MatchRow,
  "id" | "event_id" | "stage" | "label" | "week" | "round" | "status" | "score1" | "score2" | "winner_id" | "forfeit_team_id" | "sched_at" | "ready_at" | "noshow_at"
> &
  Pick<EventRow, "kind" | "starts_at" | "started_at" | "created_at" | "playoffs_at" | "week_starts" | "logo_at" | "series_id"> & {
    team1_id: number;
    team2_id: number;
    at: number;
    event_name: string;
    series_logo_at: number | null;
    team1_name: string;
    team1_tag: string;
    team2_name: string;
    team2_tag: string;
  };

const COLS = `m.id, m.event_id, m.stage, m.label, m.week, m.round, m.status, m.score1, m.score2, m.winner_id,
                m.team1_id, m.team2_id, m.forfeit_team_id, m.sched_at, m.ready_at, m.noshow_at,
                e.name AS event_name, e.kind, e.starts_at, e.started_at, e.created_at, e.playoffs_at, e.week_starts,
                e.logo_at, e.series_id, sr.logo_at AS series_logo_at,
                COALESCE(s1.username, t1.name) AS team1_name, COALESCE(s1.username, t1.tag) AS team1_tag,
                COALESCE(s2.username, t2.name) AS team2_name, COALESCE(s2.username, t2.tag) AS team2_tag`;
const FROM = `FROM matches m
           JOIN events e ON e.id = m.event_id
           LEFT JOIN series sr ON sr.id = e.series_id
           JOIN teams t1 ON t1.id = m.team1_id LEFT JOIN users s1 ON s1.id = t1.solo_user_id
           JOIN teams t2 ON t2.id = m.team2_id LEFT JOIN users s2 ON s2.id = t2.solo_user_id`;

/**
 * League matches without a time that belong in the week asked for. League weeks start on the day the
 * league did, so a calendar week can touch two of them: each league shows the one being played now, or,
 * when it has nothing left to schedule there, the one that starts later in the calendar week.
 */
function tbaMatches(rows: TickerRow[], from: number, to: number): TickerRow[] {
  const now = Math.max(Date.now(), from);
  const open: TickerRow[] = [];
  const playingNow = new Set<number>();
  for (const r of rows) {
    const w = pickWindow(r, r);
    if (!w || w.end <= now || w.start >= to) continue;
    if (w.start <= now) playingNow.add(r.event_id);
    open.push({ ...r, at: w.start });
  }
  return open.filter((r) => r.at <= now || !playingNow.has(r.event_id)).sort((a, b) => a.at - b.at || a.id - b.id);
}

ticker.get("/match-ticker", async (c) => {
  const from = Number(c.req.query("from"));
  const to = Number(c.req.query("to"));
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > MAX_SPAN)
    return c.json({ error: "Ask for one week (from and to, in ms)." }, 400);

  const [timed, untimed] = await c.env.DB.batch<TickerRow>([
    c.env.DB.prepare(
      `SELECT * FROM (
         SELECT ${COLS},
                CASE WHEN m.sched_at IS NOT NULL THEN m.sched_at
                     WHEN m.status = 'completed' THEN m.updated_at
                     WHEN e.kind = 'tournament' AND e.status = 'in_progress' THEN m.ready_at END AS at
           ${FROM}
          WHERE m.is_bye = 0 AND ${listedSql("e")}
       ) WHERE at >= ?1 AND at < ?2
       ORDER BY at, id
       LIMIT ${MAX_MATCHES}`,
    ).bind(from, to),
    c.env.DB.prepare(
      `SELECT ${COLS}, 0 AS at
         ${FROM}
        WHERE m.is_bye = 0 AND m.status = 'pending' AND m.sched_at IS NULL
          AND e.kind = 'league' AND e.status = 'in_progress' AND ${listedSql("e")}
        ORDER BY m.id`,
    ),
  ]);
  // Matches with a time come first, then the ones still to be announced.
  const rows = [...timed.results, ...tbaMatches(untimed.results, from, to)].slice(0, MAX_MATCHES);

  // Grouped by league / tournament, in the order each one's first match comes up.
  const events = new Map<number, TickerEvent>();
  for (const r of rows) {
    let ev = events.get(r.event_id);
    if (!ev) {
      ev = { id: r.event_id, name: r.event_name, kind: r.kind, logo_at: r.logo_at, series_id: r.series_id, series_logo_at: r.series_logo_at, matches: [] };
      events.set(r.event_id, ev);
    }
    const done = r.status === "completed";
    ev.matches.push({
      id: r.id,
      event_id: r.event_id,
      at: r.at,
      status: r.status,
      scheduled: r.sched_at !== null,
      tba: r.kind === "league" && !done && r.sched_at === null,
      where: matchWhere(r.kind, r),
      score1: done ? r.score1 : null,
      score2: done ? r.score2 : null,
      winner: done ? (r.winner_id === r.team1_id ? 1 : r.winner_id === r.team2_id ? 2 : null) : null,
      forfeit: done && r.forfeit_team_id !== null,
      team1: { name: r.team1_name, tag: r.team1_tag },
      team2: { name: r.team2_name, tag: r.team2_tag },
    });
  }
  c.header("Cache-Control", "public, max-age=60");
  return c.json({ events: [...events.values()] });
});
