import { Hono } from "hono";
import { isBanned } from "./auth";
import { staffTargetCheck } from "./admintarget";
import { applyAlert, applyDiscordSettings } from "./applydiscord";
import { notifyStaff } from "./perms";
import { notifyAdmins } from "./sitepages";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// The Apply page (linked from the footer). Tabs: Staff, Host, Partner, Caster and Sponsor.
// - Only the site owner turns each kind on or off and makes the Staff roles (e.g. "Moderator").
// - Logged-in players apply for staff (picking an open role), hosting rights, partnered host or caster.
//   Sponsors use the existing "Become a sponsor" form on the Sponsors page.
// - Site admins approve or decline on the Applications tab. Staff applications are approved by the owner only.
//   Approving gives the player what they asked for, which also puts the badge on their profile:
//   their staff role's name, Host, ★ Partner or Caster.

export const APPLY_KINDS = ["staff", "host", "partner", "caster", "sponsor"] as const;
export type ApplyKind = (typeof APPLY_KINDS)[number];
const FORM_KINDS = ["staff", "host", "partner", "caster"] as const;
type FormKind = (typeof FORM_KINDS)[number];
export const MAX_ROLE_NAME = 30;
const MAX_ROLES = 30;
const MAX_TEXT = 2000;
const MAX_LINKS = 500;

const oneLine = (raw: unknown) => String(raw ?? "").replace(/\s+/g, " ").trim();
const multiLine = (raw: unknown) => String(raw ?? "").replace(/\r\n?/g, "\n").trim();

async function options(db: D1Database) {
  const rows = (await db.prepare("SELECT kind, enabled FROM apply_options").all<{ kind: ApplyKind; enabled: number }>()).results;
  const out = Object.fromEntries(APPLY_KINDS.map((k) => [k, true])) as Record<ApplyKind, boolean>;
  for (const r of rows) out[r.kind] = !!r.enabled;
  return out;
}

async function roles(db: D1Database) {
  return (
    await db
      .prepare(
        `SELECT r.id, r.name, r.open, (SELECT COUNT(*) FROM users u WHERE u.staff_role_id = r.id) AS members
           FROM staff_roles r ORDER BY r.position, r.id`,
      )
      .all<{ id: number; name: string; open: number; members: number }>()
  ).results.map((r) => ({ ...r, open: !!r.open }));
}

// ---- Public ----
export const apply = new Hono<AppEnv>();

/** What the Apply page shows: which kinds are on, the open staff roles, and (logged in) your own status. */
apply.get("/apply", async (c) => {
  const db = c.env.DB;
  const me = c.get("user");
  const [opts, allRoles] = await Promise.all([options(db), roles(db)]);
  let mine: unknown[] = [];
  let status: Record<string, unknown> | null = null;
  if (me) {
    const [apps, row] = await Promise.all([
      db
        .prepare(
          `SELECT a.kind, a.leagues, a.tournaments, a.created_at, r.name AS role
             FROM applications a LEFT JOIN staff_roles r ON r.id = a.role_id WHERE a.user_id = ?`,
        )
        .bind(me.id)
        .all(),
      db
        .prepare(
          `SELECT u.is_caster, u.can_host_leagues, u.can_host_tournaments, r.name AS staff_role
             FROM users u LEFT JOIN staff_roles r ON r.id = u.staff_role_id WHERE u.id = ?`,
        )
        .bind(me.id)
        .first<{ is_caster: number; can_host_leagues: number; can_host_tournaments: number; staff_role: string | null }>(),
    ]);
    mine = apps.results;
    status = {
      staff_role: row?.staff_role ?? null,
      caster: !!row?.is_caster,
      partner: me.is_partner,
      admin: me.is_admin,
      owner: me.is_owner,
      // Hosting rights they already have (admins and partners can host both).
      host_leagues: me.is_admin || me.is_partner || !!row?.can_host_leagues,
      host_tournaments: me.is_admin || me.is_partner || !!row?.can_host_tournaments,
      banned: isBanned(me.banned_until),
    };
  }
  c.header("Cache-Control", "no-store");
  return c.json({
    options: opts,
    // Everyone sees the open roles; the owner also gets the closed ones (for the Edit tab).
    roles: me?.is_owner ? allRoles : allRoles.filter((r) => r.open).map(({ id, name }) => ({ id, name })),
    mine,
    me: status,
  });
});

