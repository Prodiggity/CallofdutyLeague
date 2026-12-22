import { decodePerms } from "./perms";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { deleteAccount } from "./accounts";
import { DUMMY_HASH, hashPassword, randomToken, sha256Hex, verifyPassword } from "./crypto";
import { emailEnabled, sendEmail } from "./email";
import { HOUR, hit, rateLimit } from "./ratelimit";
import type { AppEnv, Env, User } from "./types";
import { readJson, fail } from "./util";
import { AGE_BLOCK_COOKIE, AGE_BLOCK_SECONDS, LOCKED_MESSAGE, MIN_AGE, UNDER_AGE_MESSAGE, ageOn, birthDateProblem, cleanBirthDate } from "./age";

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
/** A few passwords people pick all the time; anything on this list is refused. */
const COMMON_PASSWORDS = new Set([
  "password", "password1", "password123", "12345678", "123456789", "1234567890", "qwerty123", "qwertyuiop",
  "11111111", "iloveyou", "abc12345", "baseball", "football", "letmein1", "welcome1", "callofduty", "warzone1",
]);

/** Why a new password isn't allowed, or null if it's fine. */
export function passwordProblem(password: string) {
  if (password.length < MIN_PASSWORD) return `Password must be at least ${MIN_PASSWORD} characters.`;
  if (password.length > MAX_PASSWORD) return "Password is too long.";
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return "That password is too easy to guess. Please choose another.";
  return null;
}

