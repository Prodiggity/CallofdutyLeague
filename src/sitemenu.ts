import { Hono } from "hono";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// The site's own league as an extra tab in the top menu (e.g. "Prodiggity League").
// Admins choose it on the Admin page: a league series (the tab opens the series page, which always
// shows the current season) or a single league that isn't in a series. Everyone sees the tab.
// Admins can also pick partnered hosts: they get a gold "Partner Leagues" tab next to it (a dropdown when
// there's more than one), each opening the Leagues page filtered to that host's leagues.

export const MAX_MENU_LABEL = 24;
export const DEFAULT_PARTNERS_LABEL = "Partner Leagues";
const MAX_MENU_PARTNERS = 12;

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
  // Partnered hosts picked for the menu: each opens the Leagues page filtered to that host.
  const picked = await c.env.DB.prepare(
    `SELECT u.username FROM site_menu_partners p JOIN users u ON u.id = p.user_id
      WHERE u.is_partner = 1 ORDER BY p.position, u.username COLLATE NOCASE`,
  ).all<{ username: string }>();
  const partnersLabel = (await c.env.DB.prepare("SELECT partners_label FROM site_menu WHERE id = 1").first<{ partners_label: string }>())?.partners_label;
  const partners = picked.results.length
    ? { label: partnersLabel || DEFAULT_PARTNERS_LABEL,
        hosts: picked.results.map((p) => ({ label: p.username, href: `/leagues?host=${encodeURIComponent(p.username)}` })) }
    : null;
  c.header("Cache-Control", "no-store");
  return c.json({ tab, partners });
});

export const adminSiteMenu = new Hono<AppEnv>();

/** What's set now, plus every league series and stand-alone league to choose from (the owner's first). */
adminSiteMenu.get("/site-menu", async (c) => {
  const db = c.env.DB;
  const current = await db.prepare("SELECT series_id, event_id, label, partners_label, updated_at, updated_by FROM site_menu WHERE id = 1").first();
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
  // Every partnered host, ticked if they're in the menu, with how many leagues and league series they run.
  const partners = await db
    .prepare(
      `SELECT u.id, u.username, p.user_id IS NOT NULL AS picked,
              (SELECT COUNT(*) FROM events e WHERE e.organizer_id = u.id AND e.kind = 'league') AS league_count,
              (SELECT COUNT(*) FROM series s WHERE s.host_id = u.id AND s.kind = 'league') AS series_count
         FROM users u LEFT JOIN site_menu_partners p ON p.user_id = u.id
        WHERE u.is_partner = 1
        ORDER BY p.user_id IS NULL, p.position, u.username COLLATE NOCASE`,
    )
    .all<{ picked: number }>();
  return c.json({
    current: current ?? null, series: series.results, leagues: leagues.results, max_label: MAX_MENU_LABEL,
    partners: partners.results.map((p) => ({ ...p, picked: !!p.picked })), default_partners_label: DEFAULT_PARTNERS_LABEL, max_partners: MAX_MENU_PARTNERS,
  });
});

/** Set the tab: { target: "series:3" | "event:5" | "", label, partners: [user ids], partners_label }.
 *  An empty target removes the site league tab; an empty partners list removes the partner leagues. */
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
  const partnersLabel = String(body.partners_label ?? "").replace(/\s+/g, " ").trim();
  if (partnersLabel.length > MAX_MENU_LABEL) return fail(c, 400, `The partner menu name can be at most ${MAX_MENU_LABEL} characters.`);
  const ids = Array.isArray(body.partners) ? [...new Set(body.partners.map(Number))] : [];
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) return fail(c, 400, "Choose partnered hosts from the list.");
  if (ids.length > MAX_MENU_PARTNERS) return fail(c, 400, `Pick at most ${MAX_MENU_PARTNERS} partnered hosts.`);
  if (ids.length) {
    const found = await db
      .prepare(`SELECT COUNT(*) AS n FROM users WHERE is_partner = 1 AND id IN (${ids.map(() => "?").join(",")})`)
      .bind(...ids)
      .first<{ n: number }>();
    if ((found?.n ?? 0) !== ids.length) return fail(c, 400, "One of those players isn't a partnered host any more. Reload the page and try again.");
  }
  await db.batch([
    db
      .prepare(
        `INSERT INTO site_menu (id, series_id, event_id, label, partners_label, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET series_id = excluded.series_id, event_id = excluded.event_id, label = excluded.label,
           partners_label = excluded.partners_label, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .bind(seriesId, eventId, target ? label : "", ids.length ? partnersLabel : "", Date.now(), me.username),
    db.prepare("DELETE FROM site_menu_partners"),
    ...ids.map((id, i) => db.prepare("INSERT INTO site_menu_partners (user_id, position) VALUES (?, ?)").bind(id, i)),
  ]);
  return c.json({ ok: true });
});
