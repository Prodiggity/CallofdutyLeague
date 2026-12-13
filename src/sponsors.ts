import { notifyStaff } from "./perms";
import { applyAlert } from "./applydiscord";
import { Hono } from "hono";
import { sniff } from "./images";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";
import { siteAlert, sponsorListRefresh } from "./sitediscord";

// Site sponsors. Everyone sees them on the Sponsors page and in the scrolling sponsor bar under the
// top menu; site admins add, edit, reorder and remove them (on the Sponsors page).
// Logos are uploaded through images.ts (PUT /api/sponsors/:id/logo).

export const MAX_SPONSOR_NAME = 60;
export const MAX_SPONSOR_BLURB = 200;
export const MAX_SPONSOR_URL = 500;
export const MAX_SPONSORS = 100;

/** A sponsor's website, cleaned up, or an error message. Only http(s) links are allowed. */
export function cleanSponsorUrl(raw: unknown): { url: string } | { error: string } {
  let text = String(raw ?? "").trim();
  if (!text) return { error: "Enter the sponsor's website." };
  // "example.com" is fine: assume https.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { error: "That website link doesn't look right." };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "Website links must start with http:// or https://." };
  if (!u.hostname.includes(".") || u.username || u.password) return { error: "That website link doesn't look right." };
  if (u.href.length > MAX_SPONSOR_URL) return { error: "That website link is too long." };
  return { url: u.href };
}

function cleanText(raw: unknown) {
  return String(raw ?? "").replace(/\s+/g, " ").trim();
}

function checkFields(body: Record<string, unknown>) {
  const name = cleanText(body.name);
  const blurb = cleanText(body.blurb);
  if (!name) return { error: "Enter the sponsor's name." };
  if (name.length > MAX_SPONSOR_NAME) return { error: `Sponsor names can be at most ${MAX_SPONSOR_NAME} characters.` };
  if (blurb.length > MAX_SPONSOR_BLURB) return { error: `The description can be at most ${MAX_SPONSOR_BLURB} characters.` };
  const link = cleanSponsorUrl(body.url);
  if ("error" in link) return link;
  return { name, blurb, url: link.url };
}

// ---- Public ----
export const sponsors = new Hono<AppEnv>();

sponsors.get("/sponsors", async (c) => {
  const rows = await c.env.DB.prepare("SELECT id, name, url, blurb, logo_at FROM sponsors ORDER BY position, id").all();
  // Not cached, so a new sponsor shows up on the next page anyone opens.
  c.header("Cache-Control", "no-store");
  return c.json({ sponsors: rows.results });
});

// ---- "Become a sponsor" applications (anyone can send one; rate limited per IP in index.ts) ----
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_LOGO_BYTES = 300 * 1024;
const MAX_PENDING_APPLICATIONS = 200;