/** In-game names: 2 to 40 characters, letters, numbers, spaces and # _ - . (e.g. "Prodiggity#1234567"). */
const IGN_RE = /^[\p{L}\p{N}][\p{L}\p{N} #_.-]{0,38}[\p{L}\p{N}]$/u;
export const IGN_HELP = "In-game name must be 2 to 40 characters: letters, numbers, spaces and # _ - . (for example Prodiggity#1234567).";
export function cleanIgn(raw: unknown) {
  const ign = String(raw ?? "").trim().replace(/\s+/g, " ");
  return IGN_RE.test(ign) ? ign : null;
}

/**
 * Whether players need an Activision ID on their profile to enter events, sub in, or queue for 8s and
 * Ranked. Off since 2026-12-22 (Richard): the ID is optional, and still unique when added. In-game
 * names are still required. Turning this on brings back every check and the "you need one" notes.
 */
export const REQUIRE_ACTIVISION_ID: boolean = false;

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

/** How often last_seen_at is updated while a player uses the site. */
export const LAST_SEEN_EVERY_MS = 2 * 60_000;

/** Looks up the session cookie and puts the logged-in user (or null) on the request. */
export const loadUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("user", null);
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const id = await sha256Hex(token);
    const row = await c.env.DB.prepare(
      `SELECT u.id, u.username, u.email, u.is_admin, u.is_owner, u.can_host_leagues, u.can_host_tournaments, u.is_partner, u.banned_until, u.ban_reason, u.ign, u.email_verified_at, u.activision_id, u.last_seen_at, u.birth_date, u.under_age_at, r.permissions, s.expires_at
         FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN staff_roles r ON r.id = u.staff_role_id
        WHERE s.id = ?`,
    )
      .bind(id)
      .first<{ id: number; username: string; email: string; is_admin: number; is_owner: number; can_host_leagues: number; can_host_tournaments: number; is_partner: number; banned_until: number | null; ban_reason: string | null; ign: string | null; email_verified_at: number | null; activision_id: string | null; last_seen_at: number | null; birth_date: string | null; under_age_at: number | null; permissions: string | null; expires_at: number }>();
    // Banned players stay logged in; they just can't take part in events (see events.ts).
    if (row && row.under_age_at) {
      // Locked for being under the minimum age: treated as logged out (see /birth-date below).
      await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(row.id).run();
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
    } else if (row && row.expires_at > Date.now()) {
      c.set("user", {
        id: row.id,
        username: row.username,
        email: row.email,
        is_admin: !!row.is_admin,
        is_owner: !!row.is_owner,
        // Partnered hosts can host both, whatever their separate checkboxes say.
        can_host_leagues: !!row.can_host_leagues || !!row.is_partner,
        can_host_tournaments: !!row.can_host_tournaments || !!row.is_partner,
        is_partner: !!row.is_partner,
        banned_until: isBanned(row.banned_until) ? row.banned_until : null,
        ban_reason: isBanned(row.banned_until) ? row.ban_reason : null,
        ign: row.ign,
        email_verified: !!row.email_verified_at,
        activision_id: row.activision_id,
        perms: decodePerms(row.permissions),
        birth_date: row.birth_date,
        needs_birth_date: !row.birth_date,
      });
      // Remember when they were last on the site (friends see "Online now"), at most every 2 minutes.
      const now = Date.now();
      if (!row.last_seen_at || now - row.last_seen_at > LAST_SEEN_EVERY_MS)
        await c.env.DB.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").bind(now, row.id).run();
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

// ---- One-time links: verify an email address, reset a password ----
const VERIFY_MS = 48 * HOUR;
const RESET_MS = HOUR;
/** Reset links an admin makes by hand (to send the player another way) last a day. */
const ADMIN_RESET_MS = 24 * HOUR;

/** Makes a one-time link token. Only its hash is stored. */
export async function makeToken(db: D1Database, userId: number, kind: "verify" | "reset", ttlMs: number, email: string | null, madeBy: number | null = null) {
  const token = randomToken();
  const now = Date.now();
  await db.batch([
    // One live link of each kind per player: a new one replaces the old.
    db.prepare("DELETE FROM account_tokens WHERE user_id = ? AND kind = ?").bind(userId, kind),
    db
      .prepare("INSERT INTO account_tokens (id, user_id, kind, email, made_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(await sha256Hex(token), userId, kind, email, madeBy, now + ttlMs, now),
  ]);
  return token;
}

export const ADMIN_RESET_HOURS = ADMIN_RESET_MS / HOUR;

/** Emails a verification link to the player's current address. Returns true if it was sent. */
async function sendVerification(c: Context<AppEnv>, user: { id: number; username: string; email: string }) {
  if (!emailEnabled(c.env)) return false;
  const token = await makeToken(c.env.DB, user.id, "verify", VERIFY_MS, user.email);
  return sendEmail(
    c.env,
    user.email,
    "Confirm your email for Crowned Arena",
    [`Hi ${user.username},`, "Please confirm this is your email address. The link works for 48 hours.", "If you didn't make an account, you can ignore this email."],
    { text: "Confirm my email", url: `${new URL(c.req.url).origin}/verify?token=${token}` },
  );
}

/**
 * Players must confirm their email before signing up for events or hosting them, but only once the
 * site can send email (see src/email.ts). Returns the message to show, or null if they're fine.
 */
export function verificationProblem(env: Env, user: User) {
  if (user.email_verified || !emailEnabled(env)) return null;
  return "Please confirm your email address first. We sent you a link; you can send a new one from your dashboard.";
}

/** Reads a token from the body and returns its hash, or null if it isn't the right shape. */
async function tokenHash(body: Record<string, unknown>) {
  const token = String(body.token ?? "");
  return /^[A-Za-z0-9_-]{20,100}$/.test(token) ? sha256Hex(token) : null;
}

export const auth = new Hono<AppEnv>();

// At most 5 new accounts per hour from one IP address.
auth.post("/signup", rateLimit("signup", 5, HOUR, "ip"), async (c) => {
  const body = await readJson(c);
  const username = String(body.username ?? "").trim();
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  const ign = cleanIgn(body.ign);
  const birthDate = cleanBirthDate(body.birth_date);

  // Someone who failed the age check can't just try again with another date straight away.
  if (getCookie(c, AGE_BLOCK_COOKIE)) return fail(c, 403, UNDER_AGE_MESSAGE);
  if (!USERNAME_RE.test(username))
    return fail(c, 400, "Username must be 3 to 20 characters: letters, numbers and underscores only.");
  if (!ign) return fail(c, 400, IGN_HELP);
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(c, 400, "Please enter a valid email address.");
  if (!birthDate) return fail(c, 400, birthDateProblem(body.birth_date));
  if (ageOn(birthDate) < MIN_AGE) {
    blockAgeRetry(c);
    return fail(c, 403, UNDER_AGE_MESSAGE);
  }
  const weak = passwordProblem(password);
  if (weak) return fail(c, 400, weak);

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
      "INSERT INTO users (username, email, password_hash, created_at, ign, birth_date) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
    )
      .bind(username, email, passwordHash, Date.now(), ign, birthDate)
      .first<{ id: number }>();
    userId = res!.id;
  } catch {
    // Someone else grabbed the same name a moment ago.
    return fail(c, 409, "That username, email or in-game name is already in use.");
  }

  await startSession(c, userId);
  const sent = await sendVerification(c, { id: userId, username, email });
  return c.json({ user: { id: userId, username, email }, verification_sent: sent }, 201);
});

// At most 30 login tries per 15 minutes from one IP address (on top of the per-account limit below).
auth.post("/login", rateLimit("login", 30, FAILED_LOGIN_WINDOW_MS, "ip"), async (c) => {
  const body = await readJson(c);
  const login = String(body.login ?? "").trim();
  const password = String(body.password ?? "");
  if (!login || !password) return fail(c, 400, "Enter your username (or email) and password.");

  const db = c.env.DB;
  const now = Date.now();
  const user = await db
    .prepare("SELECT id, username, email, password_hash, under_age_at FROM users WHERE username = ? OR email = ?")
    .bind(login, login.toLowerCase())
    .first<{ id: number; username: string; email: string; password_hash: string; under_age_at: number | null }>();
  // Failed tries are counted per account (whether they typed the username or the email), or per
  // typed name when there's no such account.
  const key = user ? `#${user.id}` : login;
  const recent = await db
    .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE login = ? AND attempted_at > ?")
    .bind(key, now - FAILED_LOGIN_WINDOW_MS)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= MAX_FAILED_LOGINS)
    return fail(c, 429, "Too many failed attempts. Please wait 15 minutes and try again, or reset your password.");

  const ok = await verifyPassword(password.slice(0, MAX_PASSWORD), user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok) {
    await db.batch([
      db.prepare("INSERT INTO login_attempts (login, attempted_at) VALUES (?, ?)").bind(key, now),
      db.prepare("DELETE FROM login_attempts WHERE attempted_at < ?").bind(now - FAILED_LOGIN_WINDOW_MS),
    ]);
    return fail(c, 401, "Wrong username/email or password.");
  }
  // Only said after the right password, so it can't be used to find out about someone's account.
  if (user.under_age_at) return fail(c, 403, LOCKED_MESSAGE);

  await db.prepare("DELETE FROM sessions WHERE user_id = ? AND expires_at < ?").bind(user.id, now).run();
  await startSession(c, user.id);
  return c.json({ user: { id: user.id, username: user.username, email: user.email } });
});

