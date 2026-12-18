import type { Context } from "hono";
import type { AppEnv } from "./types";
import { BRAND, siteOrigin } from "./discord";

/**
 * Share links for leagues and tournaments.
 *
 * Every event has a short link, /e/<id>. The host (or an event admin) can also pick a custom link name,
 * e.g. "CarolinaReignLeague", so the event opens at crownedarena.com/CarolinaReignLeague.
 * Hosts copy the link from the event page (Host tools, or the Share button in the header) and send it
 * to teams. It opens the normal event page (the id is put in a <meta name="event-id"> tag for
 * event.html), with link preview tags filled in so Discord, iMessage, X etc. show the event's name,
 * format and logo. Private events work too: private only hides an event from the lists.
 */

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const STATUS: Record<string, string> = { registration: "Open for sign-ups", in_progress: "In progress", completed: "Finished" };

type Row = {
  id: number; kind: string; name: string; status: string; team_size: number; best_of: number; max_teams: number;
  starts_at: number | null; logo_at: number | null; series_id: number | null; series_logo_at: number | null;
  organizer: string; team_count: number; slug: string | null;
};

// ---- Custom link names ----

const SLUG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{1,38}[A-Za-z0-9])$/;

/** Names that are (or could become) site pages, so a custom link can never hide one. Compared lower-case. */
const RESERVED = new Set([
  "404", "8s", "8s-match", "about", "admin", "api", "apply", "birthday", "c", "cards", "casts", "contact", "dashboard",
  "discord", "e", "event", "events", "favicon", "forgot", "free-agents", "freeagents", "friends", "help", "home", "img",
  "inbox", "index", "join", "leagues", "login", "logout", "match", "matches", "messages", "my-schedule", "notifications",
  "player", "players", "privacy", "profile", "ranked", "ranked-match", "rankings", "register", "reset", "robots",
  "rules", "scrims", "search", "series", "settings", "signup", "sitemap", "sponsors", "staff", "static", "support",
  "team", "teams", "terms", "tournaments", "transfers", "verify", "watch", "www", "crownedarena", "crowned-arena",
]);

export const SLUG_RULES = "3 to 40 letters, numbers or dashes (no spaces), starting and ending with a letter or number.";

/** Reads a custom link name from a request value: the name, null when empty (no custom link), or { error }. */
export function parseSlug(value: unknown): string | null | { error: string } {
  if (value === undefined || value === null) return null;
  let raw = String(value).trim();
  // Accept a pasted full link too: "https://www.crownedarena.com/CarolinaReignLeague".
  raw = raw.replace(/^(?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\//i, "").replace(/^\/+|\/+$/g, "");
  if (!raw) return null;
  if (!SLUG.test(raw) || raw.includes("--")) return { error: `Custom link: use ${SLUG_RULES}` };
  if (RESERVED.has(raw.toLowerCase())) return { error: `"${raw}" is a page on the site already. Pick another name.` };
  return raw;
}

// ---- The link pages ----

/** /e/<id> */
export async function eventLinkPage(c: Context<AppEnv>) {
  const id = Number(c.req.param("id"));
  if (!Number.isSafeInteger(id) || id <= 0) return c.env.ASSETS.fetch(new URL("/event", c.req.url));
  return (await eventPage(c, "e.id = ?", id)) ?? c.env.ASSETS.fetch(new URL("/event", c.req.url));
}

/** /<custom name>: the event page, or the normal not-found page when no event uses that name. */
export async function eventSlugPage(c: Context<AppEnv>, next: () => Promise<void>) {
  const slug = c.req.param("slug") ?? "";
  if (!SLUG.test(slug) || RESERVED.has(slug.toLowerCase())) return next();
  return (await eventPage(c, "e.slug = ? COLLATE NOCASE", slug)) ?? next();
}

/** The event page with link preview tags, or null when no event matches. */
async function eventPage(c: Context<AppEnv>, where: string, key: string | number): Promise<Response | null> {
  const ev = await c.env.DB.prepare(
    `SELECT e.id, e.slug, e.kind, e.name, e.status, e.team_size, e.best_of, e.max_teams, e.starts_at, e.logo_at, e.series_id,
            sr.logo_at AS series_logo_at, u.username AS organizer,
            (SELECT COUNT(*) FROM event_teams et WHERE et.event_id = e.id) AS team_count
       FROM events e JOIN users u ON u.id = e.organizer_id LEFT JOIN series sr ON sr.id = e.series_id
      WHERE ${where}`,
  ).bind(key).first<Row>();
  if (!ev) return null;
  const page = await c.env.ASSETS.fetch(new URL("/event", c.req.url));
  if (!page.ok) return page;

  const origin = await siteOrigin(c.env, new URL(c.req.url).origin);
  const kind = ev.kind === "league" ? "League" : "Tournament";
  const size = `${ev.team_size}v${ev.team_size}`;
  const teams = ev.team_size === 1 ? "players" : "teams";
  const desc = [
    `${size} ${kind.toLowerCase()}`,
    STATUS[ev.status] ?? "",
    ev.status === "registration" ? `${ev.team_count}/${ev.max_teams} ${teams} signed up` : `${ev.team_count} ${teams}`,
    `Hosted by ${ev.organizer}`,
  ].filter(Boolean).join(" · ");
  const image = ev.logo_at
    ? `${origin}/api/images/event/${ev.id}?v=${ev.logo_at}`
    : ev.series_id && ev.series_logo_at
      ? `${origin}/api/images/series/${ev.series_id}?v=${ev.series_logo_at}`
      : `${origin}/img/favicon-192.png`;
  const url = ev.slug ? `${origin}/${ev.slug}` : `${origin}/e/${ev.id}`;
  const title = `${ev.name} · ${kind}`;
  const tags =
    `<meta name="description" content="${esc(desc)}">` +
    `<meta property="og:site_name" content="${BRAND}"><meta property="og:type" content="website">` +
    `<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">` +
    `<meta property="og:image" content="${esc(image)}"><meta property="og:url" content="${esc(url)}">` +
    `<meta name="theme-color" content="#f2a900"><meta name="twitter:card" content="summary">` +
    `<meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}">` +
    `<link rel="canonical" href="${esc(url)}"><meta name="event-id" content="${ev.id}">`;

  const out = new HTMLRewriter()
    .on("title", { element: (t) => { t.setInnerContent(`${ev.name} · ${BRAND}`); } })
    .on("head", { element: (h) => { h.append(tags, { html: true }); } })
    .transform(page);
  const headers = new Headers(out.headers);
  headers.set("Cache-Control", "no-cache");
  return new Response(out.body, { status: 200, headers });
}
