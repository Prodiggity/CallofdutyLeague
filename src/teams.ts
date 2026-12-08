import { isAdult } from "./age";
import { maybeCheckSelf } from "./achievements";
import { PERM_KEYS, hasAdminAccess } from "./perms";
import { Hono } from "hono";
import type { Context } from "hono";
import { alertSummary, userAlert } from "./discord";
import { nextUsernameChange, USERNAME_CHANGE_DAYS, REQUIRE_ACTIVISION_ID } from "./auth";
import { emailEnabled } from "./email";
import { randomToken } from "./crypto";
import { unreadCount } from "./notifications";
import { unreadMessages } from "./messages";
import { incomingRequests } from "./friends";
import { activeEventsForTeam, matchesToReport } from "./events";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

/** Largest number of players on a team (active roster plus everyone else). */
export const MAX_TEAM_SIZE = 10;
/** Active roster: starters plus up to this many substitutes. */
export const STARTERS = 4;
export const MAX_SUBS = 2;

const TEAM_NAME_RE = /^[A-Za-z0-9 _.'-]{3,30}$/;
const TEAM_TAG_RE = /^[A-Za-z0-9]{2,5}$/;

interface TeamRow {
  id: number;
  name: string;
  tag: string;
  owner_id: number;
  captain_id: number;
  coach_id: number | null;
  logo_at: number | null;
  join_code: string;
  created_at: number;
  discord_webhook: string | null;
  discord_routes: string | null;
}

export const teams = new Hono<AppEnv>();

function newJoinCode() {
  return randomToken(9); // 12 URL-safe characters
}

function idParam(c: Context<AppEnv>, name: string): number | null {
  const n = Number(c.req.param(name));
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function getTeam(c: Context<AppEnv>, teamId: number) {
  return c.env.DB.prepare("SELECT * FROM teams WHERE id = ? AND solo_user_id IS NULL").bind(teamId).first<TeamRow>();
}

async function memberCount(c: Context<AppEnv>, teamId: number) {
  const r = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM team_members WHERE team_id = ?")
    .bind(teamId)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

async function isMember(c: Context<AppEnv>, teamId: number, userId: number) {
  const r = await c.env.DB.prepare("SELECT 1 AS x FROM team_members WHERE team_id = ? AND user_id = ?")
    .bind(teamId, userId)
    .first();
  return !!r;
}

/** Adds a player to a team and closes any open invite they had for it. */
async function addMember(c: Context<AppEnv>, teamId: number, userId: number) {
  const db = c.env.DB;
  const now = Date.now();
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO team_members (team_id, user_id, joined_at) VALUES (?, ?, ?)").bind(teamId, userId, now),
    db
      .prepare("UPDATE team_invites SET status = 'accepted' WHERE team_id = ? AND user_id = ? AND status = 'pending'")
      .bind(teamId, userId),
  ]);
}

// ---- Who am I: account, teams and pending invites ----
teams.get("/me", async (c) => {
  const user = c.get("user")!;
  const db = c.env.DB;
  await maybeCheckSelf(c, user.id);
  const [myTeams, invites] = await Promise.all([
    db
      .prepare(
        `SELECT t.id, t.name, t.tag, t.logo_at, t.owner_id = ? AS is_owner, t.captain_id = ? AS is_captain, t.coach_id = ? AS is_coach,
                (SELECT COUNT(*) FROM team_members m2 WHERE m2.team_id = t.id) AS member_count
           FROM team_members m JOIN teams t ON t.id = m.team_id
          WHERE m.user_id = ?
          ORDER BY t.name`,
      )
      .bind(user.id, user.id, user.id, user.id)
      .all(),
    db
      .prepare(
        `SELECT i.id, i.created_at, t.id AS team_id, t.name AS team_name, t.tag AS team_tag, u.username AS invited_by
           FROM team_invites i
           JOIN teams t ON t.id = i.team_id
           JOIN users u ON u.id = i.invited_by
          WHERE i.user_id = ? AND i.status = 'pending'
          ORDER BY i.created_at DESC`,
      )
      .bind(user.id)
      .all(),
  ]);
  return c.json({
    user: {
      ...user,
      can_host_leagues: user.is_admin || user.can_host_leagues,
      can_host_tournaments: user.is_admin || user.can_host_tournaments,
      // Admin powers: everything for full admins, otherwise what their Staff role allows.
      perms: user.is_admin || user.is_owner ? PERM_KEYS : user.perms,
      admin_access: hasAdminAccess(user),
    },
    matches_to_report: await matchesToReport(db, user.id),
    unread_notifications: await unreadCount(db, user.id),
    unread_messages: await unreadMessages(db, user.id),
    // Friend requests waiting for an answer (they count toward the number next to the username).
    friend_requests: await incomingRequests(db, user.id),
    avatar_at: (await db.prepare("SELECT avatar_at FROM users WHERE id = ?").bind(user.id).first<{ avatar_at: number | null }>())?.avatar_at ?? null,
    username_change: { every_days: USERNAME_CHANGE_DAYS, next_allowed_at: await nextUsernameChange(db, user.id) },
    // Account checks: email confirmation only applies once the site can send email (src/email.ts).
    account: { email_enabled: emailEnabled(c.env), activision_required: REQUIRE_ACTIVISION_ID },
    teams: myTeams.results.map((t) => ({ ...t, is_owner: !!t.is_owner, is_captain: !!t.is_captain, is_coach: !!t.is_coach })),
    invites: invites.results,
  });
});

// ---- Create a team ----
teams.post("/teams", async (c) => {
  const user = c.get("user")!;
  const body = await readJson(c);
  const name = String(body.name ?? "").trim().replace(/\s+/g, " ");
  const tag = String(body.tag ?? "").trim().toUpperCase();
  if (!TEAM_NAME_RE.test(name))
    return fail(c, 400, "Team name must be 3 to 30 characters (letters, numbers, spaces, and _ . ' -).");
  if (!TEAM_TAG_RE.test(tag)) return fail(c, 400, "Team tag must be 2 to 5 letters or numbers.");

  const db = c.env.DB;
  const exists = await db.prepare("SELECT 1 AS x FROM teams WHERE name = ?").bind(name).first();
  if (exists) return fail(c, 409, "A team with that name already exists.");

  // Optional players to invite straight away. All are checked before the team is created.
  const wanted = Array.isArray(body.invites) ? [...new Set(body.invites.map((u: unknown) => String(u ?? "").trim()).filter(Boolean))] : [];
  if (wanted.length > MAX_TEAM_SIZE - 1) return fail(c, 400, `Teams can have at most ${MAX_TEAM_SIZE} players, so invite at most ${MAX_TEAM_SIZE - 1}.`);
  const invitees: { id: number; username: string }[] = [];
  for (const username of wanted) {
    const t = await db.prepare("SELECT id, username FROM users WHERE username = ?").bind(username).first<{ id: number; username: string }>();
    if (!t) return fail(c, 404, `No player named "${username}" was found.`);
    if (t.id === user.id) return fail(c, 400, "You'll be on the team already, so there's no need to invite yourself.");
    if (!invitees.some((x) => x.id === t.id)) invitees.push(t);
  }

  const now = Date.now();
  let teamId: number;
  try {
    const row = await db
      .prepare("INSERT INTO teams (name, tag, owner_id, captain_id, join_code, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
      .bind(name, tag, user.id, user.id, newJoinCode(), now)
      .first<{ id: number }>();
    teamId = row!.id;
  } catch {
    return fail(c, 409, "A team with that name already exists.");
  }
  await db.batch([
    db.prepare("INSERT INTO team_members (team_id, user_id, joined_at) VALUES (?, ?, ?)").bind(teamId, user.id, now),
    ...invitees.flatMap((t) => [
      db.prepare("INSERT OR IGNORE INTO team_invites (team_id, user_id, invited_by, created_at) VALUES (?, ?, ?, ?)").bind(teamId, t.id, user.id, now),
      inviteAlert(db, t.id, user.username, name),
    ]),
  ]);
  return c.json({ team: { id: teamId, name, tag }, invited: invitees.map((t) => t.username) }, 201);
});

// ---- View a team ----
teams.get("/teams/:id", async (c) => {
  const user = c.get("user")!;
  const teamId = idParam(c, "id");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team) return fail(c, 404, "Team not found.");

  const db = c.env.DB;
  const members = await db
    .prepare(
      `SELECT u.id, u.username, u.ign, u.avatar_at, m.joined_at, m.roster_role
         FROM team_members m JOIN users u ON u.id = m.user_id
        WHERE m.team_id = ?
        ORDER BY CASE m.roster_role WHEN 'starter' THEN 0 WHEN 'sub' THEN 1 ELSE 2 END, m.joined_at`,
    )
    .bind(team.id)
    .all<{ id: number; username: string; ign: string | null; avatar_at: number | null; joined_at: number; roster_role: string | null }>();
  const isOwner = team.owner_id === user.id;
  const amMember = members.results.some((m) => m.id === user.id);

  let pendingInvites: unknown[] = [];
  if (isOwner) {
    const r = await db
      .prepare(
        `SELECT i.id, u.username, i.created_at FROM team_invites i JOIN users u ON u.id = i.user_id
          WHERE i.team_id = ? AND i.status = 'pending' ORDER BY i.created_at DESC`,
      )
      .bind(team.id)
      .all();
    pendingInvites = r.results;
  }

  return c.json({
    team: {
      id: team.id,
      name: team.name,
      tag: team.tag,
      created_at: team.created_at,
      logo_at: team.logo_at,
      owner_id: team.owner_id,
      captain_id: team.captain_id,
      coach_id: team.coach_id,
      max_size: MAX_TEAM_SIZE,
      starters: STARTERS,
      max_subs: MAX_SUBS,
      // Only the owner sees the join code, so only they can hand out the share link.
      join_code: isOwner ? team.join_code : undefined,
      // Only the owner sees whether Discord alerts are set up (never the webhook itself).
      discord: isOwner ? alertSummary("team", team.discord_webhook, team.discord_routes) : undefined,
    },
    members: members.results.map((m) => ({
      ...m,
      is_owner: m.id === team.owner_id,
      is_captain: m.id === team.captain_id,
      is_coach: m.id === team.coach_id,
    })),
    pending_invites: pendingInvites,
    viewer: { is_owner: isOwner, is_captain: team.captain_id === user.id, is_member: amMember },
  });
});

/** Loads the team in the URL and checks the logged-in player owns it. */
async function ownedTeam(c: Context<AppEnv>, action: string): Promise<TeamRow | Response> {
  const teamId = idParam(c, "id");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team) return fail(c, 404, "Team not found.");
  if (team.owner_id !== c.get("user")!.id) return fail(c, 403, `Only the team owner can ${action}.`);
  return team;
}

