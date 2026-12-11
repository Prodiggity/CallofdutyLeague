import { Hono } from "hono";
import type { Context } from "hono";
import { deleteAccount } from "./accounts";
import { ADMIN_RESET_HOURS, PERMANENT_BAN, banLength, isBanned, makeToken } from "./auth";
import { emailEnabled } from "./email";
import { adminSiteMenu } from "./sitemenu";
import { adminSponsors } from "./sponsors";
import { adminBanners } from "./banners";
import { adminSitePages } from "./sitepages";
import { adminApply } from "./apply";
import { adminTwitch } from "./twitch";
import { adminSiteDiscord, siteAlert } from "./sitediscord";
import type { AppEnv, User } from "./types";
import { adminRules } from "./rules";
import { fail, readJson } from "./util";
import { ageOn } from "./age";
import { PLAYER_PERMS, can, canAny, decodePerms, hasAdminAccess, type Perm } from "./perms";
import { adminPermissions } from "./permissions";
import { staffTargetCheck, target } from "./admintarget";

// Admin-only tools. Admins can see every player, approve hosts, ban and delete players, and ban emails.
// The owner (the site's first admin) can't be banned, deleted or demoted by anyone.
export const admin = new Hono<AppEnv>();

/** Who may make players admins or remove admins: "owner" (only the owner) or "admins" (any admin). */
const ADMINS_MANAGED_BY: "owner" | "admins" = "owner";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY = 24 * 60 * 60 * 1000;

/**
 * Which permission each admin route needs (see perms.ts). Full admins pass every check, staff only
 * what their Staff role allows, and anything not listed here stays full admins only.
 */
function routeNeeds(method: string, path: string): Perm[] | "owner" | "admin" {
  const p = path.replace(/^\/api\/admin/, "").replace(/\/+$/, "") || "/";
  if (p === "/users" && method === "GET") return PLAYER_PERMS;
  if (/^\/users\/\d+\/host$/.test(p)) return ["hosting"];
  if (/^\/users\/\d+\/partner$/.test(p)) return ["partners"];
  if (/^\/users\/\d+\/caster$/.test(p)) return ["casters"];
  if (/^\/users\/\d+\/ban$/.test(p)) return ["ban", "permaban"]; // the handler checks which one
  if (/^\/users\/\d+$/.test(p) && method === "DELETE") return ["delete_users"];
  if (/^\/users\/\d+\/reset-link$/.test(p)) return ["reset_links"];
  if (/^\/users\/\d+\/admin$/.test(p) || p.startsWith("/apply-settings") || p.startsWith("/permissions")) return "owner";
  if (p.startsWith("/banned-emails")) return ["email_bans"];
  if (p.startsWith("/reports")) return ["reports"];
  if (p === "/rules") return ["rules"];
  if (p === "/site-menu") return ["site_menu"];
  if (p.startsWith("/sponsors") || p.startsWith("/sponsor-applications")) return ["sponsors"];
  if (p.startsWith("/home-banners")) return ["banners"];
  if (p === "/footer-counts") return ["contact", "applications"];
  if (/^\/pages\/(about|privacy|terms)$/.test(p)) return ["about"];
  if (p.startsWith("/contact-messages")) return ["contact"];
  if (p.startsWith("/applications")) return ["applications"];
  if (p.startsWith("/twitch")) return ["twitch"];
  if (p.startsWith("/site-discord")) return ["site_discord"];
  return "admin";
}

admin.use("*", async (c, next) => {
  const user = c.get("user");
  if (!hasAdminAccess(user)) return fail(c, 403, "Admins only.");
  const needs = routeNeeds(c.req.method, c.req.path);
  const ok = needs === "owner" ? user!.is_owner : needs === "admin" ? user!.is_admin : canAny(user, needs);
  if (!ok) return fail(c, 403, needs === "owner" ? "Only the site owner can do that." : "Your staff role doesn't allow that.");
  await next();
});

// The site's own league tab in the top menu.
admin.route("/", adminSiteMenu);
// Sponsors (managed on the Sponsors page).
admin.route("/", adminSponsors);
// Home page side banners (Admin page, Site settings tab).
admin.route("/", adminBanners);
// Footer pages: About text, Contact Us messages and Apply applications.
admin.route("/", adminSitePages);
// Apply page: applications (admins), options and staff roles (owner only).
admin.route("/", adminApply);
// Twitch: this week's featured stream.
admin.route("/", adminTwitch);
admin.route("/", adminSiteDiscord);
// Permissions tab: which admin powers each Staff role has (owner only).
admin.route("/", adminPermissions);