apply.post("/applications", async (c) => {
  const me = c.get("user");
  if (!me) return fail(c, 401, "Log in to apply.");
  if (isBanned(me.banned_until)) return fail(c, 403, "Banned players can't apply.");
  const db = c.env.DB;
  const body = await readJson(c);
  const kind = FORM_KINDS.find((k) => k === body.kind) as FormKind | undefined;
  if (!kind) return fail(c, 400, "Choose what you're applying for.");
  if (!(await options(db))[kind]) return fail(c, 400, "We aren't taking these applications right now.");

  let roleId: number | null = null;
  let roleName = "";
  let leagues = false;
  let tournaments = false;
  const user = await db
    .prepare("SELECT is_caster, staff_role_id, can_host_leagues, can_host_tournaments FROM users WHERE id = ?")
    .bind(me.id)
    .first<{ is_caster: number; staff_role_id: number | null; can_host_leagues: number; can_host_tournaments: number }>();
  if (kind === "staff") {
    const role = await db
      .prepare("SELECT id, name FROM staff_roles WHERE id = ? AND open = 1")
      .bind(Number(body.role_id) || 0)
      .first<{ id: number; name: string }>();
    if (!role) return fail(c, 400, "Choose the staff role you're applying for.");
    if (user?.staff_role_id === role.id) return fail(c, 400, `You're already ${role.name}.`);
    roleId = role.id;
    roleName = role.name;
  } else if (kind === "host") {
    if (me.is_admin || me.is_partner) return fail(c, 400, "You can already host leagues and tournaments.");
    leagues = body.leagues === true && !user?.can_host_leagues;
    tournaments = body.tournaments === true && !user?.can_host_tournaments;
    if (body.leagues !== true && body.tournaments !== true) return fail(c, 400, "Choose leagues, tournaments or both.");
    if (!leagues && !tournaments) return fail(c, 400, "You can already host those.");
  } else if (kind === "partner") {
    if (me.is_partner) return fail(c, 400, "You're already a partnered host.");
  } else if (user?.is_caster) {
    return fail(c, 400, "You're already a caster.");
  }

  const about = multiLine(body.about);
  if (!about) return fail(c, 400, "Tell us a bit about yourself.");
  if (about.length > MAX_TEXT) return fail(c, 400, `Please keep it to ${MAX_TEXT.toLocaleString()} characters.`);
  const links = multiLine(body.links);
  if (links.length > MAX_LINKS) return fail(c, 400, `Links can be at most ${MAX_LINKS} characters.`);
  const discord = oneLine(body.discord).slice(0, 40);
  const now = Date.now();
  const what =
    kind === "staff"
      ? `join the staff as ${roleName}`
      : kind === "host"
        ? `host ${[leagues && "leagues", tournaments && "tournaments"].filter(Boolean).join(" and ")}`
        : kind === "partner"
          ? "become a partnered host"
          : "become a caster";
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO applications (user_id, kind, role_id, leagues, tournaments, about, links, discord, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(me.id, kind, roleId, leagues ? 1 : 0, tournaments ? 1 : 0, about, links, discord, now),
      // Staff applications are answered by the owner, so only admins hear about them; the rest also go to staff who answer applications.
      kind === "staff"
        ? notifyAdmins(db, `${me.username} applied to ${what}.`, `/apply?tab=applications`, now)
        : notifyStaff(db, "applications", `${me.username} applied to ${what}.`, `/apply?tab=applications`, now),
      // And a Discord post in that type's channel, if the owner set one up (Edit tab).
      applyAlert(db, kind, {
        who: me.username,
        username: me.username,
        detail: kind === "staff" ? roleName : kind === "host" ? [leagues && "Leagues", tournaments && "Tournaments"].filter(Boolean).join(" and ") : "",
        about,
        links,
        discord,
      }),
    ]);
  } catch (e) {
    if (String(e).includes("UNIQUE")) return fail(c, 409, "You already have an application like this waiting for an answer.");
    throw e;
  }
  return c.json({ ok: true });
});