sponsors.post("/sponsor-applications", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const name = cleanText(body.name);
  if (!name) return fail(c, 400, "Enter your name or your company's name.");
  if (name.length > MAX_SPONSOR_NAME) return fail(c, 400, `Names can be at most ${MAX_SPONSOR_NAME} characters.`);
  const link = cleanSponsorUrl(body.url);
  if ("error" in link) return fail(c, 400, link.error);
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(c, 400, "Enter an email address we can reach you at.");
  const discord = cleanText(body.discord).slice(0, 40);
  // Logo: a data URL from the browser (already shrunk there).
  let logoType: string | null = null;
  let logoData: string | null = null;
  const logo = String(body.logo ?? "");
  if (!logo) return fail(c, 400, "Choose your logo.");
  {
    const m = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]+)$/.exec(logo);
    let bytes: Uint8Array | null = null;
    try { bytes = m ? Uint8Array.from(atob(m[1]), (ch) => ch.charCodeAt(0)) : null; } catch { bytes = null; }
    if (!bytes) return fail(c, 400, "That logo couldn't be read. Try another picture.");
    if (bytes.length > MAX_LOGO_BYTES) return fail(c, 400, "That logo is too large. Try a smaller one.");
    logoType = sniff(bytes);
    if (!logoType) return fail(c, 400, "Logos must be PNG, JPEG or WebP.");
    logoData = m![1];
  }
  const pending = await db.prepare("SELECT COUNT(*) AS n FROM sponsor_applications").first<{ n: number }>();
  if ((pending?.n ?? 0) >= MAX_PENDING_APPLICATIONS) return fail(c, 503, "We can't take new applications right now. Please try again later.");
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        // offer column kept (NOT NULL) so old applications survive; the form no longer asks for it.
        `INSERT INTO sponsor_applications (name, url, offer, contact_email, discord, logo_type, logo_data, user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(name, link.url, "", email, discord, logoType, logoData, c.get("user")?.id ?? null, now),
    // Let every site admin know (dashboard notification).
    notifyStaff(db, "sponsors", `New sponsor application from ${name}.`, "/sponsors?tab=manage", now),
    // Discord post in the Sponsor applications channel, if set up on the Apply page's Edit tab. No email in it.
    applyAlert(db, "sponsor", { who: name, username: null, detail: "", about: "", links: "", discord, website: link.url }),
  ]);
  return c.json({ ok: true });
});

// ---- Site admins (mounted under /api/admin, which already checks for admins) ----
export const adminSponsors = new Hono<AppEnv>();

adminSponsors.post("/sponsors", async (c) => {
  const me = c.get("user")!;
  const db = c.env.DB;
  const f = checkFields(await readJson(c));
  if ("error" in f) return fail(c, 400, f.error!);
  const count = await db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS last FROM sponsors").first<{ n: number; last: number }>();
  if ((count?.n ?? 0) >= MAX_SPONSORS) return fail(c, 400, `You can list up to ${MAX_SPONSORS} sponsors.`);
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO sponsors (name, url, blurb, position, created_at, created_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(f.name, f.url, f.blurb, (count?.last ?? 0) + 1, now, me.username, now)
    .first<{ id: number }>();
  // Announced in the site's Discord server (#sponsors) once its logo is in, and the pinned list updated.
  await db.batch([siteAlert(db, "sponsors", row!.id, "new"), sponsorListRefresh(db)]);
  return c.json({ ok: true, id: row!.id });
});

adminSponsors.put("/sponsors/:id{[0-9]+}", async (c) => {
  const f = checkFields(await readJson(c));
  if ("error" in f) return fail(c, 400, f.error!);
  const res = await c.env.DB.prepare("UPDATE sponsors SET name = ?, url = ?, blurb = ?, updated_at = ? WHERE id = ?")
    .bind(f.name, f.url, f.blurb, Date.now(), Number(c.req.param("id")))
    .run();
  if (!res.meta.changes) return fail(c, 404, "Sponsor not found.");
  await sponsorListRefresh(c.env.DB).run();
  return c.json({ ok: true });
});

adminSponsors.delete("/sponsors/:id{[0-9]+}", async (c) => {
  const db = c.env.DB;
  const id = Number(c.req.param("id"));
  const [res] = await db.batch([
    db.prepare("DELETE FROM sponsors WHERE id = ?").bind(id),
    db.prepare("DELETE FROM images WHERE kind = 'sponsor' AND ref_id = ?").bind(id),
  ]);
  if (!res.meta.changes) return fail(c, 404, "Sponsor not found.");
  await sponsorListRefresh(db).run();
  return c.json({ ok: true });
});

/** New order: { ids: [3, 1, 2] }, every sponsor exactly once. */
adminSponsors.put("/sponsors/order", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
  const current = (await db.prepare("SELECT id FROM sponsors").all<{ id: number }>()).results.map((r) => r.id);
  const same = ids.length === current.length && new Set(ids).size === ids.length && ids.every((id) => current.includes(id));
  if (!same) return fail(c, 409, "The sponsor list changed. Reload the page and try again.");
  if (ids.length) await db.batch([...ids.map((id, i) => db.prepare("UPDATE sponsors SET position = ? WHERE id = ?").bind(i + 1, id)), sponsorListRefresh(db)]);
  return c.json({ ok: true });
});

// ---- Applications ----
adminSponsors.get("/sponsor-applications", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT a.id, a.name, a.url, a.contact_email, a.discord, a.logo_type IS NOT NULL AS has_logo, a.created_at, u.username
       FROM sponsor_applications a LEFT JOIN users u ON u.id = a.user_id
      ORDER BY a.created_at`,
  ).all();
  c.header("Cache-Control", "no-store");
  return c.json({ applications: rows.results });
});

adminSponsors.get("/sponsor-applications/:id{[0-9]+}/logo", async (c) => {
  const row = await c.env.DB.prepare("SELECT logo_type, logo_data FROM sponsor_applications WHERE id = ?")
    .bind(Number(c.req.param("id")))
    .first<{ logo_type: string | null; logo_data: string | null }>();
  if (!row?.logo_type || !row.logo_data) return c.body(null, 404);
  return c.body(Uint8Array.from(atob(row.logo_data), (ch) => ch.charCodeAt(0)), 200, {
    "Content-Type": row.logo_type,
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
  });
});

/** Approve: adds the sponsor (with the logo) at the end of the list and removes the application. */
adminSponsors.post("/sponsor-applications/:id{[0-9]+}/approve", async (c) => {
  const me = c.get("user")!;
  const db = c.env.DB;
  const id = Number(c.req.param("id"));
  const app = await db
    .prepare("SELECT name, url, logo_type, logo_data FROM sponsor_applications WHERE id = ?")
    .bind(id)
    .first<{ name: string; url: string; logo_type: string | null; logo_data: string | null }>();
  if (!app) return fail(c, 404, "That application is gone. Reload the page.");
  const count = await db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS last FROM sponsors").first<{ n: number; last: number }>();
  if ((count?.n ?? 0) >= MAX_SPONSORS) return fail(c, 400, `You can list up to ${MAX_SPONSORS} sponsors.`);
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO sponsors (name, url, blurb, position, logo_at, created_at, created_by, updated_at)
       VALUES (?, ?, '', ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(app.name, app.url, (count?.last ?? 0) + 1, app.logo_type ? now : null, now, me.username, now)
    .first<{ id: number }>();
  const steps = [db.prepare("DELETE FROM sponsor_applications WHERE id = ?").bind(id)];
  if (app.logo_type && app.logo_data)
    steps.unshift(
      db
        .prepare("INSERT OR REPLACE INTO images (kind, ref_id, content_type, data, updated_at) VALUES ('sponsor', ?, ?, ?, ?)")
        .bind(row!.id, app.logo_type, app.logo_data, now),
    );
  await db.batch([...steps, siteAlert(db, "sponsors", row!.id, "new"), sponsorListRefresh(db)]);
  return c.json({ ok: true, id: row!.id });
});

/** Decline: deletes the application. */
adminSponsors.delete("/sponsor-applications/:id{[0-9]+}", async (c) => {
  const res = await c.env.DB.prepare("DELETE FROM sponsor_applications WHERE id = ?").bind(Number(c.req.param("id"))).run();
  if (!res.meta.changes) return fail(c, 404, "That application is gone. Reload the page.");
  return c.json({ ok: true });
});
