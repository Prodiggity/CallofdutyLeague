import { Hono } from "hono";
import type { Context } from "hono";
import { PERMANENT_BAN, isBanned } from "./auth";
import type { AppEnv, User } from "./types";
import { fail, readJson } from "./util";

// Admin-only tools. Admins can see every player, approve hosts, ban and delete players, and ban emails.
// The owner (the site's first admin) can't be banned, deleted or demoted by anyone.
export const admin = new Hono<AppEnv>();

/** Who may make players admins or remove admins: "owner" (only the owner) or "admins" (any admin). */
const ADMINS_MANAGED_BY: "owner" | "admins" = "owner";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY = 24 * 60 * 60 * 1000;

interface Target {
  id: number;
  username: string;
  email: string;
  is_admin: number;
  is_owner: number;
}

admin.use("*", async (c, next) => {
  if (!c.get("user")?.is_admin) return fail(c, 403, "Admins only.");
  await next();
});

function canManageAdmins(user: User) {
  return user.is_owner || ADMINS_MANAGED_BY === "admins";
}

/** Loads the player in the URL and stops admins acting on the owner or themselves. */
async function target(c: Context<AppEnv>, action: string): Promise<Target | Response> {
  const id = Number(c.req.param("id"));
  const t = Number.isInteger(id)
    ? await c.env.DB.prepare("SELECT id, username, email, is_admin, is_owner FROM users WHERE id = ?").bind(id).first<Target>()
    : null;
  if (!t) return fail(c, 404, "Player not found.");
  if (t.is_owner) return fail(c, 403, `The site owner can't be ${action}.`);
  if (t.id === c.get("user")!.id) return fail(c, 400, `You can't do that to your own account.`);
  return t;
}