/** Take back your own waiting application. */
apply.delete("/applications/mine/:kind{staff|host|partner|caster}", async (c) => {
  const me = c.get("user");
  if (!me) return fail(c, 401, "Log in first.");
  await c.env.DB.prepare("DELETE FROM applications WHERE user_id = ? AND kind = ?").bind(me.id, c.req.param("kind")).run();
  return c.json({ ok: true });
});

// ---- Site admins (mounted under /api/admin, which already checks for admins) ----
export const adminApply = new Hono<AppEnv>();

adminApply.get("/applications", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT a.id, a.kind, a.role_id, r.name AS role, a.leagues, a.tournaments, a.about, a.links, a.discord, a.created_at,
            u.id AS user_id, u.username, u.ign, u.is_partner, u.is_caster, u.banned_until, cur.name AS current_role,
            (SELECT COUNT(*) FROM events e WHERE e.organizer_id = u.id) AS event_count
       FROM applications a
       JOIN users u ON u.id = a.user_id
       LEFT JOIN staff_roles r ON r.id = a.role_id
       LEFT JOIN staff_roles cur ON cur.id = u.staff_role_id
      ORDER BY a.created_at`,
  ).all<{ banned_until: number | null }>();
  c.header("Cache-Control", "no-store");
  return c.json({ applications: rows.results.map(({ banned_until, ...r }) => ({ ...r, banned: isBanned(banned_until) })) });
});

type App = { id: number; user_id: number; kind: FormKind; role_id: number | null; role: string | null; leagues: number; tournaments: number };
const KIND_NAMES: Record<FormKind, string> = { staff: "staff", host: "host", partner: "partner", caster: "caster" };

async function loadApp(db: D1Database, id: number) {
  return db
    .prepare(
      `SELECT a.id, a.user_id, a.kind, a.role_id, r.name AS role, a.leagues, a.tournaments
         FROM applications a LEFT JOIN staff_roles r ON r.id = a.role_id WHERE a.id = ?`,
    )
    .bind(id)
    .first<App>();
}

/** Approve: gives the player what they applied for, notifies them and removes the application. */
adminApply.post("/applications/:id{[0-9]+}/approve", async (c) => {
  const me = c.get("user")!;
  const db = c.env.DB;
  const app = await loadApp(db, Number(c.req.param("id")));
  if (!app) return fail(c, 404, "That application is gone. Reload the page.");
  if (app.kind === "staff" && !me.is_owner) return fail(c, 403, "Only the site owner can approve staff applications.");
  if (app.kind === "staff" && !app.role_id) return fail(c, 400, "That staff role was removed. Decline the application instead.");
  const what = [app.leagues && "leagues", app.tournaments && "tournaments"].filter(Boolean).join(" and ");
  const grant = {
    staff: db.prepare("UPDATE users SET staff_role_id = ? WHERE id = ?").bind(app.role_id, app.user_id),
    host: db
      .prepare("UPDATE users SET can_host_leagues = MAX(can_host_leagues, ?), can_host_tournaments = MAX(can_host_tournaments, ?) WHERE id = ?")
      .bind(app.leagues ? 1 : 0, app.tournaments ? 1 : 0, app.user_id),
    partner: db.prepare("UPDATE users SET is_partner = 1 WHERE id = ?").bind(app.user_id),
    caster: db.prepare("UPDATE users SET is_caster = 1 WHERE id = ?").bind(app.user_id),
  }[app.kind];
  const message = {
    staff: `Your staff application was approved! You're now ${app.role} and your profile shows a ${app.role} badge.`,
    host: `Your host application was approved! You can now host ${what}, and your profile shows a Host badge.`,
    partner:
      "Your partner application was approved! You're now a partnered host: you can host leagues and tournaments, your profile shows a Partner badge, and your events are listed first.",
    caster: "Your caster application was approved! Your profile now shows a Caster badge.",
  }[app.kind];
  const link = app.kind === "partner" || (app.kind === "host" && app.leagues) ? "/leagues?tab=create" : app.kind === "host" ? "/tournaments?tab=create" : "/player";
  await db.batch([
    grant,
    db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)").bind(app.user_id, message, link, Date.now()),
    db.prepare("DELETE FROM applications WHERE id = ?").bind(app.id),
  ]);
  return c.json({ ok: true });
});