/** When a player leaves: the captain title goes back to the owner, and the coach title is cleared. */
function clearTitles(db: D1Database, team: TeamRow, userId: number) {
  const out: D1PreparedStatement[] = [];
  if (team.captain_id === userId) out.push(db.prepare("UPDATE teams SET captain_id = owner_id WHERE id = ?").bind(team.id));
  if (team.coach_id === userId) out.push(db.prepare("UPDATE teams SET coach_id = NULL WHERE id = ?").bind(team.id));
  return out;
}

/** Team invites aren't site notifications (they have their own list), so linked players get a Discord DM for them here. */
function inviteAlert(db: D1Database, userId: number, from: string, teamName: string) {
  return userAlert(db, userId, `${from} invited you to join ${teamName}. Accept or decline on your dashboard.`, "/dashboard");
}

// ---- Owner invites a player by username ----
teams.post("/teams/:id/invites", async (c) => {
  const user = c.get("user")!;
  const team = await ownedTeam(c, "invite players");
  if (team instanceof Response) return team;

  const body = await readJson(c);
  const username = String(body.username ?? "").trim();
  if (!username) return fail(c, 400, "Enter the username of the player to invite.");

  const db = c.env.DB;
  const target = await db.prepare("SELECT id, username FROM users WHERE username = ?").bind(username).first<{ id: number; username: string }>();
  if (!target) return fail(c, 404, `No player named "${username}" was found.`);
  if (await isMember(c, team.id, target.id)) return fail(c, 409, `${target.username} is already on this team.`);
  if ((await memberCount(c, team.id)) >= MAX_TEAM_SIZE) return fail(c, 409, `Teams can have at most ${MAX_TEAM_SIZE} players.`);

  try {
    const row = await db
      .prepare("INSERT INTO team_invites (team_id, user_id, invited_by, created_at) VALUES (?, ?, ?, ?) RETURNING id")
      .bind(team.id, target.id, user.id, Date.now())
      .first<{ id: number }>();
    await inviteAlert(db, target.id, user.username, team.name).run();
    return c.json({ invite: { id: row!.id, username: target.username } }, 201);
  } catch {
    return fail(c, 409, `${target.username} already has an invite to this team.`);
  }
});

