import { eventLinkPage, eventSlugPage } from "./eventlink";
import { publishDue } from "./visibility";
import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { announcements } from "./announcements";
import { auth, loadUser, requireUser } from "./auth";
import { admin } from "./admin";
import { calendar } from "./calendar";
import { casts } from "./casts";
import { checkin, checkinTick } from "./checkin";
import { discord, flushDiscord } from "./discord";
import { achievements } from "./achievements";
import { eights, eightsTick } from "./eights";
import { ranked, rankedTick } from "./ranked";
import { events, tournamentDaysTick } from "./events";
import { friends } from "./friends";
import { images } from "./images";
import { notifications } from "./notifications";
import { profiles } from "./profiles";
import { scrims } from "./scrims";
import { recruiting } from "./recruiting";
import { expireNoShows, schedule } from "./schedule";
import { adminRules, rules } from "./rules";
import { matches } from "./matches";
import { rankings } from "./rankings";
import { series } from "./series";
import { sharePage, shareCards } from "./sharecards";
import { stats } from "./stats";
import { siteMenu } from "./sitemenu";
import { sitePages } from "./sitepages";
import { apply } from "./apply";
import { sponsors } from "./sponsors";
import { banners } from "./banners";
import { messages } from "./messages";
import { teams } from "./teams";
import { preview } from "./preview";
import { transfers } from "./transfers";
import { ticker } from "./ticker";
import { TWITCH_CHECK_MINUTES, syncTwitch, twitch, twitchEnabled } from "./twitch";
import { HOUR, MINUTE, rateLimit } from "./ratelimit";
import type { AppEnv, Env } from "./types";

const app = new Hono<AppEnv>();
const api = new Hono<AppEnv>();

