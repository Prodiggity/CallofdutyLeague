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

// Clearing deletes a notification for good. Notifications are only alerts: anything you need to act on
// (team invites, friend requests, matches to report) has its own list and stays until it's answered.
notifications.delete("/notifications/:id", async (c) => {
  const user = c.get("user")!;
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: "Notification not found." }, 404);
  await c.env.DB.prepare("DELETE FROM notifications WHERE id = ? AND user_id = ?").bind(id, user.id).run();
  return c.json({ ok: true });
});

notifications.post("/notifications/clear", async (c) => {
  const user = c.get("user")!;
  await c.env.DB.prepare("DELETE FROM notifications WHERE user_id = ?").bind(user.id).run();
  return c.json({ ok: true });
});

export async function unreadCount(db: D1Database, userId: number) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL").bind(userId).first<{ n: number }>();
  return r?.n ?? 0;
}