// ---- Owner cancels an invite ----
teams.delete("/teams/:id/invites/:inviteId", async (c) => {
  const team = await ownedTeam(c, "cancel invites");
  if (team instanceof Response) return team;
  const inviteId = idParam(c, "inviteId");
  if (!inviteId) return fail(c, 404, "Invite not found.");
  const r = await c.env.DB.prepare(
    "UPDATE team_invites SET status = 'cancelled' WHERE id = ? AND team_id = ? AND status = 'pending'",
  )
    .bind(inviteId, team.id)
    .run();
  if (!r.meta.changes) return fail(c, 404, "Invite not found.");
  return c.json({ ok: true });
});

// ---- Invited player accepts or declines ----
teams.post("/invites/:id/:action{accept|decline}", async (c) => {
  const user = c.get("user")!;
  const inviteId = idParam(c, "id");
  const action = c.req.param("action");
  const invite = inviteId
    ? await c.env.DB.prepare("SELECT id, team_id FROM team_invites WHERE id = ? AND user_id = ? AND status = 'pending'")
        .bind(inviteId, user.id)
        .first<{ id: number; team_id: number }>()
    : null;
  if (!invite) return fail(c, 404, "That invite is no longer open.");

  if (action === "decline") {
    await c.env.DB.prepare("UPDATE team_invites SET status = 'declined' WHERE id = ?").bind(invite.id).run();
    return c.json({ ok: true });
  }
  if ((await memberCount(c, invite.team_id)) >= MAX_TEAM_SIZE) return fail(c, 409, "That team is already full.");
  await addMember(c, invite.team_id, user.id);
  return c.json({ ok: true, team_id: invite.team_id });
});

