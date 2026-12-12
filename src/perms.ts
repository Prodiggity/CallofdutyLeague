import type { User } from "./types";

// Admin permissions that the site owner can give to a Staff role (e.g. "Moderator") on the Admin
// page's Permissions tab. Full admins (users.is_admin) and the owner always have every permission;
// staff only have the ones ticked for their role. Every admin route checks these on the server.

export const PERMISSIONS = [
  { key: "ban", group: "Players", label: "Ban players for a set time", hint: "Timed bans (1 day up to 10 years) and lifting timed bans." },
  { key: "permaban", group: "Players", label: "Ban players permanently", hint: "Permanent bans and lifting them." },
  { key: "reports", group: "Players", label: "Handle reported messages", hint: "See reported messages, delete them or dismiss the report." },
  { key: "delete_users", group: "Players", label: "Delete players", hint: "Delete a player's account for good." },
  { key: "email_bans", group: "Players", label: "Ban emails", hint: "See players' emails, ban emails from signing up and undo email bans." },
  { key: "reset_links", group: "Players", label: "Make password reset links", hint: "For players who are locked out of their account." },
  { key: "hosting", group: "Hosting", label: "Give hosting rights", hint: "The \"Can host: Leagues / Tournaments\" boxes." },
  { key: "partners", group: "Hosting", label: "Make partnered hosts", hint: "Give or take away Partner status and badge." },
  { key: "casters", group: "Hosting", label: "Give the Caster badge", hint: "Switch Caster on or off for a player." },
  { key: "applications", group: "Hosting", label: "Answer applications", hint: "Approve or decline Host, Partner and Caster applications (staff applications stay owner only)." },
  { key: "events", group: "Hosting", label: "Manage any league or tournament", hint: "Host tools on every event and series, like the event's host." },
  { key: "contact", group: "Site", label: "Read Contact Us messages", hint: "The Contact page's Messages tab." },
  { key: "about", group: "Site", label: "Edit the About, Privacy and Terms pages", hint: "The Edit tab on the About, Privacy Policy and Terms of Service pages." },
  { key: "rules", group: "Site", label: "Edit the CDL rules", hint: "The text in the CDL Rules pop-up." },
  { key: "sponsors", group: "Site", label: "Manage sponsors", hint: "Add, edit, reorder and remove sponsors, and answer sponsor applications." },
  { key: "banners", group: "Site", label: "Manage home page banners", hint: "Add, change, reorder and remove the picture banners beside the home page." },
  { key: "site_menu", group: "Site", label: "Set the league tab in the top menu", hint: "" },
  { key: "twitch", group: "Site", label: "Pick the featured Twitch stream", hint: "" },
  { key: "site_discord", group: "Site", label: "Set up the site's Discord posts", hint: "The channels for new scrims, free agents and sponsors in the site's Discord server, and the pinned sponsor list." },
  { key: "eights", group: "Site", label: "Run 8s and Ranked", hint: "Settle disputed 8s and Ranked scores, cancel matches, clear penalties, open or close the queues and set their Discord channels." },
] as const;

export type Perm = (typeof PERMISSIONS)[number]["key"];
export const PERM_KEYS: Perm[] = PERMISSIONS.map((p) => p.key);

/** Permissions that use the players list on the Admin page. */
export const PLAYER_PERMS: Perm[] = ["ban", "permaban", "delete_users", "email_bans", "reset_links", "hosting", "partners", "casters"];

/** Stored as ",ban,reports," so SQL can test one with instr(). */
export function encodePerms(list: unknown): string {
  const wanted = new Set(Array.isArray(list) ? list.map(String) : []);
  const keys = PERM_KEYS.filter((k) => wanted.has(k));
  return keys.length ? `,${keys.join(",")},` : "";
}

export function decodePerms(raw: string | null | undefined): Perm[] {
  const have = new Set(String(raw ?? "").split(","));
  return PERM_KEYS.filter((k) => have.has(k));
}

/** Full admins and the owner can do everything; staff only what their role allows. */
export function can(user: Pick<User, "is_admin" | "is_owner" | "perms"> | null | undefined, perm: Perm): boolean {
  return !!user && (user.is_admin || user.is_owner || user.perms.includes(perm));
}

export function canAny(user: Pick<User, "is_admin" | "is_owner" | "perms"> | null | undefined, perms: Perm[]): boolean {
  return perms.some((p) => can(user, p));
}

/** True for full admins and for staff with at least one admin permission (they see the Admin page). */
export function hasAdminAccess(user: Pick<User, "is_admin" | "is_owner" | "perms"> | null | undefined): boolean {
  return !!user && (user.is_admin || user.is_owner || user.perms.length > 0);
}

/**
 * SQL for "this user has the permission", for a query that joins users AS u and staff_roles AS r
 * (LEFT JOIN staff_roles r ON r.id = u.staff_role_id). Bind the permission key once.
 */
export const HAS_PERM_SQL = "(u.is_admin = 1 OR u.is_owner = 1 OR instr(COALESCE(r.permissions, ''), ',' || ? || ',') > 0)";

/** Dashboard notification for everyone who can act on it: full admins plus staff with the permission. */
export function notifyStaff(db: D1Database, perm: Perm, message: string, link: string, now: number) {
  return db
    .prepare(
      `INSERT INTO notifications (user_id, message, link, created_at)
       SELECT u.id, ?, ?, ? FROM users u LEFT JOIN staff_roles r ON r.id = u.staff_role_id WHERE ${HAS_PERM_SQL}`,
    )
    .bind(message, link, now, perm);
}
