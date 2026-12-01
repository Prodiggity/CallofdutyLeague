import { Hono } from "hono";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// Admin-only tools: see every player and choose who may host leagues and tournaments.
export const admin = new Hono<AppEnv>();

admin.use("*", async (c, next) => {
  if (!c.get("user")?.is_admin) return fail(c, 403, "Admins only.");
  await next();
});

admin.get("/users", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT u.id, u.username, u.email, u.created_at, u.can_host, u.is_admin,
            (SELECT COUNT(*) FROM team_members m WHERE m.user_id = u.id) AS team_count,
            (SELECT COUNT(*) FROM events e WHERE e.organizer_id = u.id) AS event_count
       FROM users u
      ORDER BY u.created_at DESC`,
  ).all<{ id: number; username: string; email: string; created_at: number; can_host: number; is_admin: number; team_count: number; event_count: number }>();
  return c.json({
    users: rows.results.map((u) => ({ ...u, can_host: !!u.can_host, is_admin: !!u.is_admin })),
  });
});

admin.post("/users/:id/host", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await readJson(c);
  const allow = body.can_host === true;
  const r = await c.env.DB.prepare("UPDATE users SET can_host = ? WHERE id = ?").bind(allow ? 1 : 0, Number.isInteger(id) ? id : 0).run();
  if (!r.meta.changes) return fail(c, 404, "Player not found.");
  return c.json({ ok: true, can_host: allow });
});
