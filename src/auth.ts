import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { DUMMY_HASH, hashPassword, randomToken, sha256Hex, verifyPassword } from "./crypto";
import type { AppEnv, User } from "./types";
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

/** Looks up the session cookie and puts the logged-in user (or null) on the request. */
export const loadUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("user", null);
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const id = await sha256Hex(token);
    const row = await c.env.DB.prepare(
      `SELECT u.id, u.username, u.email, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ?`,
    )
      .bind(id)
      .first<User & { expires_at: number }>();
    if (row && row.expires_at > Date.now()) {
      c.set("user", { id: row.id, username: row.username, email: row.email });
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

  if (!USERNAME_RE.test(username))
    return fail(c, 400, "Username must be 3 to 20 characters: letters, numbers and underscores only.");
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(c, 400, "Please enter a valid email address.");
  if (password.length < MIN_PASSWORD) return fail(c, 400, `Password must be at least ${MIN_PASSWORD} characters.`);
  if (password.length > MAX_PASSWORD) return fail(c, 400, "Password is too long.");

  const taken = await c.env.DB.prepare("SELECT username, email FROM users WHERE username = ? OR email = ?")
    .bind(username, email)
    .first<{ username: string; email: string }>();
  if (taken) {
    if (taken.username.toLowerCase() === username.toLowerCase()) return fail(c, 409, "That username is taken.");
    return fail(c, 409, "An account with that email already exists.");
  }

  const passwordHash = await hashPassword(password);
  let userId: number;
  try {
    const res = await c.env.DB.prepare(
      "INSERT INTO users (username, email, password_hash, created_at) VALUES (?, ?, ?, ?) RETURNING id",
    )
      .bind(username, email, passwordHash, Date.now())
      .first<{ id: number }>();
    userId = res!.id;
  } catch {
    // Someone else grabbed the same name a moment ago.
    return fail(c, 409, "That username or email is already in use.");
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
    .prepare("SELECT id, username, email, password_hash FROM users WHERE username = ? OR email = ?")
    .bind(login, login.toLowerCase())
    .first<User & { password_hash: string }>();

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
