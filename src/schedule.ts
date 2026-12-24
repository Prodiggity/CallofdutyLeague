import { Hono } from "hono";
import type { Context } from "hono";
import { bannedMessage, isBanned, requireUser } from "./auth";
import {
  afterResult,
  applyResult,
  bestOfFor,
  canManage,
  checkNeutral,
  handle,
  leadTeams,
  loadMatch,
  matchWhere,
  ResultError,
} from "./events";
import type { EventRow, MatchRow } from "./events";
import { eventAlert, teamAlert } from "./discord";
import type { AppEnv, Env, User } from "./types";
import { fail, readJson } from "./util";
import { leagueWeekStart, playoffWeekStart } from "./weekdates";

// Match times and no-shows, on the match page's "Match time" tab.
//
// Leagues: the owner, captain or coach of either team proposes a day and time inside the match's
// week and the other team accepts it. Either team can report the other as a no-show (after the
// agreed time, if there is one); the other team then has 24 hours to dispute it and pick a new
// time, or it forfeits.
//
// Tournaments are one-day events, so there's no time to agree: when both teams are known everyone
// playing gets a "your match is ready" notification (markReady in events.ts). 10 minutes after
// that either side can report a no-show, and the other side has 15 minutes to dispute it and play,
// or it forfeits.
//
// A disputed no-show goes to the host and event admins (like a disputed score), who award the
// forfeit or drop the report. Reporting a score also closes a no-show report.

export const schedule = new Hono<AppEnv>();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** How long before a no-show can be reported, and how long the other team has to answer it. */
export const NOSHOW_RULES = {
  league: { wait: 0, reply: 24 * HOUR },
  tournament: { wait: 10 * MINUTE, reply: 15 * MINUTE },
} as const;

/**
 * The week a league match is meant to be played. Week 1 starts when the league starts (the later
 * of its start date and when the host pressed Start); each week is 7 days unless the host picked
 * other dates (weekdates.ts). Playoff matches are
 * played in their playoff week (playoff week 1 starts at events.playoffs_at, see playoffweeks.ts);
 * if both teams only become known late, they get at least 2 days from then. Playoff brackets drawn
 * before playoff weeks existed give each match the 7 days after both teams are known.
 * Tournaments have no window.
 */
export function playWindow(
  event: Pick<EventRow, "kind" | "starts_at" | "started_at" | "created_at" | "playoffs_at" | "week_starts">,
  match: Pick<MatchRow, "stage" | "week" | "round" | "ready_at">,
) {
  if (event.kind !== "league") return null;
  if (match.stage === "playoff") {
    if (match.week === null || !event.playoffs_at)
      return match.ready_at ? { start: match.ready_at, end: match.ready_at + WEEK } : null;
    const start = playoffWeekStart(event, event.playoffs_at, match.week);
    const end = playoffWeekStart(event, event.playoffs_at, match.week + 1);
    if (match.ready_at && match.ready_at > start) return { start: match.ready_at, end: Math.max(end, match.ready_at + 2 * DAY) };
    return { start, end };
  }
  const week = match.week ?? match.round;
  return { start: leagueWeekStart(event, week), end: leagueWeekStart(event, week + 1) };
}

/** Times teams may pick: the match week, stretched to 7 days after a no-show report so a missed match can be replayed. */
export function pickWindow(event: Parameters<typeof playWindow>[0], match: Parameters<typeof playWindow>[1] & Pick<MatchRow, "noshow_at">) {
  const w = playWindow(event, match);
  if (!w) return null;
  return match.noshow_at ? { start: w.start, end: Math.max(w.end, match.noshow_at + WEEK) } : w;
}

// ---- Helpers ----

function checkNotBanned(user: User) {
  if (isBanned(user.banned_until)) throw new ResultError(403, bannedMessage(user));
}

