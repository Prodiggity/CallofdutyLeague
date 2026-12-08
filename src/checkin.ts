import { Hono } from "hono";
import type { Context } from "hono";
import { bannedMessage, isBanned, requireUser } from "./auth";
import { eventAlert, teamAlert } from "./discord";
import { canManage, getEvent } from "./events";
import type { EventRow } from "./events";
import type { AppEnv, Env } from "./types";
import { fail, readJson } from "./util";

// Tournament check-in.
//
// The host picks a check-in window (e.g. 15 minutes) and a start time. Check-in opens that many
// minutes before the start and closes at the start time. Each signed-up team's owner, captain or
// coach (or the player in a 1v1) presses "Check in". When the host starts the tournament, teams
// that haven't checked in are dropped before the seeds are drawn, so no-shows never make the
// bracket. The host or an event admin can check a team in by hand (e.g. it said so in Discord).
//
// The one-minute cron sends the alerts: "check-in is open" to every team, "5 minutes left" to teams
// that haven't checked in, and "check-in closed, start the tournament" to the host and event admins.

export const checkin = new Hono<AppEnv>();

const MINUTE = 60_000;
export const CHECKIN_WINDOWS = [0, 10, 15, 20, 30, 45, 60];
const REMIND_BEFORE = 5 * MINUTE;

type CheckinEvent = Pick<EventRow, "kind" | "status" | "starts_at" | "checkin_minutes">;

/** When check-in opens and closes, or null if this event has no check-in. */
export function checkinWindow(event: CheckinEvent) {
  if (event.kind !== "tournament" || !event.checkin_minutes || !event.starts_at) return null;
  return { opens: event.starts_at - event.checkin_minutes * MINUTE, closes: event.starts_at };
}

/** "open", "upcoming", "closed" or null (no check-in). */
export function checkinState(event: CheckinEvent, now = Date.now()) {
  const w = checkinWindow(event);
  if (!w || event.status !== "registration") return null;
  return now < w.opens ? "upcoming" : now < w.closes ? "open" : "closed";
}

