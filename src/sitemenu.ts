import { Hono } from "hono";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// The site's own league as an extra tab in the top menu (e.g. "Prodiggity League").
// Admins choose it on the Admin page: a league series (the tab opens the series page, which always
// shows the current season) or a single league that isn't in a series. Everyone sees the tab.

export const MAX_MENU_LABEL = 24;

export const siteMenu = new Hono<AppEnv>();

/** The extra menu tab, or null when none is set (or the chosen league was deleted). */
siteMenu.get("/site-menu", async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT m.label, m.series_id, m.event_id, s.name AS series_name, e.name AS event_name
       FROM site_menu m
       LEFT JOIN series s ON s.id = m.series_id
       LEFT JOIN events e ON e.id = m.event_id
      WHERE m.id = 1`,
  ).first<{ label: string; series_id: number | null; event_id: number | null; series_name: string | null; event_name: string | null }>();
  let tab: { label: string; href: string } | null = null;
  if (row?.series_id && row.series_name) tab = { label: row.label || row.series_name, href: `/series?id=${row.series_id}` };
  else if (row?.event_id && row.event_name) tab = { label: row.label || row.event_name, href: `/event?id=${row.event_id}` };
  c.header("Cache-Control", "no-store");
  return c.json({ tab });
});

export const adminSiteMenu = new Hono<AppEnv>();

/** What's set now, plus every league series and stand-alone league to choose from (the owner's first). */
adminSiteMenu.get("/site-menu", async (c) => {
  const db = c.env.DB;
  const current = await db.prepare("SELECT series_id, event_id, label, updated_at, updated_by FROM site_menu WHERE id = 1").first();
  const series = await db
    .prepare(
      `SELECT s.id, s.name, u.username AS host, u.is_owner
         FROM series s JOIN users u ON u.id = s.host_id
        WHERE s.kind = 'league'
        ORDER BY u.is_owner DESC, s.name COLLATE NOCASE`,
    )
    .all();
  const leagues = await db
    .prepare(
      `SELECT e.id, e.name, e.status, u.username AS host, u.is_owner
         FROM events e JOIN users u ON u.id = e.organizer_id
        WHERE e.kind = 'league' AND e.series_id IS NULL
        ORDER BY u.is_owner DESC, e.created_at DESC
        LIMIT 200`,
    )
    .all();
  return c.json({ current: current ?? null, series: series.results, leagues: leagues.results, max_label: MAX_MENU_LABEL });
});

/** Set the tab: { target: "series:3" | "event:5" | "", label }. An empty target removes the tab. */
adminSiteMenu.put("/site-menu", async (c) => {
  const me = c.get("user")!;
  const db = c.env.DB;
  const body = await readJson(c);
  const target = String(body.target ?? "").trim();
  const label = String(body.label ?? "").replace(/\s+/g, " ").trim();
  if (label.length > MAX_MENU_LABEL) return fail(c, 400, `The menu name can be at most ${MAX_MENU_LABEL} characters.`);
  let seriesId: number | null = null;
  let eventId: number | null = null;
  const m = /^(series|event):(\d+)$/.exec(target);
  if (target && !m) return fail(c, 400, "Choose a league or series.");
  if (m && m[1] === "series") {
    const s = await db.prepare("SELECT id FROM series WHERE id = ? AND kind = 'league'").bind(Number(m[2])).first();
    if (!s) return fail(c, 404, "That league series doesn't exist.");
    seriesId = Number(m[2]);
  } else if (m) {
    const e = await db.prepare("SELECT id FROM events WHERE id = ? AND kind = 'league'").bind(Number(m[2])).first();
    if (!e) return fail(c, 404, "That league doesn't exist.");
    eventId = Number(m[2]);
  }
  await db
    .prepare(
      `INSERT INTO site_menu (id, series_id, event_id, label, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET series_id = excluded.series_id, event_id = excluded.event_id, label = excluded.label,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    )
    .bind(seriesId, eventId, target ? label : "", Date.now(), me.username)
    .run();
  return c.json({ ok: true });
});