/** Both teams known, event running, no result yet. */
function checkLive(event: EventRow, match: MatchRow) {
  if (event.status === "registration") throw new ResultError(409, "The event hasn't started yet.");
  if (event.status === "completed") throw new ResultError(409, "This event is finished.");
  if (match.is_bye || match.team1_id === null || match.team2_id === null) throw new ResultError(400, "Both teams aren't known yet for this match.");
  if (match.status === "completed") throw new ResultError(409, "This match is already finished.");
}

/** The viewer's team in this match (owner, captain or coach), or a 403. */
async function myLeadTeam(c: Context<AppEnv>, match: MatchRow) {
  const leads = await leadTeams(c.env.DB, c.get("user")!.id, match);
  if (!leads.length) throw new ResultError(403, "Only the owners, captains and coaches of the two teams in this match can do this.");
  return leads[0];
}

const otherTeam = (match: MatchRow, teamId: number) => (teamId === match.team1_id ? match.team2_id! : match.team1_id!);

function readTime(body: Record<string, unknown>) {
  const at = Number(body.at);
  if (!Number.isFinite(at) || at <= 0) throw new ResultError(400, "Choose a day and time.");
  return Math.round(at / MINUTE) * MINUTE;
}

/** A proposed time must be in the future and inside the match's week (or the stretched window after a no-show). */
function checkTime(event: EventRow, match: MatchRow, at: number) {
  const w = pickWindow(event, match);
  if (!w) throw new ResultError(400, "Match times are only agreed in leagues.");
  if (at < Date.now()) throw new ResultError(400, "That time has already passed. Pick a time in the future.");
  if (at < w.start || at >= w.end)
    throw new ResultError(400, `Pick a time inside this match's week (${match.stage === "playoff" ? (match.week !== null && event.playoffs_at ? `playoff week ${match.week}` : "the 7 days after the match was set") : `week ${match.week ?? match.round}`}).`);
}

async function teamNames(db: D1Database, match: Pick<MatchRow, "team1_id" | "team2_id">) {
  const r = await db
    .prepare(
      `SELECT t.id, COALESCE(su.username, t.name) AS name FROM teams t LEFT JOIN users su ON su.id = t.solo_user_id WHERE t.id IN (?, ?)`,
    )
    .bind(match.team1_id ?? 0, match.team2_id ?? 0)
    .all<{ id: number; name: string }>();
  return (id: number | null) => r.results.find((t) => t.id === id)?.name ?? "A team";
}

/**
 * Notifies a team about its match: the owner, captain and coach, plus (tournaments) the players
 * picked to play, since in a one-day event they're the ones who need to get in the lobby.
 */
function notifyTeam(db: D1Database, event: EventRow, match: MatchRow, teamId: number, message: string, sub: "times" | "noshows", now = Date.now()) {
  return [
    teamAlert(db, `matches_${sub}`, teamId, event.id, message, `/match?id=${match.id}`),
    db
    .prepare(
      `INSERT INTO notifications (user_id, event_id, message, link, created_at)
       SELECT DISTINCT uid, ?1, ?2, ?3, ?4 FROM (
         SELECT owner_id AS uid FROM teams WHERE id = ?5 UNION SELECT captain_id FROM teams WHERE id = ?5
         UNION SELECT coach_id FROM teams WHERE id = ?5
         UNION SELECT user_id FROM event_players WHERE event_id = ?1 AND team_id = ?5 AND ?6 = 'tournament') WHERE uid IS NOT NULL`,
    )
    .bind(event.id, message, `/match?id=${match.id}`, now, teamId, event.kind),
  ];
}

/** The host and the event's admins, as for a disputed score. */
function notifyOfficials(db: D1Database, event: EventRow, match: MatchRow, message: string) {
  return [
    eventAlert(db, "staff_noshows", event.id, message, `/match?id=${match.id}`),
    db
    .prepare(
      `INSERT INTO notifications (user_id, event_id, message, link, created_at)
       SELECT id, ?, ?, ?, ? FROM (SELECT ? AS id UNION SELECT user_id FROM event_admins WHERE event_id = ?)`,
    )
    .bind(event.id, message, `/match?id=${match.id}`, Date.now(), event.organizer_id, event.id),
  ];
}