/** Decline: notifies the player (with the admin's note, if any) and removes the application. */
adminApply.post("/applications/:id{[0-9]+}/decline", async (c) => {
  const me = c.get("user")!;
  const db = c.env.DB;
  const note = oneLine((await readJson(c)).note).slice(0, 300);
  const app = await loadApp(db, Number(c.req.param("id")));
  if (!app) return fail(c, 404, "That application is gone. Reload the page.");
  if (app.kind === "staff" && !me.is_owner) return fail(c, 403, "Only the site owner can answer staff applications.");
  const message = `Your ${KIND_NAMES[app.kind]} application wasn't approved this time.${note ? ` Note from the admins: ${note}` : ""}`;
  await db.batch([
    db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, '/apply', ?)").bind(app.user_id, message, Date.now()),
    db.prepare("DELETE FROM applications WHERE id = ?").bind(app.id),
  ]);
  return c.json({ ok: true });
});

/** Caster badge on or off (Admin page, Manage panel). */
adminApply.post("/users/:id{[0-9]+}/caster", async (c) => {
  const blocked = await staffTargetCheck(c);
  if (blocked) return blocked;
  const on = (await readJson(c)).is_caster === true;
  const id = Number(c.req.param("id"));
  const db = c.env.DB;
  const r = await db.prepare("UPDATE users SET is_caster = ? WHERE id = ? AND is_caster != ?").bind(on ? 1 : 0, id, on ? 1 : 0).run();
  if (r.meta.changes)
    await db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, '/player', ?)")
      .bind(id, on ? "You're now a caster. Your profile shows a Caster badge." : "You're no longer listed as a caster.", Date.now())
      .run();
  return c.json({ ok: true, is_caster: on });
});

// ---- Site owner only ----
adminApply.use("/apply-settings/*", async (c, next) => {
  if (!c.get("user")?.is_owner) return fail(c, 403, "Only the site owner can change this.");
  await next();
});

// Discord posts for new applications, one channel per type (GET/PUT/DELETE /apply-settings/discord, PUT .../routes).
adminApply.route("/apply-settings", applyDiscordSettings);

/** Turn a kind of application on or off: { kind, enabled }. */
adminApply.put("/apply-settings/options", async (c) => {
  const body = await readJson(c);
  const kind = APPLY_KINDS.find((k) => k === body.kind);
  if (!kind) return fail(c, 400, "Unknown application type.");
  await c.env.DB.prepare("INSERT INTO apply_options (kind, enabled) VALUES (?, ?) ON CONFLICT (kind) DO UPDATE SET enabled = excluded.enabled")
    .bind(kind, body.enabled === true ? 1 : 0)
    .run();
  return c.json({ ok: true });
});

function roleName(raw: unknown) {
  const name = oneLine(raw);
  if (!name) return { error: "Enter the role's name." };
  if (name.length > MAX_ROLE_NAME) return { error: `Role names can be at most ${MAX_ROLE_NAME} characters.` };
  return { name };
}

adminApply.post("/apply-settings/roles", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const n = roleName(body.name);
  if ("error" in n) return fail(c, 400, n.error!);
  const count = await db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS last FROM staff_roles").first<{ n: number; last: number }>();
  if ((count?.n ?? 0) >= MAX_ROLES) return fail(c, 400, `You can have up to ${MAX_ROLES} staff roles.`);
  try {
    await db
      .prepare("INSERT INTO staff_roles (name, open, position, created_at) VALUES (?, ?, ?, ?)")
      .bind(n.name, body.open === false ? 0 : 1, (count?.last ?? 0) + 1, Date.now())
      .run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) return fail(c, 409, "There's already a role with that name.");
    throw e;
  }
  return c.json({ ok: true });
});