function canManageAdmins(user: User) {
  return user.is_owner || ADMINS_MANAGED_BY === "admins";
}

admin.get("/users", async (c) => {
  const db = c.env.DB;
  const [rows, emails] = await Promise.all([
    db
      .prepare(
        `SELECT u.id, u.username, u.email, u.created_at, u.can_host_leagues, u.can_host_tournaments, u.is_partner, u.is_caster, u.staff_role_id, r.permissions, u.is_admin, u.is_owner, u.banned_until, u.ban_reason, u.email_verified_at, u.activision_id, u.birth_date, u.under_age_at,
                (SELECT COUNT(*) FROM team_members m WHERE m.user_id = u.id) AS team_count,
                (SELECT COUNT(*) FROM events e WHERE e.organizer_id = u.id) AS event_count
           FROM users u LEFT JOIN staff_roles r ON r.id = u.staff_role_id
          ORDER BY u.created_at DESC`,
      )
      .all<{ id: number; can_host_leagues: number; can_host_tournaments: number; is_partner: number; is_caster: number; is_admin: number; is_owner: number; permissions: string | null; banned_until: number | null; email_verified_at: number | null; birth_date: string | null; under_age_at: number | null }>(),
    db.prepare("SELECT email, reason, banned_by, created_at FROM banned_emails ORDER BY created_at DESC").all(),
  ]);
  const user = c.get("user")!;
  const seeEmails = can(user, "email_bans");
  return c.json({
    users: rows.results.map((u) => ({
      ...u,
      // Staff without "Ban emails" don't see players' email addresses.
      email: seeEmails ? (u as { email?: string }).email : null,
      has_admin_powers: !!u.is_admin || decodePerms(u.permissions).length > 0,
      can_host_leagues: !!u.can_host_leagues,
      can_host_tournaments: !!u.can_host_tournaments,
      is_partner: !!u.is_partner,
      is_caster: !!u.is_caster,
      is_admin: !!u.is_admin,
      is_owner: !!u.is_owner,
      banned_until: isBanned(u.banned_until) ? u.banned_until : null,
      permanent_ban: isBanned(u.banned_until) && u.banned_until! >= PERMANENT_BAN,
      email_verified: !!u.email_verified_at,
      // Date of birth is private: full admins see it, staff only see the age.
      birth_date: user.is_admin ? u.birth_date : null,
      age: u.birth_date ? ageOn(u.birth_date) : null,
      under_age: !!u.under_age_at,
    })),
    email_enabled: emailEnabled(c.env),
    banned_emails: seeEmails ? emails.results : [],
    viewer: { id: user.id, is_owner: user.is_owner, is_admin: user.is_admin, can_manage_admins: canManageAdmins(user) },
  });
});

admin.post("/users/:id/host", async (c) => {
  const blocked = await staffTargetCheck(c);
  if (blocked) return blocked;
  const id = Number(c.req.param("id"));
  const body = await readJson(c);
  // Separate rights for leagues and tournaments: { kind: "league" | "tournament", allow: boolean }.
  const column = body.kind === "league" ? "can_host_leagues" : body.kind === "tournament" ? "can_host_tournaments" : null;
  if (!column) return fail(c, 400, "Choose leagues or tournaments.");
  const allow = body.allow === true;
  const r = await c.env.DB.prepare(`UPDATE users SET ${column} = ? WHERE id = ?`).bind(allow ? 1 : 0, Number.isInteger(id) ? id : 0).run();
  if (!r.meta.changes) return fail(c, 404, "Player not found.");
  return c.json({ ok: true, [column]: allow });
});