const where = (event: EventRow, match: MatchRow) => `${event.name} (${matchWhere(event.kind, match)})`;

// ---- League match time ----

// Propose a day and time. If the other team already proposed exactly this time, it's agreed.
schedule.post(
  "/matches/:id/time",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    if (event.kind !== "league") return fail(c, 400, "Tournaments are played on the day, so there's no match time to agree.");
    checkLive(event, match);
    checkNotBanned(user);
    if (match.report_team_id !== null) return fail(c, 409, "A score has already been reported for this match.");
    const mine = await myLeadTeam(c, match);
    const at = readTime(await readJson(c));
    checkTime(event, match, at);
    const db = c.env.DB;
    const name = await teamNames(db, match);
    if (match.sched_prop_team !== null && match.sched_prop_team !== mine && match.sched_prop_at === at) {
      await agree(c, event, match, mine);
      return c.json({ ok: true, state: "agreed" });
    }
    if (match.sched_at === at && match.sched_prop_at === null) return fail(c, 409, "That's already the agreed time.");
    const r = await db
      .prepare("UPDATE matches SET sched_prop_at = ?, sched_prop_team = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .bind(at, mine, Date.now(), match.id)
      .run();
    if (!r.meta.changes) return fail(c, 409, "This match just changed. Refresh the page.");
    await db.batch(notifyTeam(
      db, event, match, otherTeam(match, mine),
      `${name(mine)} proposed a ${match.sched_at ? "new " : ""}match time for ${name(mine)} vs ${name(otherTeam(match, mine))} in ${where(event, match)}. Open the match to accept it or suggest another.`, "times"));
    return c.json({ ok: true, state: "proposed" });
  }),
);

/** The other team accepts the proposal. Agreeing a new time also settles a no-show report. */
async function agree(c: Context<AppEnv>, event: EventRow, match: MatchRow, mine: number) {
  const db = c.env.DB;
  const name = await teamNames(db, match);
  const r = await db
    .prepare(
      `UPDATE matches SET sched_at = sched_prop_at, sched_prop_at = NULL, sched_prop_team = NULL,
              noshow_team_id = NULL, noshow_at = NULL, noshow_deadline = NULL, noshow_disputed = 0, updated_at = ?
        WHERE id = ? AND sched_prop_at = ? AND status = 'pending'`,
    )
    .bind(Date.now(), match.id, match.sched_prop_at)
    .run();
  if (!r.meta.changes) throw new ResultError(409, "That proposal just changed. Refresh the page.");
  const statements = [
    ...notifyTeam(db, event, match, match.sched_prop_team!, `${name(mine)} accepted your match time for ${name(match.sched_prop_team)} vs ${name(mine)} in ${where(event, match)}.`, "times"),
  ];
  if (match.noshow_team_id !== null && match.noshow_disputed)
    statements.push(...notifyOfficials(db, event, match, `The no-show dispute in ${where(event, match)} (${name(match.team1_id)} vs ${name(match.team2_id)}) is settled: both teams agreed a new match time.`));
  await db.batch(statements);
}

schedule.post(
  "/matches/:id/time/accept",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    checkLive(event, match);
    checkNotBanned(user);
    const mine = await myLeadTeam(c, match);
    if (match.sched_prop_at === null) return fail(c, 409, "There's no proposed time to accept.");
    if (match.sched_prop_team === mine) return fail(c, 403, "The other team has to accept your proposal.");
    if (match.sched_prop_at < Date.now()) return fail(c, 409, "That time has already passed. Propose a new one.");
    await agree(c, event, match, mine);
    return c.json({ ok: true, state: "agreed" });
  }),
);

