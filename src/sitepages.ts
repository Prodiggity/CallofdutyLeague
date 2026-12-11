import { can, notifyStaff } from "./perms";
import { Hono } from "hono";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";
import { sendContactEmail } from "./contactmail";
import { DEFAULT_PRIVACY, DEFAULT_TERMS } from "./legal";

// The pages linked from the footer on every page:
// - About, Privacy Policy, Terms of Service: text site admins edit on each page's Edit tab (same "# heading" /
//   "- item" format as the CDL rules). Privacy and Terms show the starter drafts in legal.ts until someone saves.
// - Contact Us: anyone can send a message (rate limited per IP in index.ts). Messages are kept here for site
//   admins (Contact page, Messages tab), admins are notified, and each message is also emailed to
//   CONTACT_EMAIL_TO (reply-to: the sender) through Cloudflare email (see src/contactmail.ts).
// - Apply: see apply.ts.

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
export function notifyAdmins(db: D1Database, message: string, link: string, now: number) {
  return db
    .prepare("INSERT INTO notifications (user_id, message, link, created_at) SELECT id, ?, ?, ? FROM users WHERE is_admin = 1")
    .bind(message, link, now);
}

// ---- Public ----
export const sitePages = new Hono<AppEnv>();

/** Pages admins can edit (slug: name used in messages). */
export const EDITABLE_PAGES: Record<string, string> = { about: "About page", privacy: "Privacy Policy", terms: "Terms of Service" };
const DEFAULT_CONTENT: Record<string, string> = { privacy: DEFAULT_PRIVACY, terms: DEFAULT_TERMS };

sitePages.get("/pages/:slug{about|privacy|terms}", async (c) => {
  const slug = c.req.param("slug");
  const row = await c.env.DB.prepare("SELECT content, updated_at, updated_by FROM site_pages WHERE slug = ?").bind(slug).first();
  c.header("Cache-Control", "no-store");
  return c.json({ page: row ?? { content: DEFAULT_CONTENT[slug] ?? "", updated_at: null, updated_by: null, is_default: slug in DEFAULT_CONTENT } });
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
    notifyStaff(db, "contact", `New Contact Us message from ${name}: ${CONTACT_TOPICS[topic]}.`, "/contact?tab=messages", now),
  ]);
  // Email a copy to CONTACT_EMAIL_TO (the message is already saved either way).
  const origin = new URL(c.req.url).origin;
  const text = [
    `From: ${name} <${email}>`,
    ...(discord ? [`Discord: ${discord}`] : []),
    ...(me ? [`Logged in as: ${me.username}`] : []),
    `About: ${CONTACT_TOPICS[topic]}`,
    "",
    message,
    "",
    "Reply to this email to answer them.",
    `All Contact Us messages: ${origin}/contact?tab=messages`,
  ].join("\n");
  c.executionCtx.waitUntil(sendContactEmail(c.env, `Contact Us: ${CONTACT_TOPICS[topic]} from ${name}`, text, { email, name }));
  return c.json({ ok: true });
});

// ---- Site admins (mounted under /api/admin, which already checks for admins) ----
export const adminSitePages = new Hono<AppEnv>();

/** Counts for the Admin page card and the admin tabs. */
adminSitePages.get("/footer-counts", async (c) => {
  const db = c.env.DB;
  const [msgs, apps] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM contact_messages WHERE handled_at IS NULL").first<{ n: number }>(),
    db.prepare("SELECT COUNT(*) AS n FROM applications").first<{ n: number }>(),
  ]);
  c.header("Cache-Control", "no-store");
  const me = c.get("user");
  return c.json({ contact: can(me, "contact") ? (msgs?.n ?? 0) : 0, applications: can(me, "applications") ? (apps?.n ?? 0) : 0 });
});

adminSitePages.put("/pages/:slug{about|privacy|terms}", async (c) => {
  const me = c.get("user")!;
  const slug = c.req.param("slug");
  const name = EDITABLE_PAGES[slug];
  const content = multiLine((await readJson(c)).content);
  if (!content) return fail(c, 400, `The ${name} can't be empty.`);
  if (content.length > MAX_ABOUT) return fail(c, 400, `The ${name} can be at most ${MAX_ABOUT.toLocaleString()} characters.`);
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO site_pages (slug, content, updated_at, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT (slug) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  )
    .bind(slug, content, now, me.username)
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
