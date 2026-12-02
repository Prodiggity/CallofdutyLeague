import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "./types";
import { fail } from "./util";

// Rate limits, kept in D1 as fixed-window counters (table rate_limits). Old rows are cleared by the
// every-minute cron in index.ts.

/** The visitor's IP address as Cloudflare sees it. */
export function clientIp(c: Context<AppEnv>) {
  return c.req.header("CF-Connecting-IP") ?? "local";
}

/**
 * Counts one hit on a bucket. Returns null if allowed, or the number of seconds to wait.
 * e.g. hit(db, "login:ip:1.2.3.4", 30, 15 * 60_000)
 */
export async function hit(db: D1Database, bucket: string, limit: number, windowMs: number): Promise<number | null> {
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket, hits, reset_at) VALUES (?1, 1, ?2)
       ON CONFLICT (bucket) DO UPDATE SET
         hits = CASE WHEN reset_at <= ?3 THEN 1 ELSE hits + 1 END,
         reset_at = CASE WHEN reset_at <= ?3 THEN ?2 ELSE reset_at END
       RETURNING hits, reset_at`,
    )
    .bind(bucket, now + windowMs, now)
    .first<{ hits: number; reset_at: number }>();
  if (!row || row.hits <= limit) return null;
  return Math.max(1, Math.ceil((row.reset_at - now) / 1000));
}

export function waitText(seconds: number) {
  if (seconds < 90) return "a minute";
  const minutes = Math.ceil(seconds / 60);
  return minutes < 90 ? `${minutes} minutes` : `${Math.ceil(minutes / 60)} hours`;
}

/**
 * Middleware: at most `limit` requests per `windowMs`, counted per logged-in player (or per IP
 * address when logged out, or when by is "ip").
 */
export function rateLimit(name: string, limit: number, windowMs: number, by: "user" | "ip" = "user"): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get("user");
    const key = by === "user" && user ? `u:${user.id}` : `ip:${clientIp(c)}`;
    const wait = await hit(c.env.DB, `${name}:${key}`, limit, windowMs);
    if (wait !== null) {
      c.header("Retry-After", String(wait));
      return fail(c, 429, `Too many tries. Please wait ${waitText(wait)} and try again.`);
    }
    await next();
  };
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