// ---- Partnered hosts ----
// A partner can host leagues and tournaments, gets a "Partner" badge on their profile, and their
// events and series are badged and listed first. The "Can host" checkboxes are kept as they were,
// so taking partner status away leaves whatever hosting rights were ticked separately.
admin.post("/users/:id/partner", async (c) => {
  const blocked = await staffTargetCheck(c);
  if (blocked) return blocked;
  const id = Number(c.req.param("id"));
  const partner = (await readJson(c)).is_partner === true;
  const db = c.env.DB;
  const r = await db.prepare("UPDATE users SET is_partner = ? WHERE id = ? AND is_partner != ?").bind(partner ? 1 : 0, Number.isInteger(id) ? id : 0, partner ? 1 : 0).run();
  if (!r.meta.changes) {
    const exists = await db.prepare("SELECT 1 AS x FROM users WHERE id = ?").bind(Number.isInteger(id) ? id : 0).first();
    if (!exists) return fail(c, 404, "Player not found.");
    return c.json({ ok: true, is_partner: partner });
  }
  await db
    .prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
    .bind(
      id,
      partner
        ? "You're now a partnered host. You can host leagues and tournaments, your profile shows a Partner badge, and your events are listed first."
        : "You're no longer a partnered host. Your Partner badge has been removed.",
      partner ? "/leagues?tab=create" : "/dashboard",
      Date.now(),
    )
    .run();
  return c.json({ ok: true, is_partner: partner });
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
  const me = c.get("user")!;
  if (body.days === "permanent" && !can(me, "permaban")) return fail(c, 403, "Your staff role can't ban players permanently.");
  if (body.days !== "permanent" && !can(me, "ban")) return fail(c, 403, "Your staff role can only ban players permanently.");
  let until: number;
  if (body.days === "permanent") until = PERMANENT_BAN;
  else {
    const days = Number(body.days);
    if (!Number.isFinite(days) || days <= 0 || days > 3650) return fail(c, 400, "Choose a ban length between 1 and 3650 days, or permanent.");
    until = Date.now() + Math.round(days * DAY);
  }
  const db = c.env.DB;
  // Banned players can still use the site, but not enter leagues or tournaments. Tell them why.
  const message =
    `You've been banned from leagues and tournaments ${banLength(until)}.` +
    (reason ? ` Reason: ${/[.!?]$/.test(reason) ? reason : `${reason}.`}` : "") +
    " You can still use the rest of the site, but you can't sign teams up, report scores or create new events until the ban ends.";
  await db.batch([
    db.prepare("UPDATE users SET banned_until = ?, ban_reason = ? WHERE id = ?").bind(until, reason || null, t.id),
    db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)").bind(t.id, message, "/dashboard", Date.now()),
    // Banned players drop off Free Agents, so their free agent post in the site's Discord is marked no longer looking.
    siteAlert(db, "freeagents", t.id, "off"),
  ]);
  return c.json({ ok: true, banned_until: until });
});

admin.delete("/users/:id/ban", async (c) => {
  const t = await target(c, "changed");
  if (t instanceof Response) return t;
  const db = c.env.DB;
  const cur = await db.prepare("SELECT banned_until FROM users WHERE id = ?").bind(t.id).first<{ banned_until: number | null }>();
  const permanent = (cur?.banned_until ?? 0) >= PERMANENT_BAN;
  if (!can(c.get("user")!, permanent ? "permaban" : "ban"))
    return fail(c, 403, permanent ? "Your staff role can't lift permanent bans." : "Your staff role can't lift timed bans.");
  const r = await db.prepare("UPDATE users SET banned_until = NULL, ban_reason = NULL WHERE id = ? AND banned_until > ?").bind(t.id, Date.now()).run();
  if (r.meta.changes)
    await db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
      .bind(t.id, "Your ban has been lifted. You can take part in leagues and tournaments again.", "/dashboard", Date.now())
      .run();
  return c.json({ ok: true });
});

// ---- Delete a player (optionally also banning their email) ----
admin.delete("/users/:id", async (c) => {
  const me = c.get("user")!;
  const t = await target(c, "deleted");
  if (t instanceof Response) return t;
  if (t.is_admin && !canManageAdmins(me)) return fail(c, 403, "Only the site owner can delete another admin.");
  const banEmail = c.req.query("ban_email") === "1";
  if (banEmail && !can(me, "email_bans")) return fail(c, 403, "Your staff role can't ban emails.");
  const db = c.env.DB;

  const problem = await deleteAccount(db, t, me.id);
  if (problem) return fail(c, 409, problem);
  if (banEmail) {
    await db
      .prepare("INSERT OR IGNORE INTO banned_emails (email, reason, banned_by, created_at) VALUES (?, ?, ?, ?)")
      .bind(t.email, `Account ${t.username} deleted`, me.username, Date.now())
      .run();
  }
  return c.json({ ok: true, email_banned: banEmail });
});