admin.get("/users", async (c) => {
  const db = c.env.DB;
  const [rows, emails] = await Promise.all([
    db
      .prepare(
        `SELECT u.id, u.username, u.email, u.created_at, u.can_host, u.is_admin, u.is_owner, u.banned_until, u.ban_reason,
                (SELECT COUNT(*) FROM team_members m WHERE m.user_id = u.id) AS team_count,
                (SELECT COUNT(*) FROM events e WHERE e.organizer_id = u.id) AS event_count
           FROM users u
          ORDER BY u.created_at DESC`,
      )
      .all<{ id: number; can_host: number; is_admin: number; is_owner: number; banned_until: number | null }>(),
    db.prepare("SELECT email, reason, banned_by, created_at FROM banned_emails ORDER BY created_at DESC").all(),
  ]);
  const user = c.get("user")!;
  return c.json({
    users: rows.results.map((u) => ({
      ...u,
      can_host: !!u.can_host,
      is_admin: !!u.is_admin,
      is_owner: !!u.is_owner,
      banned_until: isBanned(u.banned_until) ? u.banned_until : null,
      permanent_ban: isBanned(u.banned_until) && u.banned_until! >= PERMANENT_BAN,
    })),
    banned_emails: emails.results,
    viewer: { id: user.id, is_owner: user.is_owner, can_manage_admins: canManageAdmins(user) },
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

// ---- Make or remove admins ----
admin.post("/users/:id/admin", async (c) => {
  if (!canManageAdmins(c.get("user")!)) return fail(c, 403, "Only the site owner can change who is an admin.");
  const t = await target(c, "changed");
  if (t instanceof Response) return t;
  const makeAdmin = (await readJson(c)).is_admin === true;
  await c.env.DB.prepare("UPDATE users SET is_admin = ? WHERE id = ?").bind(makeAdmin ? 1 : 0, t.id).run();
  return c.json({ ok: true, is_admin: makeAdmin });
});

// ---- Ban a player for a number of days, or permanently ----
admin.post("/users/:id/ban", async (c) => {
  const t = await target(c, "banned");
  if (t instanceof Response) return t;
  if (t.is_admin && !canManageAdmins(c.get("user")!)) return fail(c, 403, "Only the site owner can ban another admin.");
  const body = await readJson(c);
  const reason = String(body.reason ?? "").trim().slice(0, 200);
  let until: number;
  if (body.days === "permanent") until = PERMANENT_BAN;
  else {
    const days = Number(body.days);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) return fail(c, 400, "Choose a ban length between 1 and 3650 days, or permanent.");
    until = Date.now() + Math.round(days * DAY);
  }
  const db = c.env.DB;
  await db.batch([
    db.prepare("UPDATE users SET banned_until = ?, ban_reason = ? WHERE id = ?").bind(until, reason || null, t.id),
    // Log them out everywhere straight away.
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(t.id),
  ]);
  return c.json({ ok: true, banned_until: until });
});

admin.delete("/users/:id/ban", async (c) => {
  const t = await target(c, "changed");
  if (t instanceof Response) return t;
  await c.env.DB.prepare("UPDATE users SET banned_until = NULL, ban_reason = NULL WHERE id = ?").bind(t.id).run();
  return c.json({ ok: true });
});

// ---- Delete a player (optionally also banning their email) ----
admin.delete("/users/:id", async (c) => {
  const me = c.get("user")!;
  const t = await target(c, "deleted");
  if (t instanceof Response) return t;
  if (t.is_admin && !canManageAdmins(me)) return fail(c, 403, "Only the site owner can delete another admin.");
  const banEmail = c.req.query("ban_email") === "1";
  const db = c.env.DB;

  // Teams they own: hand the team to the longest-serving teammate, or remove the team if they're alone.
  const captained = await db
    .prepare(
      `SELECT t.id, t.name,
              (SELECT m.user_id FROM team_members m WHERE m.team_id = t.id AND m.user_id != ? ORDER BY m.joined_at LIMIT 1) AS next_captain,
              EXISTS (SELECT 1 FROM event_teams et JOIN events e ON e.id = et.event_id
                       WHERE et.team_id = t.id AND e.status = 'in_progress') AS in_event
         FROM teams t WHERE t.owner_id = ?`,
    )
    .bind(t.id, t.id)
    .all<{ id: number; name: string; next_captain: number | null; in_event: number }>();
  const stuck = captained.results.filter((tm) => tm.next_captain === null && tm.in_event);
  if (stuck.length)
    return fail(c, 409, `${t.username} is the only player on ${stuck.map((s) => s.name).join(", ")}, which is playing in an event right now. Ban them instead, or wait until the event ends.`);

  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  for (const tm of captained.results) {
    if (tm.next_captain !== null) {
      statements.push(db.prepare("UPDATE teams SET owner_id = ? WHERE id = ?").bind(tm.next_captain, tm.id));
    } else {
      statements.push(
        db.prepare("DELETE FROM team_invites WHERE team_id = ?").bind(tm.id),
        db.prepare("DELETE FROM team_members WHERE team_id = ?").bind(tm.id),
        db.prepare("DELETE FROM event_teams WHERE team_id = ?").bind(tm.id),
        db.prepare("DELETE FROM images WHERE kind = 'team' AND ref_id = ?").bind(tm.id),
        db.prepare("DELETE FROM teams WHERE id = ?").bind(tm.id),
      );
    }
  }
  statements.push(
    // Events they host, and teams they signed up, are handed to the admin doing the deleting.
    db.prepare("UPDATE events SET organizer_id = ? WHERE organizer_id = ?").bind(me.id, t.id),
    db.prepare("UPDATE event_teams SET registered_by = ? WHERE registered_by = ?").bind(me.id, t.id),
    db.prepare("DELETE FROM team_invites WHERE user_id = ? OR invited_by = ?").bind(t.id, t.id),
    db.prepare("UPDATE event_admins SET added_by = ? WHERE added_by = ?").bind(me.id, t.id),
    db.prepare("DELETE FROM event_admins WHERE user_id = ?").bind(t.id),
    db.prepare("DELETE FROM notifications WHERE user_id = ?").bind(t.id),
    // Captain and coach titles they held: the captain title goes back to each team's owner.
    db.prepare("UPDATE teams SET captain_id = owner_id WHERE captain_id = ?").bind(t.id),
    db.prepare("UPDATE teams SET coach_id = NULL WHERE coach_id = ?").bind(t.id),
    db.prepare("DELETE FROM images WHERE kind = 'user' AND ref_id = ?").bind(t.id),
    db.prepare("DELETE FROM team_members WHERE user_id = ?").bind(t.id),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(t.id),
    db.prepare("DELETE FROM users WHERE id = ?").bind(t.id),
  );
  if (banEmail) {
    statements.push(
      db
        .prepare("INSERT OR IGNORE INTO banned_emails (email, reason, banned_by, created_at) VALUES (?, ?, ?, ?)")
        .bind(t.email, `Account ${t.username} deleted`, me.username, now),
    );
  }
  await db.batch(statements);
  return c.json({ ok: true, email_banned: banEmail });
});

// ---- Email bans ----
admin.post("/banned-emails", async (c) => {
  const me = c.get("user")!;
  const body = await readJson(c);
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(c, 400, "Enter a valid email address.");
  const owner = await c.env.DB.prepare("SELECT 1 AS x FROM users WHERE email = ? AND is_owner = 1").bind(email).first();
  if (owner) return fail(c, 403, "The site owner's email can't be banned.");
  const reason = String(body.reason ?? "").trim().slice(0, 200);
  const r = await c.env.DB.prepare("INSERT OR IGNORE INTO banned_emails (email, reason, banned_by, created_at) VALUES (?, ?, ?, ?)")
    .bind(email, reason, me.username, Date.now())
    .run();
  if (!r.meta.changes) return fail(c, 409, "That email is already banned.");
  return c.json({ ok: true }, 201);
});

admin.delete("/banned-emails/:email", async (c) => {
  const email = decodeURIComponent(c.req.param("email")).trim().toLowerCase();
  const r = await c.env.DB.prepare("DELETE FROM banned_emails WHERE email = ?").bind(email).run();
  if (!r.meta.changes) return fail(c, 404, "That email isn't banned.");
  return c.json({ ok: true });
});