// The proposing team withdraws its proposal, or the other team turns it down.
schedule.delete(
  "/matches/:id/time/proposal",
  requireUser,
  handle(async (c) => {
    const { match, event } = await loadMatch(c);
    checkLive(event, match);
    const mine = await myLeadTeam(c, match);
    if (match.sched_prop_at === null) return fail(c, 409, "There's no proposed time.");
    const db = c.env.DB;
    await db.prepare("UPDATE matches SET sched_prop_at = NULL, sched_prop_team = NULL, updated_at = ? WHERE id = ?").bind(Date.now(), match.id).run();
    if (match.sched_prop_team !== mine) {
      const name = await teamNames(db, match);
      await db.batch(notifyTeam(db, event, match, match.sched_prop_team!, `${name(mine)} turned down your proposed match time in ${where(event, match)}. Suggest another one.`, "times"));
    }
    return c.json({ ok: true });
  }),
);

// ---- No-shows ----

/** Why the viewer's team can't report a no-show yet, or null if it can. */
export function noShowBlock(event: EventRow, match: MatchRow, now = Date.now()) {
  if (match.report_team_id !== null) return "A score has been reported, so there's no no-show to report.";
  if (event.kind === "league") {
    const w = playWindow(event, match);
    if (match.sched_at !== null && now < match.sched_at) return "You can report a no-show once the agreed match time has passed.";
    if (match.sched_at === null && w && now < w.start) return "This match's week hasn't started yet.";
    return null;
  }
  const opens = (match.ready_at ?? now) + NOSHOW_RULES.tournament.wait;
  if (now < opens) return `No-shows can be reported 10 minutes after the match was ready.`;
  return null;
}

// Report the other team as a no-show. If the other team already reported this team, the second
// report counts as a dispute and the host and event admins decide.
schedule.post(
  "/matches/:id/noshow",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    checkLive(event, match);
    checkNotBanned(user);
    const mine = await myLeadTeam(c, match);
    const db = c.env.DB;
    const name = await teamNames(db, match);
    const them = otherTeam(match, mine);
    const now = Date.now();
    if (match.noshow_team_id === mine) return fail(c, 409, "You've already reported them as a no-show.");
    if (match.noshow_team_id !== null) {
      // Both teams say the other didn't show: a neutral host or event admin decides.
      if (match.noshow_disputed) return fail(c, 409, "This no-show is already disputed. The host or an event admin will decide.");
      const r = await db
        .prepare("UPDATE matches SET noshow_disputed = 1, updated_at = ? WHERE id = ? AND noshow_team_id = ? AND noshow_disputed = 0 AND noshow_deadline > ?")
        .bind(now, match.id, them, now)
        .run();
      if (!r.meta.changes) return fail(c, 409, "The time to answer their report has run out. Refresh the page.");
      await db.batch([
        ...notifyTeam(db, event, match, them, `${name(mine)} says your team didn't show either in ${where(event, match)}. The host or an event admin will decide.`, "noshows"),
        ...notifyOfficials(db, event, match, `No-show dispute in ${where(event, match)}: ${name(match.team1_id)} and ${name(match.team2_id)} each say the other didn't show. Open the match to decide.`),
      ]);
      return c.json({ ok: true, state: "disputed" });
    }
    const blocked = noShowBlock(event, match, now);
    if (blocked) return fail(c, 409, blocked);
    const deadline = now + NOSHOW_RULES[event.kind].reply;
    const r = await db
      .prepare(
        `UPDATE matches SET noshow_team_id = ?, noshow_at = ?, noshow_deadline = ?, noshow_disputed = 0, updated_at = ?
          WHERE id = ? AND status = 'pending' AND noshow_team_id IS NULL AND report_team_id IS NULL`,
      )
      .bind(mine, now, deadline, now, match.id)
      .run();
    if (!r.meta.changes) return fail(c, 409, "This match just changed. Refresh the page.");
    await db.batch(notifyTeam(
      db, event, match, them,
      event.kind === "league"
        ? `${name(mine)} reported your team as a no-show in ${where(event, match)}. You have 24 hours to dispute it and pick a new match time, or you forfeit the match.`
        : `${name(mine)} reported you as a no-show in ${where(event, match)}. You have 15 minutes to dispute it and play the match, or you forfeit.`,
      "noshows", now));
    return c.json({ ok: true, state: "reported" });
  }),
);

