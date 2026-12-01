import { Hono } from "hono";
import type { AppEnv } from "./types";

// On-site notifications, shown on the dashboard; the menu shows "Dashboard (x)" for x unread.
export const notifications = new Hono<AppEnv>();

notifications.get("/notifications", async (c) => {
  const user = c.get("user")!;
  const rows = await c.env.DB.prepare(
    "SELECT id, message, link, read_at, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100",
  )
    .bind(user.id)
    .all();
  return c.json({ notifications: rows.results });
});

notifications.post("/notifications/read", async (c) => {
  const user = c.get("user")!;
  await c.env.DB.prepare("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL").bind(Date.now(), user.id).run();
  return c.json({ ok: true });
});

export async function unreadCount(db: D1Database, userId: number) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL").bind(userId).first<{ n: number }>();
  return r?.n ?? 0;
}
