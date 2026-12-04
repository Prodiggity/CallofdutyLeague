import { Hono } from "hono";
import { PERMISSIONS, decodePerms, encodePerms } from "./perms";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// Admin page, Permissions tab (site owner only; /api/admin checks that for /permissions).
// The owner ticks which admin powers each Staff role has. Full admins are unchanged and keep every power.
export const adminPermissions = new Hono<AppEnv>();

adminPermissions.get("/permissions", async (c) => {
  const db = c.env.DB;
  const [roles, members, admins] = await Promise.all([
    db.prepare("SELECT id, name, open, permissions FROM staff_roles ORDER BY position, id").all<{ id: number; name: string; open: number; permissions: string }>(),
    db
      .prepare("SELECT id, username, staff_role_id FROM users WHERE staff_role_id IS NOT NULL ORDER BY username COLLATE NOCASE")
      .all<{ id: number; username: string; staff_role_id: number }>(),
    db.prepare("SELECT id, username, is_owner FROM users WHERE is_admin = 1 OR is_owner = 1 ORDER BY is_owner DESC, username COLLATE NOCASE").all(),
  ]);
  c.header("Cache-Control", "no-store");
  return c.json({
    permissions: PERMISSIONS,
    roles: roles.results.map((r) => ({
      id: r.id,
      name: r.name,
      open: !!r.open,
      perms: decodePerms(r.permissions),
      members: members.results.filter((m) => m.staff_role_id === r.id).map(({ id, username }) => ({ id, username })),
    })),
    admins: admins.results,
  });
});

/** Set a role's permissions: { perms: ["ban", "permaban", "reports"] }. Members are notified of the change. */
adminPermissions.put("/permissions/roles/:id{[0-9]+}", async (c) => {
  const db = c.env.DB;
  const id = Number(c.req.param("id"));
  const role = await db.prepare("SELECT id, name, permissions FROM staff_roles WHERE id = ?").bind(id).first<{ id: number; name: string; permissions: string }>();
  if (!role) return fail(c, 404, "That role is gone. Reload the page.");
  const next = encodePerms((await readJson(c)).perms);
  if (next === role.permissions) return c.json({ ok: true, perms: decodePerms(next) });
  const list = decodePerms(next);
  const labels = PERMISSIONS.filter((p) => list.includes(p.key)).map((p) => p.label.toLowerCase());
  const message = list.length
    ? `Your ${role.name} admin powers were updated. You can now: ${labels.join("; ")}. Open the Admin page from the top menu.`
    : `Your ${role.name} role no longer has any admin powers.`;
  await db.batch([
    db.prepare("UPDATE staff_roles SET permissions = ? WHERE id = ?").bind(next, id),
    db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) SELECT id, ?, ?, ? FROM users WHERE staff_role_id = ? AND is_admin = 0")
      .bind(message, list.length ? "/admin" : "/dashboard", Date.now(), id),
  ]);
  return c.json({ ok: true, perms: list });
});

/** Give a role to a player by username: { username }. Replaces any role they had. */
adminPermissions.post("/permissions/roles/:id{[0-9]+}/members", async (c) => {
  const db = c.env.DB;
  const id = Number(c.req.param("id"));
  const username = String((await readJson(c)).username ?? "").trim();
  const role = await db.prepare("SELECT id, name, permissions FROM staff_roles WHERE id = ?").bind(id).first<{ id: number; name: string; permissions: string }>();
  if (!role) return fail(c, 404, "That role is gone. Reload the page.");
  if (!username) return fail(c, 400, "Enter a username.");
  const u = await db
    .prepare("SELECT id, username, staff_role_id, is_owner FROM users WHERE username = ? COLLATE NOCASE")
    .bind(username)
    .first<{ id: number; username: string; staff_role_id: number | null; is_owner: number }>();
  if (!u) return fail(c, 404, `There's no player called ${username}.`);
  if (u.is_owner) return fail(c, 400, "You're the site owner: you already have every power.");
  if (u.staff_role_id === id) return fail(c, 409, `${u.username} is already ${role.name}.`);
  const powers = decodePerms(role.permissions).length > 0;
  await db.batch([
    db.prepare("UPDATE users SET staff_role_id = ? WHERE id = ?").bind(id, u.id),
    db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
      .bind(
        u.id,
        `You're now ${role.name} on the site staff. Your profile shows a ${role.name} badge.` +
          (powers ? " Your role comes with some admin powers: open the Admin page from the top menu." : ""),
        powers ? "/admin" : "/player",
        Date.now(),
      ),
  ]);
  return c.json({ ok: true, user: { id: u.id, username: u.username } });
});