// The reported team disputes. Leagues: with a new match time for the other team to accept.
schedule.post(
  "/matches/:id/noshow/dispute",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    checkLive(event, match);
    checkNotBanned(user);
    const mine = await myLeadTeam(c, match);
    if (match.noshow_team_id === null) return fail(c, 409, "There's no no-show report to dispute.");
    if (match.noshow_team_id === mine) return fail(c, 403, "Your team made this report.");
    if (match.noshow_disputed) return fail(c, 409, "You've already disputed it. The host or an event admin will decide.");
    const now = Date.now();
    if ((match.noshow_deadline ?? 0) <= now) return fail(c, 409, "The time to dispute has run out.");
    const db = c.env.DB;
    let at: number | null = null;
    if (event.kind === "league") {
      at = readTime(await readJson(c));
      checkTime(event, match, at);
    }
    const r = await db
      .prepare(
        `UPDATE matches SET noshow_disputed = 1, sched_prop_at = COALESCE(?, sched_prop_at), sched_prop_team = CASE WHEN ? IS NULL THEN sched_prop_team ELSE ? END,
                updated_at = ? WHERE id = ? AND noshow_team_id = ? AND noshow_disputed = 0 AND noshow_deadline > ?`,
      )
      .bind(at, at, mine, now, match.id, match.noshow_team_id, now)
      .run();
    if (!r.meta.changes) return fail(c, 409, "This match just changed. Refresh the page.");
    const name = await teamNames(db, match);
    await db.batch([
      ...notifyTeam(
        db, event, match, match.noshow_team_id,
        event.kind === "league"
          ? `${name(mine)} disputed your no-show report in ${where(event, match)} and proposed a new match time. Accept it to replay the match, or the host or an event admin will decide.`
          : `${name(mine)} disputed your no-show report in ${where(event, match)}. Play the match now and report the score, or the host or an event admin will decide.`, "noshows"),
      ...notifyOfficials(db, event, match, `No-show dispute in ${where(event, match)}: ${name(match.noshow_team_id)} reported ${name(mine)} as a no-show and ${name(mine)} disputes it. Open the match to decide.`),
    ]);
    return c.json({ ok: true, state: "disputed" });
  }),
);

// The reporting team withdraws its report (e.g. the other team turned up late), or a neutral host
// or event admin drops it.
schedule.delete(
  "/matches/:id/noshow",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    checkLive(event, match);
    if (match.noshow_team_id === null) return fail(c, 409, "There's no no-show report.");
    const db = c.env.DB;
    const leads = await leadTeams(db, user.id, match);
    const byReporter = leads.includes(match.noshow_team_id);
    if (!byReporter) {
      if (!(await canManage(c, user, event))) return fail(c, 403, "Only the team that reported it, the host or an event admin can drop this report.");
      await checkNeutral(c, match);
    }
    await db
      .prepare("UPDATE matches SET noshow_team_id = NULL, noshow_at = NULL, noshow_deadline = NULL, noshow_disputed = 0, updated_at = ? WHERE id = ?")
      .bind(Date.now(), match.id)
      .run();
    const name = await teamNames(db, match);
    const them = otherTeam(match, match.noshow_team_id);
    await db.batch(notifyTeam(
      db, event, match, them,
      byReporter
        ? `${name(match.noshow_team_id)} withdrew their no-show report against your team in ${where(event, match)}.`
        : `The host dropped the no-show report against your team in ${where(event, match)}. The match goes ahead.`, "noshows"));
    return c.json({ ok: true });
  }),
);

