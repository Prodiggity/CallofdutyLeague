import { Hono } from "hono";
import { cleanSponsorUrl } from "./sponsors";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// Home page side banners: columns of pictures on the left and right of the home page content (below it on phones),
// each linking to a web address in a new tab. Site admins and Staff roles with the "banners"
// permission add, edit, reorder and remove them on the Admin page (Site settings tab).
// Pictures are uploaded through images.ts (PUT /api/banners/:id/image).

export const MAX_BANNER_TITLE = 80;
export const MAX_BANNERS = 20; // per side
export const SIDES = ["left", "right"] as const;
type Side = (typeof SIDES)[number];
const sideOf = (v: unknown): Side | null => (SIDES as readonly unknown[]).includes(v) ? (v as Side) : null;

function checkFields(body: Record<string, unknown>) {
  const title = String(body.title ?? "").replace(/\s+/g, " ").trim();
  if (!title) return { error: "Enter a short name for the banner (people using screen readers hear it)." };
  if (title.length > MAX_BANNER_TITLE) return { error: `Banner names can be at most ${MAX_BANNER_TITLE} characters.` };
  const link = cleanSponsorUrl(body.url);
  if ("error" in link) return { error: link.error === "Enter the sponsor's website." ? "Enter the link the banner should open." : link.error };
  const side = body.side === undefined || body.side === "" ? "left" : sideOf(body.side);
  if (!side) return { error: "Pick Left or Right for the banner." };
  return { title, url: link.url, side };
}

// ---- Public: only banners that have a picture ----
export const banners = new Hono<AppEnv>();

banners.get("/home-banners", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT id, side, title, url, image_at FROM home_banners WHERE image_at IS NOT NULL ORDER BY position, id",
  ).all();
  c.header("Cache-Control", "no-store");
  return c.json({ banners: rows.results });
});

// ---- Admin (mounted under /api/admin, which checks the "banners" permission) ----
export const adminBanners = new Hono<AppEnv>();

adminBanners.get("/home-banners", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT id, side, title, url, image_at, created_by, updated_at FROM home_banners ORDER BY position, id",
  ).all();
  c.header("Cache-Control", "no-store");
  return c.json({ banners: rows.results, max: MAX_BANNERS });
});

adminBanners.post("/home-banners", async (c) => {
  const me = c.get("user")!;
  const db = c.env.DB;
  const f = checkFields(await readJson(c));
  if ("error" in f) return fail(c, 400, f.error!);
  const count = await sideCount(db, f.side);
  if (count.n >= MAX_BANNERS) return fail(c, 400, `You can have up to ${MAX_BANNERS} banners on each side.`);
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO home_banners (side, title, url, position, created_at, created_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(f.side, f.title, f.url, count.last + 1, now, me.username, now)
    .first<{ id: number }>();
  return c.json({ ok: true, id: row!.id });
});

async function sideCount(db: D1Database, side: Side) {
  const r = await db
    .prepare("SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS last FROM home_banners WHERE side = ?")
    .bind(side)
    .first<{ n: number; last: number }>();
  return { n: r?.n ?? 0, last: r?.last ?? 0 };
}

/** Changes the name and link; a new side (left/right) moves the banner to the bottom of that column. */
adminBanners.put("/home-banners/:id{[0-9]+}", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const id = Number(c.req.param("id"));
  const old = await db.prepare("SELECT side FROM home_banners WHERE id = ?").bind(id).first<{ side: Side }>();
  if (!old) return fail(c, 404, "Banner not found.");
  const f = checkFields({ ...body, side: body.side ?? old.side });
  if ("error" in f) return fail(c, 400, f.error!);
  let position: number | null = null;
  if (f.side !== old.side) {
    const count = await sideCount(db, f.side);
    if (count.n >= MAX_BANNERS) return fail(c, 400, `The ${f.side} side already has ${MAX_BANNERS} banners.`);
    position = count.last + 1;
  }
  await db
    .prepare("UPDATE home_banners SET title = ?, url = ?, side = ?, position = COALESCE(?, position), updated_at = ? WHERE id = ?")
    .bind(f.title, f.url, f.side, position, Date.now(), id)
    .run();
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

/** New order for one side: { side: "left", ids: [3, 1, 2] }, every banner on that side exactly once. */
adminBanners.put("/home-banners/order", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const side = sideOf(body.side ?? "left");
  if (!side) return fail(c, 400, "Pick Left or Right.");
  const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
  const current = (await db.prepare("SELECT id FROM home_banners WHERE side = ?").bind(side).all<{ id: number }>()).results.map((r) => r.id);
  const same = ids.length === current.length && new Set(ids).size === ids.length && ids.every((id) => current.includes(id));
  if (!same) return fail(c, 409, "The banner list changed. Reload the page and try again.");
  if (ids.length) await db.batch(ids.map((id, i) => db.prepare("UPDATE home_banners SET position = ? WHERE id = ?").bind(i + 1, id)));
  return c.json({ ok: true });
});