// Block form posts from other websites (cross-site request forgery).
api.use("*", csrf());
api.use("*", secureHeaders());
api.use("*", loadUser);
// Older accounts must give their date of birth before they can change anything (they can still
// look around, log out, and use the account routes).
api.use("*", async (c, next) => {
  const user = c.get("user");
  if (user?.needs_birth_date && !["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !c.req.path.startsWith("/api/auth/"))
    return c.json({ error: "Please add your date of birth first.", code: "birth_date_required" }, 403);
  await next();
});
// After any change, send its Discord alerts straight away (the cron catches anything left over).
api.use("*", async (c, next) => {
  await next();
  if (c.req.method === "GET") return;
  try {
    c.executionCtx.waitUntil(flushDiscord(c.env, new URL(c.req.url).origin).catch((e) => console.error("discord", e?.stack ?? e)));
  } catch {
    // No execution context (tests): the cron sends them.
  }
});

// Changes must come from this site's own pages. Browsers say where a request came from
// (Sec-Fetch-Site, or Origin in older ones); anything from another website is refused.
api.use("*", async (c, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
    const site = c.req.header("Sec-Fetch-Site");
    const origin = c.req.header("Origin");
    const cross = site ? site !== "same-origin" && site !== "none" : !!origin && origin !== new URL(c.req.url).origin;
    if (cross) return c.json({ error: "Request blocked." }, 403);
  }
  await next();
});

// Rate limits (per player, or per IP address when logged out). Login, sign-up, password reset and
// email links have their own tighter limits in auth.ts.
const writes = rateLimit("writes", 120, MINUTE);
api.use("*", async (c, next) => (["GET", "HEAD", "OPTIONS"].includes(c.req.method) ? next() : writes(c, next)));
api.on("POST", ["/chats/:id/messages", "/chats/dm"], rateLimit("messages", 20, MINUTE));
api.on("POST", "/messages/:id/report", rateLimit("reports", 20, HOUR));
api.on("POST", "/teams", rateLimit("create-team", 10, HOUR));
api.on("POST", "/teams/:id/invites", rateLimit("invites", 60, HOUR));
api.on("POST", "/friends/requests", rateLimit("friend-requests", 30, HOUR));
api.on("POST", "/scrims", rateLimit("scrims", 20, HOUR));
api.on("POST", "/recruiting", rateLimit("recruiting", 10, HOUR));
api.on("POST", "/recruiting/:id/interest", rateLimit("recruit-interest", 30, HOUR));
api.on("POST", ["/casts", "/casts/:id/claim", "/casts/:id/casters"], rateLimit("casts", 30, HOUR));
api.on("POST", "/8s/matches/:id/chat", rateLimit("messages", 20, MINUTE));
api.on("POST", "/events", rateLimit("create-event", 20, HOUR));
api.on("POST", "/events/:id/announcements", rateLimit("announcements", 30, HOUR));
api.on("POST", ["/series", "/series/:id/seasons"], rateLimit("create-series", 20, HOUR));
api.on("PUT", ["/me/avatar", "/teams/:id/logo", "/events/:id/logo", "/series/:id/logo", "/sponsors/:id/logo", "/banners/:id/image", "/matches/:id/stats/shots/:n"], rateLimit("uploads", 30, HOUR));
// Reading a scoreboard screenshot uses Cloudflare's AI (free up to a daily allowance), so keep it in check.
api.on("POST", "/matches/:id/stats/read/:n", rateLimit("scoreboard-reads", 30, HOUR));
api.on("POST", "/sponsor-applications", rateLimit("sponsor-applications", 10, HOUR, "ip"));
api.on("POST", "/contact", rateLimit("contact", 5, HOUR, "ip"));
api.on("POST", "/applications", rateLimit("applications", 10, HOUR));
// Saving a card picture and posting it to Discord.
api.on("POST", "/cards", rateLimit("share-cards", 30, HOUR));
api.on("POST", "/cards/:token/discord", rateLimit("share-cards-discord", 20, HOUR));
api.on(["PUT", "POST"], ["/me/game-ids", "/auth/ign", "/auth/username"], rateLimit("ids", 20, HOUR));

api.route("/auth", auth);
// Leagues and tournaments can be browsed without logging in; changes need a login.
api.route("/", events);
// Player stats from match scoreboards (league and tournament matches), profiles and the leaderboard.
// Before matches: its "/matches/:id/*" login check would otherwise hide the public stats pages.
api.route("/", stats);
api.route("/", preview);
api.route("/", matches);
api.route("/", schedule);
api.route("/", images);
api.route("/", profiles);
// Shareable match, trophy and season recap cards (src/sharecards.ts). Before the routers that need a login for everything.
api.route("/", shareCards);
api.route("/", achievements);
api.route("/", scrims);
// Team recruiting posts (Free Agents page, Teams recruiting tab).
api.route("/", recruiting);
api.route("/", rules);
// The site's own league tab in the top menu (public).
api.route("/", siteMenu);
// Sponsors page and the scrolling sponsor bar (public).
api.route("/", sponsors);
// Home page side banners (public list).
api.route("/", banners);
// Footer pages: About, Contact Us and Apply (public; applying needs a login, checked there).
api.route("/", sitePages);
api.route("/", apply);
api.route("/", checkin);
// 8s pickup queues (public pages; joining and playing need a login, checked there).
api.route("/", eights);
// Ranked queue: solo or parties of 2-4, SR and ranks (public pages; joining and playing need a login, checked there).
api.route("/", ranked);
api.route("/", announcements);
// Host series (a host's recurring league or tournament and its seasons).
api.route("/", series);
// Home page featured Twitch stream (public).
api.route("/", twitch);
// Streamer and caster hub (/watch) and casts of matches and events (public lists; changes need a login, checked there).
api.route("/", casts);
// My Schedule (needs a login, checked there) and its calendar feed (public, the address holds a private key).
api.route("/", calendar);
// Transfers feed: team joins and leaves (public).
api.route("/", transfers);
// This week's matches bar under the top menu (src/ticker.ts).
api.route("/", ticker);
// Home page summary, rankings, seasons and site-wide search are public too.
api.route("/", rankings);

api.use("*", requireUser);
api.route("/", teams);
api.route("/", notifications);
api.route("/", messages);
api.route("/", friends);
api.route("/", discord);
api.route("/admin", admin);

api.all("*", (c) => c.json({ error: "Not found." }, 404));
api.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.json({ error: err.status === 403 ? "Request blocked." : err.message }, err.status);
  }
  console.error(err);
  return c.json({ error: "Something went wrong. Please try again." }, 500);
});

