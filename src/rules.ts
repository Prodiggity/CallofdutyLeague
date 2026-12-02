import { Hono } from "hono";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// The CDL rules shown in the "CDL Rules" pop-up on the Leagues, Tournaments and event pages.
// Everyone can read them; admins can change them from the Admin page.

export const rules = new Hono<AppEnv>();
export const MAX_RULES = 20_000;
const OFFICIAL = /^https:\/\/(www\.)?(callofdutyleague|callofduty)\.com\//;

rules.get("/rules", async (c) => {
  const row = await c.env.DB.prepare("SELECT content, source_url, updated_at, updated_by FROM site_rules WHERE id = 1").first();
  return c.json({ rules: row });
});

export const adminRules = new Hono<AppEnv>();
adminRules.put("/rules", async (c) => {
  const me = c.get("user")!;
  const body = await readJson(c);
  const content = String(body.content ?? "").replace(/\r\n/g, "\n").trim();
  if (!content) return fail(c, 400, "The rules can't be empty.");
  if (content.length > MAX_RULES) return fail(c, 400, `The rules can be at most ${MAX_RULES.toLocaleString()} characters.`);
  const sourceUrl = String(body.source_url ?? "").trim();
  if (!OFFICIAL.test(sourceUrl)) return fail(c, 400, "The source link must be an official callofdutyleague.com or callofduty.com page.");
  await c.env.DB.prepare("UPDATE site_rules SET content = ?, source_url = ?, updated_at = ?, updated_by = ? WHERE id = 1")
    .bind(content, sourceUrl, Date.now(), me.username)
    .run();
  return c.json({ ok: true });
});

/** Tournament game modes: one CDL mode for every map, or all 3 in the CDL mode order (not for best of 1). */
export const GAME_MODES = { hardpoint: "Hardpoint", snd: "Search and Destroy", hijack: "Hijack", all: "All 3 (CDL mode order)" } as const;

