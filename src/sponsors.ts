import { Hono } from "hono";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// Site sponsors. Everyone sees them on the Sponsors page and in the scrolling sponsor bar at the
// bottom of every page; site admins add, edit, reorder and remove them (on the Sponsors page).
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
  return c.json({ ok: true, id: row!.id });
});

adminSponsors.put("/sponsors/:id{[0-9]+}", async (c) => {
  const f = checkFields(await readJson(c));
  if ("error" in f) return fail(c, 400, f.error!);
  const res = await c.env.DB.prepare("UPDATE sponsors SET name = ?, url = ?, blurb = ?, updated_at = ? WHERE id = ?")
    .bind(f.name, f.url, f.blurb, Date.now(), Number(c.req.param("id")))
    .run();
  if (!res.meta.changes) return fail(c, 404, "Sponsor not found.");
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
  if (ids.length) await db.batch(ids.map((id, i) => db.prepare("UPDATE sponsors SET position = ? WHERE id = ?").bind(i + 1, id)));
  return c.json({ ok: true });
});
