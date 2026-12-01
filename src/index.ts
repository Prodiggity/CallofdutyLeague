import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { auth, loadUser, requireUser } from "./auth";
import { teams } from "./teams";
import type { AppEnv } from "./types";

const app = new Hono<AppEnv>();
const api = new Hono<AppEnv>();

// Block form posts from other websites (cross-site request forgery).
api.use("*", csrf());
api.use("*", secureHeaders());
api.use("*", loadUser);

api.route("/auth", auth);

api.use("*", requireUser);
api.route("/", teams);

api.all("*", (c) => c.json({ error: "Not found." }, 404));
api.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.json({ error: err.status === 403 ? "Request blocked." : err.message }, err.status);
  }
  console.error(err);
  return c.json({ error: "Something went wrong. Please try again." }, 500);
});

app.route("/api", api);

// Everything else is a static page from /public.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
