import { Hono } from "hono";
import { isBanned } from "./auth";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// The pages linked from the footer on every page:
// - About: text site admins edit on the About page's Edit tab (same "# heading" / "- item" format as the CDL rules).
// - Contact Us: anyone can send a message (rate limited per IP in index.ts). The site can't send email yet,
//   so messages are kept here for site admins (Contact page, Messages tab) and admins are notified.
// - Apply: logged-in players apply to host leagues/tournaments or to become a partnered host. Admins approve
//   (which ticks the same rights as the Admin page's Manage panel) or decline on the Apply page's Applications tab.

export const MAX_ABOUT = 20_000;
export const MAX_CONTACT_MESSAGE = 3000;
export const MAX_APPLICATION_TEXT = 2000;
const MAX_NAME = 60;
const MAX_LINKS = 500;
const MAX_WAITING_CONTACT = 500;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Contact form topics (key: label). */
export const CONTACT_TOPICS: Record<string, string> = {
  general: "General question",
  account: "Account help",
  problem: "Report a problem or bug",
  player: "Report a player or team",
  events: "Leagues and tournaments",
  sponsor: "Sponsorship or partnership",
  other: "Something else",
};

const oneLine = (raw: unknown) => String(raw ?? "").replace(/\s+/g, " ").trim();
const multiLine = (raw: unknown) => String(raw ?? "").replace(/\r\n?/g, "\n").trim();

/** Notify every site admin (dashboard notification). */
function notifyAdmins(db: D1Database, message: string, link: string, now: number) {
  return db
    .prepare("INSERT INTO notifications (user_id, message, link, created_at) SELECT id, ?, ?, ? FROM users WHERE is_admin = 1")
    .bind(message, link, now);
}

// ---- Public ----
export const sitePages = new Hono<AppEnv>();

sitePages.get("/pages/about", async (c) => {
  const row = await c.env.DB.prepare("SELECT content, updated_at, updated_by FROM site_pages WHERE slug = 'about'").first();
  c.header("Cache-Control", "no-store");
  return c.json({ page: row ?? { content: "", updated_at: null, updated_by: null } });
});

sitePages.get("/contact/topics", (c) => c.json({ topics: CONTACT_TOPICS }));

sitePages.post("/contact", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const me = c.get("user");
  const name = oneLine(body.name) || me?.username || "";
  if (!name) return fail(c, 400, "Enter your name.");
  if (name.length > MAX_NAME) return fail(c, 400, `Names can be at most ${MAX_NAME} characters.`);
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(c, 400, "Enter an email address we can reply to.");
  const topic = String(body.topic ?? "");
  if (!(topic in CONTACT_TOPICS)) return fail(c, 400, "Choose what your message is about.");
  const message = multiLine(body.message);
  if (!message) return fail(c, 400, "Write your message.");
  if (message.length > MAX_CONTACT_MESSAGE) return fail(c, 400, `Please keep your message to ${MAX_CONTACT_MESSAGE.toLocaleString()} characters.`);
  const discord = oneLine(body.discord).slice(0, 40);
  const waiting = await db.prepare("SELECT COUNT(*) AS n FROM contact_messages WHERE handled_at IS NULL").first<{ n: number }>();
  if ((waiting?.n ?? 0) >= MAX_WAITING_CONTACT) return fail(c, 503, "We can't take new messages right now. Please try again later.");
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO contact_messages (name, email, discord, topic, message, user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(name, email, discord, topic, message, me?.id ?? null, now),
    notifyAdmins(db, `New Contact Us message from ${name}: ${CONTACT_TOPICS[topic]}.`, "/contact?tab=messages", now),
  ]);
  return c.json({ ok: true });
});

/** Your own waiting applications (so the Apply page can say "waiting for an answer"). */
sitePages.get("/host-applications/mine", async (c) => {
  const me = c.get("user");
  if (!me) return c.json({ applications: [] });
  const rows = await c.env.DB.prepare("SELECT kind, leagues, tournaments, created_at FROM host_applications WHERE user_id = ?").bind(me.id).all();
  c.header("Cache-Control", "no-store");
  return c.json({ applications: rows.results });
});

