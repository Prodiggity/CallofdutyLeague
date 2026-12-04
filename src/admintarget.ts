import type { Context } from "hono";
import { decodePerms } from "./perms";
import type { AppEnv } from "./types";
import { fail } from "./util";

export interface Target {
  id: number;
  username: string;
  email: string;
  is_admin: number;
  is_owner: number;
  permissions: string | null;
}

/** Loads the player in the URL and stops admins acting on the owner or themselves. */
export async function target(c: Context<AppEnv>, action: string): Promise<Target | Response> {
  const id = Number(c.req.param("id"));
  const t = Number.isInteger(id)
    ? await c.env.DB.prepare(
        "SELECT u.id, u.username, u.email, u.is_admin, u.is_owner, r.permissions FROM users u LEFT JOIN staff_roles r ON r.id = u.staff_role_id WHERE u.id = ?",
      )
        .bind(id)
        .first<Target>()
    : null;
  if (!t) return fail(c, 404, "Player not found.");
  if (t.is_owner) return fail(c, 403, `The site owner can't be ${action}.`);
  const me = c.get("user")!;
  if (t.id === me.id) return fail(c, 400, `You can't do that to your own account.`);
  // Staff with some admin powers can't act on admins or on other staff who have admin powers.
  if (!me.is_admin && (t.is_admin || decodePerms(t.permissions).length))
    return fail(c, 403, "Only admins can do that to an admin or a staff member with admin powers.");
  return t;
}

/** Staff (not full admins) can't change their own account, the owner, admins or other staff with admin powers. */
export async function staffTargetCheck(c: Context<AppEnv>): Promise<Response | null> {
  if (c.get("user")!.is_admin) return null;
  const t = await target(c, "changed");
  return t instanceof Response ? t : null;
}