/** Remembers (for a day, in this browser) that someone failed the age check. */
function blockAgeRetry(c: Context<AppEnv>) {
  setCookie(c, AGE_BLOCK_COOKIE, "1", {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: AGE_BLOCK_SECONDS,
  });
}

// ---- Date of birth for accounts made before the age check (asked once, on their next visit) ----
// It can't be changed afterwards by the player; a full admin can clear it so they're asked again.
auth.post("/birth-date", requireUser, rateLimit("birth-date", 10, HOUR), async (c) => {
  const user = c.get("user")!;
  if (user.birth_date) return fail(c, 409, "Your date of birth is already saved. Ask a site admin if it's wrong.");
  const raw = (await readJson(c)).birth_date;
  const birthDate = cleanBirthDate(raw);
  if (!birthDate) return fail(c, 400, birthDateProblem(raw));
  const db = c.env.DB;
  if (ageOn(birthDate) < MIN_AGE) {
    // Under age: the account is locked and logged out everywhere until an admin looks at it.
    await db.batch([
      db.prepare("UPDATE users SET birth_date = ?, under_age_at = ? WHERE id = ?").bind(birthDate, Date.now(), user.id),
      db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
    ]);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    blockAgeRetry(c);
    return fail(c, 403, `${UNDER_AGE_MESSAGE} Your account has been locked. If that was a mistake, send us a message from the Contact Us page.`);
  }
  await db.prepare("UPDATE users SET birth_date = ? WHERE id = ? AND birth_date IS NULL").bind(birthDate, user.id).run();
  return c.json({ ok: true });
});