// A neutral host or event admin awards the match: body.team_id forfeits.
schedule.post(
  "/matches/:id/forfeit",
  requireUser,
  handle(async (c) => {
    const user = c.get("user")!;
    const { match, event } = await loadMatch(c);
    if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can award a forfeit.");
    checkLive(event, match);
    await checkNeutral(c, match);
    const loser = Number((await readJson(c)).team_id);
    if (loser !== match.team1_id && loser !== match.team2_id) return fail(c, 400, "Choose which team forfeits.");
    await forfeit(c, event, match, loser, "the host's decision");
    return c.json({ ok: true });
  }),
);

/** Ends the match as a forfeit: the other team wins the series without maps being played. */
async function forfeit(c: Context<AppEnv>, event: EventRow, match: MatchRow, loser: number, why: string) {
  const db = c.env.DB;
  const toWin = Math.ceil(bestOfFor(event, match) / 2);
  const [s1, s2] = loser === match.team1_id ? [0, toWin] : [toWin, 0];
  await applyResult(c, event, match, s1, s2);
  await db.prepare("UPDATE matches SET forfeit_team_id = ? WHERE id = ?").bind(loser, match.id).run();
  await afterResult(c, event, match.id, null);
  const name = await teamNames(db, match);
  const winner = otherTeam(match, loser);
  await db.batch([
    ...notifyTeam(db, event, match, loser, `Your team forfeited ${name(match.team1_id)} vs ${name(match.team2_id)} in ${where(event, match)} (no-show, ${why}).`, "noshows"),
    ...notifyTeam(db, event, match, winner, `You won ${name(match.team1_id)} vs ${name(match.team2_id)} in ${where(event, match)} by forfeit: ${name(loser)} was a no-show (${why}).`, "noshows"),
  ]);
}

/** A request context for code that runs without a request (the cron). */
const bare = (env: Env) => ({ env, get: () => null }) as unknown as Context<AppEnv>;

/**
 * Turns no-show reports nobody disputed in time into forfeits. Runs every minute from the cron,
 * and when a match or event page loads so nobody waits on the cron.
 */
export async function expireNoShows(env: Env, only?: { eventId?: number; matchId?: number }) {
  const db = env.DB;
  const now = Date.now();
  const due = await db
    .prepare(
      `SELECT * FROM matches WHERE noshow_team_id IS NOT NULL AND noshow_disputed = 0 AND noshow_deadline <= ? AND status = 'pending'
          AND (?2 IS NULL OR event_id = ?2) AND (?3 IS NULL OR id = ?3) LIMIT 50`,
    )
    .bind(now, only?.eventId ?? null, only?.matchId ?? null)
    .all<MatchRow>();
  for (const match of due.results) {
    // Claim it so only one request forfeits the match.
    const claim = await db
      .prepare("UPDATE matches SET noshow_disputed = 2 WHERE id = ? AND noshow_disputed = 0 AND noshow_team_id = ?")
      .bind(match.id, match.noshow_team_id)
      .run();
    if (!claim.meta.changes) continue;
    const event = await db.prepare("SELECT * FROM events WHERE id = ?").bind(match.event_id).first<EventRow>();
    if (!event) continue;
    const c = bare(env);
    try {
      await forfeit(c, event, match, otherTeam(match, match.noshow_team_id!), "no dispute in time");
    } catch (err) {
      // E.g. a later bracket match already has a result. Leave it for the host to decide.
      await db.prepare("UPDATE matches SET noshow_disputed = 1 WHERE id = ?").bind(match.id).run();
      const name = await teamNames(db, match);
      await db.batch(notifyOfficials(
        db, event, match,
        `${name(otherTeam(match, match.noshow_team_id!))} didn't answer a no-show report in ${where(event, match)}, but the forfeit couldn't be applied automatically${err instanceof ResultError ? ` (${err.message})` : ""}. Open the match to decide.`,
      ));
    }
  }
}
