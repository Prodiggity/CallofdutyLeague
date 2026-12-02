import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { deleteAccount } from "./accounts";
import { DUMMY_HASH, hashPassword, randomToken, sha256Hex, verifyPassword } from "./crypto";
import type { AppEnv } from "./types";
import { readJson, fail } from "./util";

export const SESSION_COOKIE = "session";
const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;

// Slow down password guessing: at most this many failed logins per account per window.
const MAX_FAILED_LOGINS = 10;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;

const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;

/** In-game names: 2 to 40 characters, letters, numbers, spaces and # _ - . (e.g. "Prodiggity#1234567"). */
const IGN_RE = /^[\p{L}\p{N}][\p{L}\p{N} #_.-]{0,38}[\p{L}\p{N}]$/u;
export const IGN_HELP = "In-game name must be 2 to 40 characters: letters, numbers, spaces and # _ - . (for example Prodiggity#1234567).";
export function cleanIgn(raw: unknown) {
  const ign = String(raw ?? "").trim().replace(/\s+/g, " ");
  return IGN_RE.test(ign) ? ign : null;
}

/** Ban end time used for permanent bans (year 9999). */
export const PERMANENT_BAN = 253402300799000;

export function isBanned(bannedUntil: number | null | undefined) {
  return !!bannedUntil && bannedUntil > Date.now();
}

/** "permanently" or "until Wed, 09 Dec 2026 01:16 UTC", for messages. */
export function banLength(bannedUntil: number) {
  return bannedUntil >= PERMANENT_BAN ? "permanently" : `until ${new Date(bannedUntil).toUTCString().slice(0, 22)} UTC`;
}

/** The error shown when a banned player tries to take part in an event. */
export function bannedMessage(user: { banned_until: number | null; ban_reason: string | null }) {
  return `You're banned from leagues and tournaments ${banLength(user.banned_until!)}.${user.ban_reason ? ` Reason: ${user.ban_reason}` : ""}`;
}

/** Looks up the session cookie and puts the logged-in user (or null) on the request. */
export const loadUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("user", null);
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const id = await sha256Hex(token);
    const row = await c.env.DB.prepare(
      `SELECT u.id, u.username, u.email, u.is_admin, u.is_owner, u.can_host_leagues, u.can_host_tournaments, u.banned_until, u.ban_reason, u.ign, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ?`,
    )
      .bind(id)
      .first<{ id: number; username: string; email: string; is_admin: number; is_owner: number; can_host_leagues: number; can_host_tournaments: number; banned_until: number | null; ban_reason: string | null; ign: string | null; expires_at: number }>();
    // Banned players stay logged in; they just can't take part in events (see events.ts).
    if (row && row.expires_at > Date.now()) {
      c.set("user", {
        id: row.id,
        username: row.username,
        email: row.email,
        is_admin: !!row.is_admin,
        is_owner: !!row.is_owner,
        can_host_leagues: !!row.can_host_leagues,
        can_host_tournaments: !!row.can_host_tournaments,
        banned_until: isBanned(row.banned_until) ? row.banned_until : null,
        ban_reason: isBanned(row.banned_until) ? row.ban_reason : null,
        ign: row.ign,
      });
    } else if (row) {
      await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
    }
  }
  await next();
};

/** Rejects the request unless someone is logged in. */
export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("user")) return fail(c, 401, "Please log in first.");
  await next();
};

async function startSession(c: Context<AppEnv>, userId: number) {
  const token = randomToken();
  const now = Date.now();
  await c.env.DB.prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, now + SESSION_MS, now)
    .run();
  const secure = new URL(c.req.url).protocol === "https:";
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_MS / 1000,
  });
}

export const auth = new Hono<AppEnv>();

auth.post("/signup", async (c) => {
  const body = await readJson(c);
  const username = String(body.username ?? "").trim();
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  const ign = cleanIgn(body.ign);

  if (!USERNAME_RE.test(username))
    return fail(c, 400, "Username must be 3 to 20 characters: letters, numbers and underscores only.");
  if (!ign) return fail(c, 400, IGN_HELP);
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(c, 400, "Please enter a valid email address.");
  if (password.length < MIN_PASSWORD) return fail(c, 400, `Password must be at least ${MIN_PASSWORD} characters.`);
  if (password.length > MAX_PASSWORD) return fail(c, 400, "Password is too long.");

  const emailBanned = await c.env.DB.prepare("SELECT 1 AS x FROM banned_emails WHERE email = ?").bind(email).first();
  if (emailBanned) return fail(c, 403, "This email address can't be used to sign up.");

  const taken = await c.env.DB.prepare("SELECT username, email FROM users WHERE username = ? OR email = ?")
    .bind(username, email)
    .first<{ username: string; email: string }>();
  if (taken) {
    if (taken.username.toLowerCase() === username.toLowerCase()) return fail(c, 409, "That username is taken.");
    return fail(c, 409, "An account with that email already exists.");
  }
  if (await c.env.DB.prepare("SELECT 1 AS x FROM users WHERE ign = ? COLLATE NOCASE").bind(ign).first())
    return fail(c, 409, "Another player already uses that in-game name.");

  const passwordHash = await hashPassword(password);
  let userId: number;
  try {
    const res = await c.env.DB.prepare(
      "INSERT INTO users (username, email, password_hash, created_at, ign) VALUES (?, ?, ?, ?, ?) RETURNING id",
    )
      .bind(username, email, passwordHash, Date.now(), ign)
      .first<{ id: number }>();
    userId = res!.id;
  } catch {
    // Someone else grabbed the same name a moment ago.
    return fail(c, 409, "That username, email or in-game name is already in use.");
  }

  await startSession(c, userId);
  return c.json({ user: { id: userId, username, email } }, 201);
});