sitePages.post("/host-applications", async (c) => {
  const me = c.get("user");
  if (!me) return fail(c, 401, "Log in to apply.");
  if (isBanned(me.banned_until)) return fail(c, 403, "Banned players can't apply to host.");
  const db = c.env.DB;
  const body = await readJson(c);
  const kind = body.kind === "partner" ? "partner" : body.kind === "host" ? "host" : null;
  if (!kind) return fail(c, 400, "Choose what you're applying for.");
  let leagues = body.leagues === true;
  let tournaments = body.tournaments === true;
  if (kind === "host") {
    if (!leagues && !tournaments) return fail(c, 400, "Choose leagues, tournaments or both.");
    if (me.is_admin || me.is_partner) return fail(c, 400, "You can already host leagues and tournaments.");
    if (leagues && me.can_host_leagues) leagues = false;
    if (tournaments && me.can_host_tournaments) tournaments = false;
    if (!leagues && !tournaments) return fail(c, 400, "You can already host those.");
  } else {
    if (me.is_partner) return fail(c, 400, "You're already a partnered host.");
    leagues = tournaments = false;
  }
  const about = multiLine(body.about);
  if (!about) return fail(c, 400, kind === "host" ? "Tell us about the events you'd like to run." : "Tell us about you and your community.");
  if (about.length > MAX_APPLICATION_TEXT) return fail(c, 400, `Please keep it to ${MAX_APPLICATION_TEXT.toLocaleString()} characters.`);
  const links = multiLine(body.links);
  if (links.length > MAX_LINKS) return fail(c, 400, `Links can be at most ${MAX_LINKS} characters.`);
  const discord = oneLine(body.discord).slice(0, 40);
  const now = Date.now();
  const what = kind === "partner" ? "become a partnered host" : `host ${[leagues && "leagues", tournaments && "tournaments"].filter(Boolean).join(" and ")}`;
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO host_applications (user_id, kind, leagues, tournaments, about, links, discord, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(me.id, kind, leagues ? 1 : 0, tournaments ? 1 : 0, about, links, discord, now),
      notifyAdmins(db, `${me.username} applied to ${what}.`, "/apply?tab=applications", now),
    ]);
  } catch (e) {
    if (String(e).includes("UNIQUE")) return fail(c, 409, "You already have an application waiting for an answer.");
    throw e;
  }
  return c.json({ ok: true });
});

/** Take back your own waiting application. */
sitePages.delete("/host-applications/mine/:kind{host|partner}", async (c) => {
  const me = c.get("user");
  if (!me) return fail(c, 401, "Log in first.");
  await c.env.DB.prepare("DELETE FROM host_applications WHERE user_id = ? AND kind = ?").bind(me.id, c.req.param("kind")).run();
  return c.json({ ok: true });
});

// ---- Site admins (mounted under /api/admin, which already checks for admins) ----
export const adminSitePages = new Hono<AppEnv>();

/** Counts for the Admin page card and the admin tabs. */
adminSitePages.get("/footer-counts", async (c) => {
  const db = c.env.DB;
  const [msgs, apps] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM contact_messages WHERE handled_at IS NULL").first<{ n: number }>(),
    db.prepare("SELECT COUNT(*) AS n FROM host_applications").first<{ n: number }>(),
  ]);
  c.header("Cache-Control", "no-store");
  return c.json({ contact: msgs?.n ?? 0, applications: apps?.n ?? 0 });
});

adminSitePages.put("/pages/about", async (c) => {
  const me = c.get("user")!;
  const content = multiLine((await readJson(c)).content);
  if (!content) return fail(c, 400, "The About page can't be empty.");
  if (content.length > MAX_ABOUT) return fail(c, 400, `The About page can be at most ${MAX_ABOUT.toLocaleString()} characters.`);
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO site_pages (slug, content, updated_at, updated_by) VALUES ('about', ?, ?, ?)
     ON CONFLICT (slug) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  )
    .bind(content, now, me.username)
    .run();
  return c.json({ ok: true, updated_at: now });
});