app.route("/api", api);

// Leagues and tournaments each have their own page, both drawn by events.html.
app.get("/leagues", (c) => c.env.ASSETS.fetch(new URL("/events", c.req.url)));
app.get("/tournaments", (c) => c.env.ASSETS.fetch(new URL("/events", c.req.url)));
// The old combined page now goes to Leagues (keeping ?kind=tournament links working).
app.get("/events", (c) => c.redirect(c.req.query("kind") === "tournament" ? "/tournaments" : "/leagues", 301));

// Share links for cards: a small page with the card as its link preview picture.
app.get("/c/:token", sharePage);

// Short share links for leagues and tournaments (/e/<id>): the event page with link preview tags.
app.get("/e/:id", eventLinkPage);

// Custom league/tournament links (crownedarena.com/CarolinaReignLeague). Static pages are matched
// first by Cloudflare, so this only sees paths that aren't a page; unknown names fall through to 404.
app.get("/:slug{[A-Za-z0-9][A-Za-z0-9-]{1,38}[A-Za-z0-9]}", eventSlugPage);

// Everything else is a static page from /public.
// Paths that match no file get the site's 404 page (wrangler.toml has not_found_handling = "none").
app.all("*", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  if (res.status !== 404 || (c.req.method !== "GET" && c.req.method !== "HEAD")) return res;
  const page = await c.env.ASSETS.fetch(new URL("/404", c.req.url));
  return new Response(c.req.method === "HEAD" ? null : page.body, { status: 404, headers: page.headers });
});

export default {
  fetch: app.fetch,
  // Every minute: no-show reports nobody disputed in time become forfeits (see src/schedule.ts),
  // check-in alerts go out (src/checkin.ts) and waiting Discord alerts are sent (src/discord.ts).
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    // Every 5 minutes: ask Twitch who is live and make this week's featured stream pick (src/twitch.ts).
    if (twitchEnabled(env) && new Date(controller.scheduledTime).getUTCMinutes() % TWITCH_CHECK_MINUTES === 0)
      ctx.waitUntil(syncTwitch(env).catch((e) => console.error("twitch", e?.stack ?? e)));
    ctx.waitUntil(
      (async () => {
        await expireNoShows(env).catch((e) => console.error("cron", e?.stack ?? e));
        // Tournaments over several days: matches whose day has started become ready (src/tournamentdays.ts).
        await tournamentDaysTick(env).catch((e) => console.error("tournament days", e?.stack ?? e));
        // Private leagues/tournaments whose go-public time has come become public (src/visibility.ts).
        await publishDue(env.DB).catch((e) => console.error("visibility", e?.stack ?? e));
        // Tournament check-in alerts (open, 5 minutes left, closed), then send waiting Discord alerts.
        await checkinTick(env).catch((e) => console.error("checkin", e?.stack ?? e));
        // 8s: failed ready checks, unanswered score reports, stale matches and queue pops.
        await eightsTick(env).catch((e) => console.error("8s", e?.stack ?? e));
        // Ranked: the same, plus map votes that ran out of time.
        await rankedTick(env).catch((e) => console.error("ranked", e?.stack ?? e));
        await flushDiscord(env).catch((e) => console.error("discord", e?.stack ?? e));
      })(),
    );
    // Tidy up used-up rate limit counters and expired email / reset links.
    const now = Date.now();
    ctx.waitUntil(
      env.DB.batch([
        env.DB.prepare("DELETE FROM rate_limits WHERE reset_at < ?").bind(now),
        env.DB.prepare("DELETE FROM account_tokens WHERE expires_at < ?").bind(now),
      ]).catch((e) => console.error("cron cleanup", e?.stack ?? e)),
    );
  },
} satisfies ExportedHandler<Env>;
