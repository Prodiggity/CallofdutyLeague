import { Hono } from "hono";
import { bannedMessage, isBanned, requireUser } from "./auth";
import type { User } from "./types";
import { eventAlert } from "./discord";
import { canManage, getEvent } from "./events";
import type { AppEnv } from "./types";

/** A banned host or event admin is told why they can't (canManage already says no). */
const banned = (u: User) => !u.is_admin && isBanned(u.banned_until);
import { fail, readJson } from "./util";

// Announcements on an event page (built for leagues; tournaments get them too).
//
// The host, a site admin or one of the event's admins posts, edits and deletes announcements on the
// event's Announcements tab. Banned hosts and event admins can't while the ban lasts (see canManage).
// Everyone can read them, logged out too, newest first. Posting one can tell every player on the
// event's teams on their dashboard (and so by Discord DM for linked players) and post it in the
// event's Discord channel if the host added one. Edits don't send anything.

export const announcements = new Hono<AppEnv>();

export const MAX_TITLE = 100;
export const MAX_BODY = 2000;

export type Announcement = { id: number; title: string; body: string; author: string | null; created_at: number; edited_at: number | null };

/** An event's announcements, newest first. */
export async function listAnnouncements(db: D1Database, eventId: number) {
  const rows = await db
    .prepare(
      `SELECT a.id, a.title, a.body, u.username AS author, a.created_at, a.edited_at
         FROM event_announcements a LEFT JOIN users u ON u.id = a.author_id
        WHERE a.event_id = ? ORDER BY a.created_at DESC, a.id DESC`,
    )
    .bind(eventId)
    .all<Announcement>();
  return rows.results;
}

function readAnnouncement(body: Record<string, unknown>) {
  const title = String(body.title ?? "").trim().replace(/\s+/g, " ");
  const text = String(body.body ?? "").replace(/\r\n/g, "\n").trim();
  if (!title) return { error: "Give the announcement a title." };
  if (title.length > MAX_TITLE) return { error: `Titles can be at most ${MAX_TITLE} characters.` };
  if (!text) return { error: "Write the announcement first." };
  if (text.length > MAX_BODY) return { error: `Announcements can be at most ${MAX_BODY} characters.` };
  return { title, text };
}

const idOf = (raw: string) => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const NO_RIGHTS = "Only the host or an event admin can post announcements.";

announcements.get("/events/:id/announcements", async (c) => {
  const event = await getEvent(c, idOf(c.req.param("id")));
  if (!event) return fail(c, 404, "Event not found.");
  return c.json({ announcements: await listAnnouncements(c.env.DB, event.id) });
});

announcements.post("/events/:id/announcements", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idOf(c.req.param("id")));
  if (!event) return fail(c, 404, "Event not found.");
  if (banned(user)) return fail(c, 403, bannedMessage(user));
  if (!(await canManage(c, user, event))) return fail(c, 403, NO_RIGHTS);
  const body = await readJson(c);
  const a = readAnnouncement(body);
  if (a.error !== undefined) return fail(c, 400, a.error);
  const db = c.env.DB;
  const now = Date.now();
  const row = await db
    .prepare("INSERT INTO event_announcements (event_id, author_id, title, body, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id")
    .bind(event.id, user.id, a.title, a.text, now)
    .first<{ id: number }>();
  // "Notify teams" is on unless the host turns it off (e.g. fixing a typo by reposting).
  let notified = 0;
  if (body.notify !== false) {
    const link = `/event?id=${event.id}#announcements`;
    const preview = a.text.length > 300 ? `${a.text.slice(0, 300)}…` : a.text;
    // Every player on a signed-up team (and 1v1 entrants), plus the host and event admins, except the poster.
    const [sent] = await db.batch([
      db
        .prepare(
          `INSERT INTO notifications (user_id, event_id, message, link, created_at)
           SELECT u, ?1, ?2, ?3, ?4 FROM (
             SELECT m.user_id AS u FROM event_teams et JOIN team_members m ON m.team_id = et.team_id WHERE et.event_id = ?1
             UNION SELECT t.solo_user_id FROM event_teams et JOIN teams t ON t.id = et.team_id WHERE et.event_id = ?1
             UNION SELECT organizer_id FROM events WHERE id = ?1
             UNION SELECT user_id FROM event_admins WHERE event_id = ?1
           ) WHERE u IS NOT NULL AND u != ?5`,
        )
        .bind(event.id, `📣 ${event.name}: ${a.title}`, link, now, user.id),
      eventAlert(db, "news_announcements", event.id, `📣 **${event.name}: ${a.title}**\n${preview}`, link, false),
    ]);
    notified = sent.meta.changes ?? 0;
  }
  return c.json({ ok: true, id: row?.id, notified });
});

announcements.patch("/events/:id/announcements/:aid", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idOf(c.req.param("id")));
  if (!event) return fail(c, 404, "Event not found.");
  if (banned(user)) return fail(c, 403, bannedMessage(user));
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can edit announcements.");
  const a = readAnnouncement(await readJson(c));
  if (a.error !== undefined) return fail(c, 400, a.error);
  const r = await c.env.DB.prepare("UPDATE event_announcements SET title = ?, body = ?, edited_at = ? WHERE id = ? AND event_id = ?")
    .bind(a.title, a.text, Date.now(), idOf(c.req.param("aid")), event.id)
    .run();
  if (!r.meta.changes) return fail(c, 404, "Announcement not found.");
  return c.json({ ok: true });
});

announcements.delete("/events/:id/announcements/:aid", requireUser, async (c) => {
  const user = c.get("user")!;
  const event = await getEvent(c, idOf(c.req.param("id")));
  if (!event) return fail(c, 404, "Event not found.");
  if (banned(user)) return fail(c, 403, bannedMessage(user));
  if (!(await canManage(c, user, event))) return fail(c, 403, "Only the host or an event admin can delete announcements.");
  const r = await c.env.DB.prepare("DELETE FROM event_announcements WHERE id = ? AND event_id = ?")
    .bind(idOf(c.req.param("aid")), event.id)
    .run();
  if (!r.meta.changes) return fail(c, 404, "Announcement not found.");
  return c.json({ ok: true });
});