const idOf = (c: Context<AppEnv>, name: string) => {
  const n = Number(c.req.param(name));
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** Notifies one entered team (owner, captain, coach, picked players) on the site and in its Discord channel. */
function teamNotice(db: D1Database, eventId: number, teamId: number, message: string) {
  const link = `/event?id=${eventId}`;
  return [
    db
      .prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT DISTINCT uid, ?1, ?2, ?3, ?4 FROM (
           SELECT owner_id AS uid FROM teams WHERE id = ?5 UNION SELECT captain_id FROM teams WHERE id = ?5
           UNION SELECT coach_id FROM teams WHERE id = ?5 UNION SELECT solo_user_id FROM teams WHERE id = ?5
           UNION SELECT user_id FROM event_players WHERE event_id = ?1 AND team_id = ?5) WHERE uid IS NOT NULL`,
      )
      .bind(eventId, message, link, Date.now(), teamId),
    teamAlert(db, "matches_checkin", teamId, eventId, message, link),
  ];
}

/** The host and event admins, on the site and in the event's Discord channel. */
function officialsNotice(db: D1Database, event: Pick<EventRow, "id" | "organizer_id">, message: string) {
  const link = `/event?id=${event.id}`;
  return [
    db
      .prepare(
        `INSERT INTO notifications (user_id, event_id, message, link, created_at)
         SELECT id, ?, ?, ?, ? FROM (SELECT ? AS id UNION SELECT user_id FROM event_admins WHERE event_id = ?)`,
      )
      .bind(event.id, message, link, Date.now(), event.organizer_id, event.id),
    eventAlert(db, "staff_checkin", event.id, message, link),
  ];
}

/** Can this player check this team in? Its owner, captain or coach, or the player in a 1v1. */
async function leadsTeam(db: D1Database, userId: number, teamId: number) {
  const r = await db
    .prepare("SELECT 1 AS x FROM teams WHERE id = ?1 AND (owner_id = ?2 OR captain_id = ?2 OR coach_id = ?2 OR solo_user_id = ?2)")
    .bind(teamId, userId)
    .first();
  return !!r;
}

async function loadEntry(c: Context<AppEnv>) {
  const event = await getEvent(c, idOf(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  const e = event;
  if (e.kind !== "tournament") return fail(c, 400, "Only tournaments have check-in.");
  if (e.status !== "registration") return fail(c, 409, "This tournament has already started.");
  if (!checkinWindow(e)) return fail(c, 409, "This tournament doesn't use check-in.");
  return e;
}

// Check a team in. body.teamId (any entry for the host). 1v1 players can leave it out.
checkin.post(
  "/events/:id/checkin",
  requireUser,
  async (c) => {
    const user = c.get("user")!;
    const event = await loadEntry(c);
    if (event instanceof Response) return event;
    const db = c.env.DB;
    const body = await readJson(c);
    let teamId = Number(body.teamId);
    if (!Number.isInteger(teamId) || teamId <= 0) {
      const solo = await db.prepare("SELECT id FROM teams WHERE solo_user_id = ?").bind(user.id).first<{ id: number }>();
      teamId = solo?.id ?? 0;
    }
    const entry = await db
      .prepare("SELECT checked_in_at FROM event_teams WHERE event_id = ? AND team_id = ?")
      .bind(event.id, teamId)
      .first<{ checked_in_at: number | null }>();
    if (!entry) return fail(c, 404, "That team isn't signed up for this tournament.");
    if (entry.checked_in_at) return fail(c, 409, "Already checked in.");
    const official = await canManage(c, user, event);
    if (!official) {
      if (!(await leadsTeam(db, user.id, teamId))) return fail(c, 403, "Only the team's owner, captain or coach can check it in.");
      if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user));
      const state = checkinState(event);
      if (state === "upcoming") return fail(c, 409, `Check-in opens ${event.checkin_minutes} minutes before the start.`);
      if (state === "closed") return fail(c, 409, "Check-in has closed. Ask the host to check you in.");
    }
    await db
      .prepare("UPDATE event_teams SET checked_in_at = ?, checked_in_by = ? WHERE event_id = ? AND team_id = ? AND checked_in_at IS NULL")
      .bind(Date.now(), user.id, event.id, teamId)
      .run();
    return c.json({ ok: true });
  },
);

// Undo a check-in: the team itself while check-in is open, or the host any time before the start.
checkin.delete("/events/:id/checkin/:teamId", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await loadEntry(c);
  if (event instanceof Response) return event;
  const teamId = idOf(c, "teamId") ?? 0;
  const db = c.env.DB;
  if (!(await canManage(c, user, event))) {
    if (!(await leadsTeam(db, user.id, teamId))) return fail(c, 403, "Only the team's owner, captain or coach, or the host, can do that.");
    if (checkinState(event) !== "open") return fail(c, 409, "Check-in isn't open.");
  }
  const r = await db.prepare("UPDATE event_teams SET checked_in_at = NULL, checked_in_by = NULL WHERE event_id = ? AND team_id = ?").bind(event.id, teamId).run();
  if (!r.meta.changes) return fail(c, 404, "That team isn't signed up.");
  return c.json({ ok: true });
});

// The host sets the start time and the check-in window (0 = off) while sign-ups are open.
checkin.put("/events/:id/checkin", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idOf(c, "id"));
  if (!event) return fail(c, 404, "Event not found.");
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can change check-in.");
  if (event.kind !== "tournament") return fail(c, 400, "Only tournaments have check-in.");
  if (event.status !== "registration") return fail(c, 409, "This tournament has already started.");
  const body = await readJson(c);
  const minutes = Number(body.minutes ?? 0);
  if (!CHECKIN_WINDOWS.includes(minutes)) return fail(c, 400, "Pick a check-in window.");
  let startsAt = event.starts_at;
  if (body.starts_at !== undefined) {
    startsAt = body.starts_at === null || body.starts_at === "" ? null : Number(body.starts_at);
    if (startsAt !== null && (!Number.isFinite(startsAt) || startsAt <= 0)) return fail(c, 400, "That start time isn't valid.");
    if (startsAt !== null && startsAt !== event.starts_at && startsAt < Date.now()) return fail(c, 400, "Pick a start time in the future.");
  }
  if (minutes && !startsAt) return fail(c, 400, "Set a start time first. Check-in opens before it.");
  const now = Date.now();
  const opens = startsAt ? startsAt - minutes * MINUTE : null;
  // If check-in now opens later than before, its alerts go out again at the new time.
  const reset = !minutes || (opens !== null && opens > now);
  await c.env.DB.prepare(
    `UPDATE events SET starts_at = ?, checkin_minutes = ?
            ${reset ? ", checkin_opened_at = NULL, checkin_reminded_at = NULL, checkin_closed_at = NULL" : ""} WHERE id = ?`,
  )
    .bind(startsAt, minutes, event.id)
    .run();
  if (!minutes) await c.env.DB.prepare("UPDATE event_teams SET checked_in_at = NULL, checked_in_by = NULL WHERE event_id = ?").bind(event.id).run();
  return c.json({ ok: true });
});

/**
 * Called when the host starts a tournament. With check-in on: refuses before check-in opens or
 * with fewer than 2 checked-in teams; otherwise returns the checked-in teams and drops the rest.
 * Returns null when the tournament has no check-in (every signed-up team plays).
 */
export async function checkinForStart(db: D1Database, event: EventRow) {
  const w = checkinWindow(event);
  if (!w) return null;
  const now = Date.now();
  if (now < w.opens)
    return { error: `Check-in hasn't opened yet (it opens ${event.checkin_minutes} minutes before the start). Wait for it, or turn check-in off.` };
  const rows = await db
    .prepare("SELECT team_id, checked_in_at FROM event_teams WHERE event_id = ?")
    .bind(event.id)
    .all<{ team_id: number; checked_in_at: number | null }>();
  const keep = rows.results.filter((r) => r.checked_in_at).map((r) => r.team_id);
  const drop = rows.results.filter((r) => !r.checked_in_at).map((r) => r.team_id);
  if (keep.length < 2)
    return { error: `Only ${keep.length} ${keep.length === 1 ? "entry has" : "entries have"} checked in. At least 2 need to before the tournament can start. You can check teams in by hand on the Teams tab.` };
  return { keep, drop };
}

/** After the start: removes the teams that didn't check in and tells them. */
export async function dropUnchecked(db: D1Database, event: EventRow, drop: number[]) {
  if (!drop.length) return;
  const msg = `${event.name} has started and your entry was removed because it didn't check in before the start.`;
  // Tell them first, while their picked players are still on record.
  await db.batch(drop.flatMap((teamId) => teamNotice(db, event.id, teamId, msg)));
  const ids = JSON.stringify(drop);
  await db.batch([
    db.prepare("DELETE FROM event_players WHERE event_id = ? AND team_id IN (SELECT value FROM json_each(?))").bind(event.id, ids),
    db.prepare("DELETE FROM event_teams WHERE event_id = ? AND team_id IN (SELECT value FROM json_each(?))").bind(event.id, ids),
  ]);
}

/** One-minute cron: check-in open, 5-minutes-left and check-in-closed alerts. */
export async function checkinTick(env: Env) {
  const db = env.DB;
  const now = Date.now();
  const base = `FROM events WHERE kind = 'tournament' AND status = 'registration' AND checkin_minutes > 0 AND starts_at IS NOT NULL`;
  type Row = EventRow;

  // Check-in is open.
  const opening = await db
    .prepare(`SELECT * ${base} AND checkin_opened_at IS NULL AND starts_at - checkin_minutes * 60000 <= ?1 AND starts_at > ?1 LIMIT 20`)
    .bind(now)
    .all<Row>();
  for (const e of opening.results) {
    const claim = await db.prepare("UPDATE events SET checkin_opened_at = ? WHERE id = ? AND checkin_opened_at IS NULL").bind(now, e.id).run();
    if (!claim.meta.changes) continue;
    const left = Math.max(1, Math.round((e.starts_at! - now) / MINUTE));
    const teams = await db.prepare("SELECT team_id FROM event_teams WHERE event_id = ? AND checked_in_at IS NULL").bind(e.id).all<{ team_id: number }>();
    const msg = `Check-in for ${e.name} is open. Check in on the event page in the next ${left} minutes or your entry is dropped when the tournament starts.`;
    await db.batch([
      ...teams.results.flatMap((t) => teamNotice(db, e.id, t.team_id, msg)),
      eventAlert(db, "news_checkin", e.id, `Check-in for **${e.name}** is open for the next ${left} minutes. Teams that don't check in are dropped before the bracket is drawn.`, `/event?id=${e.id}`, false),
    ]);
  }

  // 5 minutes left: only teams that still haven't checked in.
  const closing = await db
    .prepare(`SELECT * ${base} AND checkin_reminded_at IS NULL AND checkin_opened_at IS NOT NULL AND checkin_minutes > 5 AND starts_at - ?2 <= ?1 AND starts_at > ?1 LIMIT 20`)
    .bind(now, REMIND_BEFORE)
    .all<Row>();
  for (const e of closing.results) {
    const claim = await db.prepare("UPDATE events SET checkin_reminded_at = ? WHERE id = ? AND checkin_reminded_at IS NULL").bind(now, e.id).run();
    if (!claim.meta.changes) continue;
    const teams = await db.prepare("SELECT team_id FROM event_teams WHERE event_id = ? AND checked_in_at IS NULL").bind(e.id).all<{ team_id: number }>();
    if (!teams.results.length) continue;
    const left = Math.max(1, Math.round((e.starts_at! - now) / MINUTE));
    const msg = `${left} minute${left === 1 ? "" : "s"} left to check in for ${e.name}. You haven't checked in yet, and entries that don't are dropped when it starts.`;
    await db.batch(teams.results.flatMap((t) => teamNotice(db, e.id, t.team_id, msg)));
  }

  // Check-in closed: the host starts the tournament.
  const closed = await db.prepare(`SELECT * ${base} AND checkin_closed_at IS NULL AND starts_at <= ? LIMIT 20`).bind(now).all<Row>();
  for (const e of closed.results) {
    const claim = await db.prepare("UPDATE events SET checkin_closed_at = ? WHERE id = ? AND checkin_closed_at IS NULL").bind(now, e.id).run();
    if (!claim.meta.changes) continue;
    const n = await db
      .prepare("SELECT COUNT(*) AS total, COUNT(checked_in_at) AS done FROM event_teams WHERE event_id = ?")
      .bind(e.id)
      .first<{ total: number; done: number }>();
    await db.batch(
      officialsNotice(db, e, `Check-in for ${e.name} has closed: ${n?.done ?? 0} of ${n?.total ?? 0} checked in. Start the tournament to drop the rest and draw the bracket.`),
    );
  }
}
