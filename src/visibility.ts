// Public / private leagues and tournaments.
//
// A private event is left out of every public list (Leagues and Tournaments pages, home page, search,
// series pages), but its page still opens for anyone with the link, and teams can sign up from there.
// The host, the event's admins, staff who can manage events, and players already in it still see it in
// the Leagues / Tournaments lists, marked Private.
//
// public_at: the host can set a time the event goes public by itself (the cron flips it, see publishDue).
// This is the hook for a future premium membership: "early access" would let premium members see
// private events that have a public_at coming up, before everyone else. Not built yet.

import type { User } from "./types";
import { can } from "./perms";

export type Visibility = "public" | "private";

/** SQL condition: the event (table alias) shows in public lists. */
export function listedSql(alias = "e") {
  return `${alias}.visibility = 'public'`;
}

/**
 * SQL condition for the Leagues / Tournaments lists: public events, plus private ones this user can see
 * there (host, event admin, or someone playing in it). `p` is the parameter holding the user's id
 * (bind -1 when logged out). Staff who manage events see everything, so they skip this.
 */
export function seenBySql(alias: string, p: string) {
  return `(${alias}.visibility = 'public' OR ${alias}.organizer_id = ${p}
    OR EXISTS (SELECT 1 FROM event_admins ea WHERE ea.event_id = ${alias}.id AND ea.user_id = ${p})
    OR EXISTS (SELECT 1 FROM event_teams vt JOIN team_members vm ON vm.team_id = vt.team_id WHERE vt.event_id = ${alias}.id AND vm.user_id = ${p})
    OR EXISTS (SELECT 1 FROM event_teams vt JOIN teams vtt ON vtt.id = vt.team_id WHERE vt.event_id = ${alias}.id AND (vtt.owner_id = ${p} OR vtt.solo_user_id = ${p}))
    OR EXISTS (SELECT 1 FROM event_players vp WHERE vp.event_id = ${alias}.id AND vp.user_id = ${p}))`;
}

/** True when the user sees every event in lists, private ones included (site staff who manage events). */
export function seesAllEvents(user: User | null | undefined) {
  return can(user, "events");
}

/** Reads the create form / Host tools values. Returns an error message, or the cleaned values. */
export function checkVisibility(body: Record<string, unknown>, now = Date.now()): { visibility: Visibility; public_at: number | null } | string {
  const v = String(body.visibility ?? "public");
  if (v !== "public" && v !== "private") return "Choose public or private.";
  if (v === "public") return { visibility: "public", public_at: null };
  let publicAt: number | null = null;
  if (body.public_at !== undefined && body.public_at !== null && body.public_at !== "") {
    publicAt = Number(body.public_at);
    if (!Number.isFinite(publicAt) || publicAt <= 0) return "That go-public date isn't valid.";
    if (publicAt <= now) return "The go-public time has to be in the future (or switch the event to public now).";
  }
  return { visibility: "private", public_at: publicAt };
}

/** Cron: private events whose go-public time has come become public. */
export async function publishDue(db: D1Database, now = Date.now()) {
  await db
    .prepare("UPDATE events SET visibility = 'public', public_at = NULL WHERE visibility = 'private' AND public_at IS NOT NULL AND public_at <= ?")
    .bind(now)
    .run();
}