auth.post("/logout", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256Hex(token)).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

// Log out on every other device (keeps this one).
auth.post("/logout-others", requireUser, async (c) => {
  const token = getCookie(c, SESSION_COOKIE) ?? "";
  const r = await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").bind(c.get("user")!.id, await sha256Hex(token)).run();
  return c.json({ ok: true, ended: r.meta.changes });
});

// ---- Forgot password: email a reset link ----
// The answer is the same whether or not the account exists, so this can't be used to find accounts.
auth.post("/forgot", rateLimit("forgot", 5, HOUR, "ip"), async (c) => {
  const login = String((await readJson(c)).login ?? "").trim();
  if (!login) return fail(c, 400, "Enter your username or email.");
  if (!emailEnabled(c.env))
    return fail(c, 503, "This site can't send email yet. Ask a site admin for a password reset link.");
  const db = c.env.DB;
  const user = await db
    .prepare("SELECT id, username, email FROM users WHERE username = ? OR email = ?")
    .bind(login, login.toLowerCase())
    .first<{ id: number; username: string; email: string }>();
  // At most 3 reset emails per account per hour, so nobody can flood someone's inbox.
  if (user && (await hit(db, `forgot:u:${user.id}`, 3, HOUR)) === null) {
    const token = await makeToken(db, user.id, "reset", RESET_MS, user.email);
    await sendEmail(
      c.env,
      user.email,
      "Reset your Crowned Arena password",
      [`Hi ${user.username},`, "Someone (hopefully you) asked to reset your password. The link works for 1 hour and only once.", "If it wasn't you, ignore this email and your password stays the same."],
      { text: "Choose a new password", url: `${new URL(c.req.url).origin}/reset?token=${token}` },
    );
  }
  return c.json({ ok: true });
});

// The reset page checks its link first, to show whose password is being reset.
auth.post("/reset/check", rateLimit("reset", 30, HOUR, "ip"), async (c) => {
  const id = await tokenHash(await readJson(c));
  const row = id
    ? await c.env.DB.prepare(
        "SELECT u.username, t.expires_at FROM account_tokens t JOIN users u ON u.id = t.user_id WHERE t.id = ? AND t.kind = 'reset'",
      )
        .bind(id)
        .first<{ username: string; expires_at: number }>()
    : null;
  if (!row || row.expires_at < Date.now()) return fail(c, 404, "This reset link has expired or was already used. Ask for a new one.");
  return c.json({ username: row.username });
});

auth.post("/reset", rateLimit("reset", 30, HOUR, "ip"), async (c) => {
  const body = await readJson(c);
  const password = String(body.password ?? "");
  const weak = passwordProblem(password);
  if (weak) return fail(c, 400, weak);
  const id = await tokenHash(body);
  const db = c.env.DB;
  // Used up straight away, so a link only ever works once.
  const t = id
    ? await db
        .prepare("DELETE FROM account_tokens WHERE id = ? AND kind = 'reset' RETURNING user_id, email, made_by, expires_at")
        .bind(id)
        .first<{ user_id: number; email: string | null; made_by: number | null; expires_at: number }>()
    : null;
  if (!t || t.expires_at < Date.now()) return fail(c, 404, "This reset link has expired or was already used. Ask for a new one.");
  const now = Date.now();
  await db.batch([
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(password), t.user_id),
    // An emailed link proves they own the address.
    db
      .prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ? AND email = ? AND ? IS NULL")
      .bind(now, t.user_id, t.email ?? "", t.made_by),
    // Log out everywhere (whoever knew the old password is kicked out) and clear failed tries.
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(t.user_id),
    db.prepare("DELETE FROM login_attempts WHERE login = ?").bind(`#${t.user_id}`),
    db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
      .bind(t.user_id, "Your password was reset and every other device was logged out. If this wasn't you, tell a site admin.", "/settings#account", now),
  ]);
  await startSession(c, t.user_id);
  return c.json({ ok: true });
});