/** Rename a role and/or open or close it for applications: { name?, open? }. */
adminApply.put("/apply-settings/roles/:id{[0-9]+}", async (c) => {
  const db = c.env.DB;
  const id = Number(c.req.param("id"));
  const body = await readJson(c);
  const role = await db.prepare("SELECT name, open FROM staff_roles WHERE id = ?").bind(id).first<{ name: string; open: number }>();
  if (!role) return fail(c, 404, "That role is gone. Reload the page.");
  let name = role.name;
  if (body.name !== undefined) {
    const n = roleName(body.name);
    if ("error" in n) return fail(c, 400, n.error!);
    name = n.name;
  }
  const open = body.open === undefined ? role.open : body.open === true ? 1 : 0;
  try {
    await db.prepare("UPDATE staff_roles SET name = ?, open = ? WHERE id = ?").bind(name, open, id).run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) return fail(c, 409, "There's already a role with that name.");
    throw e;
  }
  return c.json({ ok: true });
});

/** Remove a role: staff with it lose the badge, and waiting applications for it are removed. */
adminApply.delete("/apply-settings/roles/:id{[0-9]+}", async (c) => {
  const db = c.env.DB;
  const id = Number(c.req.param("id"));
  const role = await db.prepare("SELECT name FROM staff_roles WHERE id = ?").bind(id).first<{ name: string }>();
  if (!role) return fail(c, 404, "That role is gone. Reload the page.");
  const [, , , res] = await db.batch([
    // Tell everyone who had it (their badge and any admin powers from it go with it).
    db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) SELECT id, ?, '/dashboard', ? FROM users WHERE staff_role_id = ?")
      .bind(`The ${role.name} staff role was removed, so you no longer have its badge or any admin powers that came with it.`, Date.now(), id),
    db.prepare("UPDATE users SET staff_role_id = NULL WHERE staff_role_id = ?").bind(id),
    db.prepare("DELETE FROM applications WHERE role_id = ?").bind(id),
    db.prepare("DELETE FROM staff_roles WHERE id = ?").bind(id),
  ]);
  if (!res.meta.changes) return fail(c, 404, "That role is gone. Reload the page.");
  return c.json({ ok: true });
});

/** Move a role up or down the list: { ids: [...] } in the new order. */
adminApply.put("/apply-settings/roles-order", async (c) => {
  const db = c.env.DB;
  const body = await readJson(c);
  const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
  const current = (await db.prepare("SELECT id FROM staff_roles").all<{ id: number }>()).results.map((r) => r.id);
  const same = ids.length === current.length && new Set(ids).size === ids.length && ids.every((id) => current.includes(id));
  if (!same) return fail(c, 409, "The roles changed. Reload the page and try again.");
  if (ids.length) await db.batch(ids.map((id, i) => db.prepare("UPDATE staff_roles SET position = ? WHERE id = ?").bind(i + 1, id)));
  return c.json({ ok: true });
});

/** Give a player a staff role, or take it away ({ role_id: null }). Owner only (Admin page, Manage panel). */
adminApply.post("/apply-settings/users/:id{[0-9]+}/staff", async (c) => {
  const db = c.env.DB;
  const id = Number(c.req.param("id"));
  const raw = (await readJson(c)).role_id;
  let role: { id: number; name: string } | null = null;
  if (raw !== null && raw !== undefined && raw !== "") {
    role = await db.prepare("SELECT id, name FROM staff_roles WHERE id = ?").bind(Number(raw) || 0).first<{ id: number; name: string }>();
    if (!role) return fail(c, 400, "That role is gone. Reload the page.");
  }
  const r = await db
    .prepare("UPDATE users SET staff_role_id = ? WHERE id = ? AND staff_role_id IS NOT ?")
    .bind(role?.id ?? null, id, role?.id ?? null)
    .run();
  if (r.meta.changes)
    await db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, '/player', ?)")
      .bind(id, role ? `You're now ${role.name} on the site staff. Your profile shows a ${role.name} badge.` : "You're no longer on the site staff.", Date.now())
      .run();
  return c.json({ ok: true });
});