// ---- Owner removes a player ----
teams.delete("/teams/:id/members/:userId", async (c) => {
  const user = c.get("user")!;
  const team = await ownedTeam(c, "remove players");
  if (team instanceof Response) return team;
  const targetId = idParam(c, "userId");
  if (!targetId) return fail(c, 404, "Player not found on this team.");
  if (targetId === user.id) return fail(c, 400, "Owners can't remove themselves. Hand the team to someone else first, or disband it.");
  const db = c.env.DB;
  if (!(await isMember(c, team.id, targetId))) return fail(c, 404, "Player not found on this team.");
  await db.batch([
    db.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").bind(team.id, targetId),
    ...clearTitles(db, team, targetId),
  ]);
  return c.json({ ok: true });
});

// ---- Player leaves a team ----
teams.post("/teams/:id/leave", async (c) => {
  const user = c.get("user")!;
  const teamId = idParam(c, "id");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team) return fail(c, 404, "Team not found.");
  if (team.owner_id === user.id)
    return fail(c, 400, "Owners can't leave their team. Hand the team to someone else first, or disband it.");
  const db = c.env.DB;
  if (!(await isMember(c, team.id, user.id))) return fail(c, 400, "You're not on this team.");
  await db.batch([
    db.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").bind(team.id, user.id),
    ...clearTitles(db, team, user.id),
  ]);
  return c.json({ ok: true });
});

// ---- Owner sets the active roster, captain and coach in one go ----
teams.put("/teams/:id/lineup", async (c) => {
  const team = await ownedTeam(c, "set the roster");
  if (team instanceof Response) return team;
  const body = await readJson(c);
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n)))] : []);
  const starters = ids(body.starters);
  const subs = ids(body.subs);
  const captainId = Number(body.captainId);
  const coachId = body.coachId === null || body.coachId === undefined || body.coachId === "" ? null : Number(body.coachId);

  const db = c.env.DB;
  const rows = await db.prepare("SELECT user_id FROM team_members WHERE team_id = ?").bind(team.id).all<{ user_id: number }>();
  const members = new Set(rows.results.map((r) => r.user_id));
  if (starters.length > STARTERS) return fail(c, 400, `The active roster can have at most ${STARTERS} starters.`);
  if (subs.length > MAX_SUBS) return fail(c, 400, `The active roster can have at most ${MAX_SUBS} substitutes.`);
  if ([...starters, ...subs].some((id) => !members.has(id))) return fail(c, 400, "Everyone on the active roster must be on the team.");
  if (starters.some((id) => subs.includes(id))) return fail(c, 400, "A player can't be both a starter and a substitute.");
  if (!members.has(captainId)) return fail(c, 400, "Choose a captain from the team.");
  if (!starters.includes(captainId) && !subs.includes(captainId)) return fail(c, 400, "The captain must be on the active roster.");
  if (coachId !== null && !members.has(coachId)) return fail(c, 400, "Choose a coach from the team.");
  if (coachId !== null && coachId === captainId) return fail(c, 400, "The captain and the coach must be different players.");
  // 18+ only leagues this team is in (signed up, pending or still playing): everyone on the active roster must be 18+.
  const adultLeague = await db
    .prepare(
      `SELECT e.name FROM events e
        WHERE e.kind = 'league' AND e.adults_only = 1 AND e.status != 'completed'
          AND (e.id IN (SELECT event_id FROM event_teams WHERE team_id = ?1) OR e.id IN (SELECT event_id FROM event_signup_requests WHERE team_id = ?1))
        LIMIT 1`,
    )
    .bind(team.id)
    .first<{ name: string }>();
  if (adultLeague) {
    const roster = [...starters, ...subs];
    const people = await db
      .prepare("SELECT username, birth_date FROM users WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(roster))
      .all<{ username: string; birth_date: string | null }>();
    const young = people.results.filter((p) => !isAdult(p.birth_date)).map((p) => p.username);
    if (young.length)
      return fail(c, 403, `${team.name} is in ${adultLeague.name}, which is 18+ only, so everyone on the active roster must be 18 or over. Not 18+ (or no date of birth on file): ${young.join(", ")}.`);
  }

  await db.batch([
    db.prepare("UPDATE team_members SET roster_role = NULL WHERE team_id = ?").bind(team.id),
    ...starters.map((id) => db.prepare("UPDATE team_members SET roster_role = 'starter' WHERE team_id = ? AND user_id = ?").bind(team.id, id)),
    ...subs.map((id) => db.prepare("UPDATE team_members SET roster_role = 'sub' WHERE team_id = ? AND user_id = ?").bind(team.id, id)),
    db.prepare("UPDATE teams SET captain_id = ?, coach_id = ? WHERE id = ?").bind(captainId, coachId, team.id),
  ]);
  return c.json({ ok: true });
});