auth.post("/login", async (c) => {
  const body = await readJson(c);
  const login = String(body.login ?? "").trim();
  const password = String(body.password ?? "");
  if (!login || !password) return fail(c, 400, "Enter your username (or email) and password.");

  const db = c.env.DB;
  const now = Date.now();
  const recent = await db
    .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE login = ? AND attempted_at > ?")
    .bind(login, now - FAILED_LOGIN_WINDOW_MS)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= MAX_FAILED_LOGINS)
    return fail(c, 429, "Too many failed attempts. Please wait 15 minutes and try again.");

  const user = await db
    .prepare("SELECT id, username, email, password_hash, banned_until, ban_reason FROM users WHERE username = ? OR email = ?")
    .bind(login, login.toLowerCase())
    .first<{ id: number; username: string; email: string; password_hash: string; banned_until: number | null; ban_reason: string | null }>();

  const ok = await verifyPassword(password.slice(0, MAX_PASSWORD), user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok) {
    await db.batch([
      db.prepare("INSERT INTO login_attempts (login, attempted_at) VALUES (?, ?)").bind(login, now),
      db.prepare("DELETE FROM login_attempts WHERE attempted_at < ?").bind(now - FAILED_LOGIN_WINDOW_MS),
    ]);
    return fail(c, 401, "Wrong username/email or password.");
  }

  await db.prepare("DELETE FROM sessions WHERE user_id = ? AND expires_at < ?").bind(user.id, now).run();
  await startSession(c, user.id);
  return c.json({ user: { id: user.id, username: user.username, email: user.email } });
});

auth.post("/logout", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256Hex(token)).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

// ---- Change username (once every 30 days, if the new name is free) ----
export const USERNAME_CHANGE_DAYS = 30;
const USERNAME_CHANGE_MS = USERNAME_CHANGE_DAYS * 24 * 60 * 60 * 1000;

/** When this player may next change their username (ms timestamp), or null if they can now. */
export async function nextUsernameChange(db: D1Database, userId: number): Promise<number | null> {
  const row = await db.prepare("SELECT username_changed_at FROM users WHERE id = ?").bind(userId).first<{ username_changed_at: number | null }>();
  const at = row?.username_changed_at ? row.username_changed_at + USERNAME_CHANGE_MS : null;
  return at && at > Date.now() ? at : null;
}

auth.post("/username", requireUser, async (c) => {
  const user = c.get("user")!;
  const body = await readJson(c);
  const username = String(body.username ?? "").trim();
  if (!USERNAME_RE.test(username))
    return fail(c, 400, "Username must be 3 to 20 characters: letters, numbers and underscores only.");
  if (username === user.username) return fail(c, 400, "That's already your username.");

  const db = c.env.DB;
  const next = await nextUsernameChange(db, user.id);
  if (next) {
    const when = new Date(next).toUTCString().slice(0, 16);
    return fail(c, 429, `You can only change your username once every ${USERNAME_CHANGE_DAYS} days. You can change it again on ${when}.`);
  }
  const taken = await db.prepare("SELECT 1 AS x FROM users WHERE username = ? AND id != ?").bind(username, user.id).first();
  if (taken) return fail(c, 409, "That username is taken.");
  try {
    await db.batch([
      db.prepare("UPDATE users SET username = ?, username_changed_at = ? WHERE id = ?").bind(username, Date.now(), user.id),
      // Their hidden 1v1 entry (if any) follows the new name.
      db.prepare("UPDATE teams SET name = ? WHERE solo_user_id = ?").bind(`${username} (1v1)`, user.id),
    ]);
  } catch {
    return fail(c, 409, "That username is taken.");
  }
  return c.json({ ok: true, username });
});

// ---- Set or change your in-game name (any time; it must not belong to another player) ----
auth.post("/ign", requireUser, async (c) => {
  const user = c.get("user")!;
  const ign = cleanIgn((await readJson(c)).ign);
  if (!ign) return fail(c, 400, IGN_HELP);
  const db = c.env.DB;
  const taken = await db.prepare("SELECT 1 AS x FROM users WHERE ign = ? COLLATE NOCASE AND id != ?").bind(ign, user.id).first();
  if (taken) return fail(c, 409, "Another player already uses that in-game name.");
  try {
    await db.prepare("UPDATE users SET ign = ? WHERE id = ?").bind(ign, user.id).run();
  } catch {
    return fail(c, 409, "Another player already uses that in-game name.");
  }
  return c.json({ ok: true, ign });
});

// ---- Delete your own account (password required) ----
auth.post("/delete-account", requireUser, async (c) => {
  const user = c.get("user")!;
  if (user.is_owner) return fail(c, 403, "The site owner's account can't be deleted.");
  const body = await readJson(c);
  const password = String(body.password ?? "");
  const db = c.env.DB;
  const row = await db.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(password.slice(0, MAX_PASSWORD), row.password_hash)))
    return fail(c, 401, "That password isn't right.");
  // Events they host are handed to the site owner.
  const owner = await db.prepare("SELECT id FROM users WHERE is_owner = 1 ORDER BY id LIMIT 1").first<{ id: number }>();
  if (!owner) return fail(c, 500, "Something went wrong. Please try again.");
  const problem = await deleteAccount(db, user, owner.id);
  if (problem) return fail(c, 409, problem.replace(`${user.username} is`, "You're"));
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});
