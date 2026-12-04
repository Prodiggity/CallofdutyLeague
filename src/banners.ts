import { Hono } from "hono";
import { cleanSponsorUrl } from "./sponsors";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// Home page side banners: a column of pictures beside the home page content (below it on phones),
// each linking to a web address in a new tab. Site admins and Staff roles with the "banners"
// permission add, edit, reorder and remove them on the Admin page (Site settings tab).
// Pictures are uploaded through images.ts (PUT /api/banners/:id/image).

export const MAX_BANNER_TITLE = 80;
export const MAX_BANNERS = 20;

function checkFields(body: Record<string, unknown>) {
  const title = String(body.title ?? "").replace(/\s+/g, " ").trim();
  if (!title) return { error: "Enter a short name for the banner (people using screen readers hear it)." };
  if (title.length > MAX_BANNER_TITLE) return { error: `Banner names can be at most ${MAX_BANNER_TITLE} characters.` };
  const link = cleanSponsorUrl(body.url);
  if ("error" in link) return { error: link.error === "Enter the sponsor's website." ? "Enter the link the banner should open." : link.error };
  return { title, url: link.url };
}

// ---- Public: only banners that have a picture ----
export const banners = new Hono<AppEnv>();

banners.get("/home-banners", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT id, title, url, image_at FROM home_banners WHERE image_at IS NOT NULL ORDER BY position, id",
  ).all();
  c.header("Cache-Control", "no-store");
  return c.json({ banners: rows.results });
});

// ---- Admin (mounted under /api/admin, which checks the "banners" permission) ----
export const adminBanners = new Hono<AppEnv>();

adminBanners.get("/home-banners", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT id, title, url, image_at, created_by, updated_at FROM home_banners ORDER BY position, id",
  ).all();
  c.header("Cache-Control", "no-store");
  return c.json({ banners: rows.results, max: MAX_BANNERS });
});

adminBanners.post("/home-banners", async (c) => {
  const me = c.get("user")!;
  const db = c.env.DB;
  const f = checkFields(await readJson(c));
  if ("error" in f) return fail(c, 400, f.error!);
  const count = await db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS last FROM home_banners").first<{ n: number; last: number }>();
  if ((count?.n ?? 0) >= MAX_BANNERS) return fail(c, 400, `You can have up to ${MAX_BANNERS} banners.`);
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO home_banners (title, url, position, created_at, created_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(f.title, f.url, (count?.last ?? 0) + 1, now, me.username, now)
    .first<{ id: number }>();
  return c.json({ ok: true, id: row!.id });
});

adminBanners.put("/home-banners/:id{[0-9]+}", async (c) => {
  const f = checkFields(await readJson(c));
  if ("error" in f) return fail(c, 400, f.error!);
  const res = await c.env.DB.prepare("UPDATE home_banners SET title = ?, url = ?, updated_at = ? WHERE id = ?")
    .bind(f.title, f.url, Date.now(), Number(c.req.param("id")))
    .run();
  if (!res.meta.changes) return fail(c, 404, "Banner not found.");
  return c.json({ ok: true });
});

adminBanners.delete("/home-banners/:id{[0-9]+}", async (c) => {
  const db = c.env.DB;
  const id = Number(c.req.param("id"));
  const [res] = await db.batch([
    db.prepare("DELETE FROM home_banners WHERE id = ?").bind(id),
    db.prepare("DELETE FROM images WHERE kind = 'banner' AND ref_id = ?").bind(id),
  ]);
  if (!res.meta.changes) return fail(c, 404, "Banner not found.");
  return c.json({ ok: true });
});

/** New order: { ids: [3, 1, 2] }, every banner exactly once. */
adminBanners.put("/home-banners/order", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
  const current = (await db.prepare("SELECT id FROM home_banners").all<{ id: number }>()).results.map((r) => r.id);
  const same = ids.length === current.length && new Set(ids).size === ids.length && ids.every((id) => current.includes(id));
  if (!same) return fail(c, 409, "The banner list changed. Reload the page and try again.");
  if (ids.length) await db.batch(ids.map((id, i) => db.prepare("UPDATE home_banners SET position = ? WHERE id = ?").bind(i + 1, id)));
  return c.json({ ok: true });
});