// ---- Email verification ----
// Works without being logged in, so the link can be opened on another device.
auth.post("/verify", rateLimit("verify", 30, HOUR, "ip"), async (c) => {
  const id = await tokenHash(await readJson(c));
  const db = c.env.DB;
  const t = id
    ? await db
        .prepare("DELETE FROM account_tokens WHERE id = ? AND kind = 'verify' RETURNING user_id, email, expires_at")
        .bind(id)
        .first<{ user_id: number; email: string | null; expires_at: number }>()
    : null;
  if (!t || t.expires_at < Date.now()) return fail(c, 404, "This link has expired or was already used. Send a new one from your dashboard.");
  // Only counts if it's still the player's email (they may have changed it since).
  const r = await db
    .prepare("UPDATE users SET email_verified_at = ? WHERE id = ? AND email = ?")
    .bind(Date.now(), t.user_id, t.email ?? "")
    .run();
  if (!r.meta.changes) return fail(c, 409, "Your email address has changed since this link was sent. Use the newest link.");
  return c.json({ ok: true });
});

auth.post("/verify/resend", requireUser, rateLimit("verify-resend", 3, HOUR), async (c) => {
  const user = c.get("user")!;
  if (user.email_verified) return fail(c, 400, "Your email is already confirmed.");
  if (!emailEnabled(c.env)) return fail(c, 503, "This site can't send email yet.");
  if (!(await sendVerification(c, user))) return fail(c, 502, "The email couldn't be sent. Please try again later.");
  return c.json({ ok: true });
});

// ---- Change password (Settings > Account) ----
auth.post("/password", requireUser, rateLimit("password", 10, FAILED_LOGIN_WINDOW_MS), async (c) => {
  const user = c.get("user")!;
  const body = await readJson(c);
  const db = c.env.DB;
  const row = await db.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(String(body.current ?? "").slice(0, MAX_PASSWORD), row.password_hash)))
    return fail(c, 401, "Your current password isn't right.");
  const password = String(body.password ?? "");
  const weak = passwordProblem(password);
  if (weak) return fail(c, 400, weak);
  const token = getCookie(c, SESSION_COOKIE) ?? "";
  await db.batch([
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(password), user.id),
    // Every other device has to log in again with the new password.
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").bind(user.id, await sha256Hex(token)),
    db.prepare("DELETE FROM account_tokens WHERE user_id = ? AND kind = 'reset'").bind(user.id),
  ]);
  return c.json({ ok: true });
});

// ---- Change email (Settings > Account): password required, and the new address must be confirmed ----
auth.post("/email", requireUser, rateLimit("password", 10, FAILED_LOGIN_WINDOW_MS), async (c) => {
  const user = c.get("user")!;
  const body = await readJson(c);
  const email = String(body.email ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(c, 400, "Please enter a valid email address.");
  if (email === user.email.toLowerCase()) return fail(c, 400, "That's already your email address.");
  const db = c.env.DB;
  const row = await db.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(String(body.password ?? "").slice(0, MAX_PASSWORD), row.password_hash)))
    return fail(c, 401, "That password isn't right.");
  if (await db.prepare("SELECT 1 AS x FROM banned_emails WHERE email = ?").bind(email).first())
    return fail(c, 403, "This email address can't be used.");
  if (await db.prepare("SELECT 1 AS x FROM users WHERE email = ? AND id != ?").bind(email, user.id).first())
    return fail(c, 409, "Another account already uses that email.");
  try {
    await db.batch([
      db.prepare("UPDATE users SET email = ?, email_verified_at = NULL WHERE id = ?").bind(email, user.id),
      db.prepare("DELETE FROM account_tokens WHERE user_id = ?").bind(user.id),
    ]);
  } catch {
    return fail(c, 409, "Another account already uses that email.");
  }
  // Let the old address know, in case someone else made the change.
  c.executionCtx.waitUntil(
    sendEmail(c.env, user.email, "Your Crowned Arena email was changed", [
      `Hi ${user.username},`,
      `The email on your account was changed to ${email}. If you didn't do this, contact a site admin straight away.`,
    ]),
  );
  const sent = await sendVerification(c, { id: user.id, username: user.username, email });
  return c.json({ ok: true, email, verification_sent: sent });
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
auth.post("/delete-account", requireUser, rateLimit("password", 10, FAILED_LOGIN_WINDOW_MS), async (c) => {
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