// ---- Owner hands the team to another player ----
teams.post("/teams/:id/owner", async (c) => {
  const team = await ownedTeam(c, "do that");
  if (team instanceof Response) return team;
  const body = await readJson(c);
  const newOwner = Number(body.userId);
  if (!Number.isInteger(newOwner) || !(await isMember(c, team.id, newOwner)))
    return fail(c, 400, "The new owner must already be on the team.");
  await c.env.DB.prepare("UPDATE teams SET owner_id = ? WHERE id = ?").bind(newOwner, team.id).run();
  return c.json({ ok: true });
});

// ---- Owner makes a new share link (the old one stops working) ----
teams.post("/teams/:id/join-code", async (c) => {
  const team = await ownedTeam(c, "do that");
  if (team instanceof Response) return team;
  const code = newJoinCode();
  await c.env.DB.prepare("UPDATE teams SET join_code = ? WHERE id = ?").bind(code, team.id).run();
  return c.json({ join_code: code });
});

// ---- Owner disbands the team ----
teams.delete("/teams/:id", async (c) => {
  const team = await ownedTeam(c, "disband the team");
  if (team instanceof Response) return team;
  const db = c.env.DB;
  const active = await activeEventsForTeam(db, team.id);
  if (active.length) return fail(c, 409, `This team is playing in ${active.join(", ")}. Wait until it finishes to disband.`);
  await db.batch([
    db.prepare("DELETE FROM team_invites WHERE team_id = ?").bind(team.id),
    db.prepare("DELETE FROM team_members WHERE team_id = ?").bind(team.id),
    db.prepare("DELETE FROM event_signup_requests WHERE team_id = ?").bind(team.id),
    db.prepare("DELETE FROM images WHERE kind = 'team' AND ref_id = ?").bind(team.id),
    db.prepare("DELETE FROM teams WHERE id = ?").bind(team.id),
  ]);
  return c.json({ ok: true });
});

// ---- Share link: preview and join ----
async function teamByCode(c: Context<AppEnv>) {
  const code = c.req.param("code") ?? "";
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(code)) return null;
  return c.env.DB.prepare("SELECT * FROM teams WHERE join_code = ? AND solo_user_id IS NULL").bind(code).first<TeamRow>();
}

teams.get("/join/:code", async (c) => {
  const user = c.get("user")!;
  const team = await teamByCode(c);
  if (!team) return fail(c, 404, "This invite link is invalid or has been replaced by the team owner.");
  return c.json({
    team: { id: team.id, name: team.name, tag: team.tag, member_count: await memberCount(c, team.id), max_size: MAX_TEAM_SIZE },
    already_member: await isMember(c, team.id, user.id),
  });
});

teams.post("/join/:code", async (c) => {
  const user = c.get("user")!;
  const team = await teamByCode(c);
  if (!team) return fail(c, 404, "This invite link is invalid or has been replaced by the team owner.");
  if (await isMember(c, team.id, user.id)) return c.json({ ok: true, team_id: team.id });
  if ((await memberCount(c, team.id)) >= MAX_TEAM_SIZE) return fail(c, 409, "That team is already full.");
  await addMember(c, team.id, user.id);
  return c.json({ ok: true, team_id: team.id });
});