adminSitePages.get("/contact-messages", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT m.id, m.name, m.email, m.discord, m.topic, m.message, m.created_at, m.handled_at, m.handled_by, u.username
       FROM contact_messages m LEFT JOIN users u ON u.id = m.user_id
      ORDER BY m.handled_at IS NOT NULL, CASE WHEN m.handled_at IS NULL THEN m.created_at ELSE -m.handled_at END
      LIMIT 300`,
  ).all();
  c.header("Cache-Control", "no-store");
  return c.json({ messages: rows.results, topics: CONTACT_TOPICS });
});

/** Mark handled (or back to waiting with { handled: false }). */
adminSitePages.post("/contact-messages/:id{[0-9]+}/handled", async (c) => {
  const me = c.get("user")!;
  const handled = (await readJson(c)).handled !== false;
  const res = await c.env.DB.prepare("UPDATE contact_messages SET handled_at = ?, handled_by = ? WHERE id = ?")
    .bind(handled ? Date.now() : null, handled ? me.username : null, Number(c.req.param("id")))
    .run();
  if (!res.meta.changes) return fail(c, 404, "That message is gone. Reload the page.");
  return c.json({ ok: true });
});

adminSitePages.delete("/contact-messages/:id{[0-9]+}", async (c) => {
  const res = await c.env.DB.prepare("DELETE FROM contact_messages WHERE id = ?").bind(Number(c.req.param("id"))).run();
  if (!res.meta.changes) return fail(c, 404, "That message is gone. Reload the page.");
  return c.json({ ok: true });
});

adminSitePages.get("/host-applications", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT a.id, a.kind, a.leagues, a.tournaments, a.about, a.links, a.discord, a.created_at,
            u.id AS user_id, u.username, u.ign, u.can_host_leagues, u.can_host_tournaments, u.is_partner, u.banned_until,
            (SELECT COUNT(*) FROM events e WHERE e.organizer_id = u.id) AS event_count
       FROM host_applications a JOIN users u ON u.id = a.user_id
      ORDER BY a.created_at`,
  ).all<{ banned_until: number | null }>();
  c.header("Cache-Control", "no-store");
  return c.json({ applications: rows.results.map((r) => ({ ...r, banned: isBanned(r.banned_until), banned_until: undefined })) });
});

type HostApp = { id: number; user_id: number; kind: "host" | "partner"; leagues: number; tournaments: number };

/** Approve: gives the rights asked for, notifies the player and removes the application. */
adminSitePages.post("/host-applications/:id{[0-9]+}/approve", async (c) => {
  const db = c.env.DB;
  const app = await db
    .prepare("SELECT id, user_id, kind, leagues, tournaments FROM host_applications WHERE id = ?")
    .bind(Number(c.req.param("id")))
    .first<HostApp>();
  if (!app) return fail(c, 404, "That application is gone. Reload the page.");
  const now = Date.now();
  const grant =
    app.kind === "partner"
      ? db.prepare("UPDATE users SET is_partner = 1 WHERE id = ?").bind(app.user_id)
      : db
          .prepare(
            `UPDATE users SET can_host_leagues = MAX(can_host_leagues, ?), can_host_tournaments = MAX(can_host_tournaments, ?) WHERE id = ?`,
          )
          .bind(app.leagues ? 1 : 0, app.tournaments ? 1 : 0, app.user_id);
  const what = [app.leagues && "leagues", app.tournaments && "tournaments"].filter(Boolean).join(" and ");
  const message =
    app.kind === "partner"
      ? "Your partner application was approved! You're now a partnered host: you can host leagues and tournaments, your profile shows a Partner badge, and your events are listed first."
      : `Your host application was approved! You can now host ${what}.`;
  const link = app.kind === "partner" || app.leagues ? "/leagues?tab=create" : "/tournaments?tab=create";
  await db.batch([
    grant,
    db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)").bind(app.user_id, message, link, now),
    db.prepare("DELETE FROM host_applications WHERE id = ?").bind(app.id),
  ]);
  return c.json({ ok: true });
});

/** Decline: notifies the player (with the admin's note, if any) and removes the application. */
adminSitePages.post("/host-applications/:id{[0-9]+}/decline", async (c) => {
  const db = c.env.DB;
  const note = oneLine((await readJson(c)).note).slice(0, 300);
  const app = await db.prepare("SELECT id, user_id, kind FROM host_applications WHERE id = ?").bind(Number(c.req.param("id"))).first<HostApp>();
  if (!app) return fail(c, 404, "That application is gone. Reload the page.");
  const message = `Your ${app.kind === "partner" ? "partner" : "host"} application wasn't approved this time.${note ? ` Admin note: ${note}` : ""}`;
  await db.batch([
    db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, '/apply', ?)").bind(app.user_id, message, Date.now()),
    db.prepare("DELETE FROM host_applications WHERE id = ?").bind(app.id),
  ]);
  return c.json({ ok: true });
});