// ---- Password reset link made by hand, for a player who is locked out ----
// The admin sends it to the player another way (e.g. Discord). It works once, for a day, and logs
// the player out everywhere when used. Only the owner can make one for another admin.
admin.post("/users/:id/reset-link", async (c) => {
  const me = c.get("user")!;
  const t = await target(c, "changed");
  if (t instanceof Response) return t;
  if (t.is_admin && !canManageAdmins(me)) return fail(c, 403, "Only the site owner can make a reset link for another admin.");
  const token = await makeToken(c.env.DB, t.id, "reset", ADMIN_RESET_HOURS * 60 * 60 * 1000, t.email, me.id);
  return c.json({ ok: true, url: `${new URL(c.req.url).origin}/reset?token=${token}`, hours: ADMIN_RESET_HOURS });
});

// ---- Date of birth: clear it (and any under-age lock) so the player is asked again on their next visit ----
// Full admins only. For a player who typed the wrong date, or got locked out by mistake.
admin.post("/users/:id/birth-date/clear", async (c) => {
  const t = await target(c, "changed");
  if (t instanceof Response) return t;
  await c.env.DB.prepare("UPDATE users SET birth_date = NULL, under_age_at = NULL WHERE id = ?").bind(t.id).run();
  return c.json({ ok: true });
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

// ---- Reported messages ----
// Open reports, one entry per reported message, with a few messages before it for context.
admin.get("/reports", async (c) => {
  const db = c.env.DB;
  const rows = (
    await db
      .prepare(
        `SELECT r.message_id, MIN(r.created_at) AS first_reported_at, COUNT(*) AS report_count,
                json_group_array(json_object('reporter', ru.username, 'reason', r.reason, 'at', r.created_at)) AS reports,
                msg.body, msg.created_at, msg.deleted_at, msg.conversation_id, su.id AS sender_id, su.username AS sender,
                su.banned_until AS sender_banned_until, cv.kind
           FROM message_reports r
           JOIN messages msg ON msg.id = r.message_id
           JOIN users su ON su.id = msg.sender_id
           JOIN users ru ON ru.id = r.reporter_id
           JOIN conversations cv ON cv.id = msg.conversation_id
          WHERE r.resolved_at IS NULL
          GROUP BY r.message_id
          ORDER BY first_reported_at
          LIMIT 100`,
      )
      .all<{
        message_id: number; first_reported_at: number; report_count: number; reports: string; body: string; created_at: number;
        deleted_at: number | null; conversation_id: number; sender_id: number; sender: string; sender_banned_until: number | null; kind: string;
      }>()
  ).results;
  const out = [];
  for (const r of rows) {
    const context = (
      await db
        .prepare(
          `SELECT * FROM (SELECT u.username, msg.body, msg.created_at, msg.deleted_at FROM messages msg JOIN users u ON u.id = msg.sender_id
             WHERE msg.conversation_id = ? AND msg.created_at < ? ORDER BY msg.created_at DESC LIMIT 5) ORDER BY created_at`,
        )
        .bind(r.conversation_id, r.created_at)
        .all<{ username: string; body: string; created_at: number; deleted_at: number | null }>()
    ).results.map((m) => ({ username: m.username, body: m.deleted_at ? null : m.body, created_at: m.created_at }));
    out.push({
      message_id: r.message_id,
      kind: r.kind,
      body: r.body,
      deleted: !!r.deleted_at,
      sent_at: r.created_at,
      sender: { id: r.sender_id, username: r.sender, banned: !!r.sender_banned_until && r.sender_banned_until > Date.now() },
      reports: JSON.parse(r.reports),
      context,
    });
  }
  return c.json({ reports: out });
});

// Settle every open report on a message: dismiss them, or delete the message.
admin.post("/reports/:messageId", async (c) => {
  const me = c.get("user")!;
  const db = c.env.DB;
  const messageId = Number(c.req.param("messageId"));
  const action = String((await readJson(c)).action ?? "");
  if (action !== "dismiss" && action !== "delete") return fail(c, 400, "Choose dismiss or delete.");
  const now = Date.now();
  const r = await db
    .prepare("UPDATE message_reports SET resolved_at = ?, resolved_by = ?, outcome = ? WHERE message_id = ? AND resolved_at IS NULL")
    .bind(now, me.id, action === "delete" ? "deleted" : "dismissed", messageId)
    .run();
  if (!r.meta.changes) return fail(c, 404, "That report has already been handled.");
  if (action === "delete") await db.prepare("UPDATE messages SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").bind(now, messageId).run();
  return c.json({ ok: true });
});

// ---- CDL rules shown in the "CDL Rules" pop-up ----
admin.route("/", adminRules);
