import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { auth, loadUser, requireUser } from "./auth";
import { admin } from "./admin";
import { checkin, checkinTick } from "./checkin";
import { discord, flushDiscord } from "./discord";
import { events } from "./events";
import { images } from "./images";
import { notifications } from "./notifications";
import { profiles } from "./profiles";
import { scrims } from "./scrims";
import { expireNoShows, schedule } from "./schedule";
import { adminRules, rules } from "./rules";
import { matches } from "./matches";
import { messages } from "./messages";
import { teams } from "./teams";
import type { AppEnv, Env } from "./types";

const app = new Hono<AppEnv>();
const api = new Hono<AppEnv>();

// Block form posts from other websites (cross-site request forgery).
api.use("*", csrf());
api.use("*", secureHeaders());
api.use("*", loadUser);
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

api.route("/auth", auth);
// Leagues and tournaments can be browsed without logging in; changes need a login.
api.route("/", events);
api.route("/", matches);
api.route("/", schedule);
api.route("/", images);
api.route("/", profiles);
api.route("/", scrims);
api.route("/", rules);
api.route("/", checkin);

api.use("*", requireUser);
api.route("/", teams);
api.route("/", notifications);
api.route("/", messages);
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

// Everything else is a static page from /public.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  // Every minute: no-show reports nobody disputed in time become forfeits (see src/schedule.ts),
  // check-in alerts go out (src/checkin.ts) and waiting Discord alerts are sent (src/discord.ts).
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        await expireNoShows(env).catch((e) => console.error("cron", e?.stack ?? e));
        // Tournament check-in alerts (open, 5 minutes left, closed), then send waiting Discord alerts.
        await checkinTick(env).catch((e) => console.error("checkin", e?.stack ?? e));
        await flushDiscord(env).catch((e) => console.error("discord", e?.stack ?? e));
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
