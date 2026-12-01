import { Hono } from "hono";
import type { Context } from "hono";
import { nextUsernameChange, USERNAME_CHANGE_DAYS } from "./auth";
import { randomToken } from "./crypto";
import { unreadCount } from "./notifications";
import { activeEventsForTeam, matchesToReport } from "./events";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

/** Largest roster a team can have (a CoD 4v4 lineup plus subs). */
export const MAX_TEAM_SIZE = 10;

const TEAM_NAME_RE = /^[A-Za-z0-9 _.'-]{3,30}$/;
const TEAM_TAG_RE = /^[A-Za-z0-9]{2,5}$/;

interface TeamRow {
  id: number;
  name: string;
  tag: string;
  captain_id: number;
  join_code: string;
  created_at: number;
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
  return c.env.DB.prepare("SELECT * FROM teams WHERE id = ?").bind(teamId).first<TeamRow>();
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
  const [myTeams, invites] = await Promise.all([
    db
      .prepare(
        `SELECT t.id, t.name, t.tag, t.captain_id = ? AS is_captain,
                (SELECT COUNT(*) FROM team_members m2 WHERE m2.team_id = t.id) AS member_count
           FROM team_members m JOIN teams t ON t.id = m.team_id
          WHERE m.user_id = ?
          ORDER BY t.name`,
      )
      .bind(user.id, user.id)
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
    user: { ...user, can_host: user.is_admin || user.can_host },
    matches_to_report: await matchesToReport(db, user.id),
    unread_notifications: await unreadCount(db, user.id),
    username_change: { every_days: USERNAME_CHANGE_DAYS, next_allowed_at: await nextUsernameChange(db, user.id) },
    teams: myTeams.results.map((t) => ({ ...t, is_captain: !!t.is_captain })),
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

  const now = Date.now();
  let teamId: number;
  try {
    const row = await db
      .prepare("INSERT INTO teams (name, tag, captain_id, join_code, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id")
      .bind(name, tag, user.id, newJoinCode(), now)
      .first<{ id: number }>();
    teamId = row!.id;
  } catch {
    return fail(c, 409, "A team with that name already exists.");
  }
  await db.prepare("INSERT INTO team_members (team_id, user_id, joined_at) VALUES (?, ?, ?)").bind(teamId, user.id, now).run();
  return c.json({ team: { id: teamId, name, tag } }, 201);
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
      `SELECT u.id, u.username, m.joined_at, u.id = ? AS is_captain
         FROM team_members m JOIN users u ON u.id = m.user_id
        WHERE m.team_id = ?
        ORDER BY is_captain DESC, m.joined_at`,
    )
    .bind(team.captain_id, team.id)
    .all();
  const isCaptain = team.captain_id === user.id;
  const amMember = members.results.some((m) => m.id === user.id);

  let pendingInvites: unknown[] = [];
  if (isCaptain) {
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
      max_size: MAX_TEAM_SIZE,
      // Only the captain sees the join code, so only they can hand out the share link.
      join_code: isCaptain ? team.join_code : undefined,
    },
    members: members.results.map((m) => ({ ...m, is_captain: !!m.is_captain })),
    pending_invites: pendingInvites,
    viewer: { is_captain: isCaptain, is_member: amMember },
  });
});

// ---- Captain invites a player by username ----
teams.post("/teams/:id/invites", async (c) => {
  const user = c.get("user")!;
  const teamId = idParam(c, "id");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team) return fail(c, 404, "Team not found.");
  if (team.captain_id !== user.id) return fail(c, 403, "Only the team captain can invite players.");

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
    return c.json({ invite: { id: row!.id, username: target.username } }, 201);
  } catch {
    return fail(c, 409, `${target.username} already has an invite to this team.`);
  }
});

// ---- Captain cancels an invite ----
teams.delete("/teams/:id/invites/:inviteId", async (c) => {
  const user = c.get("user")!;
  const teamId = idParam(c, "id");
  const inviteId = idParam(c, "inviteId");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team || !inviteId) return fail(c, 404, "Invite not found.");
  if (team.captain_id !== user.id) return fail(c, 403, "Only the team captain can cancel invites.");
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

// ---- Captain removes a player ----
teams.delete("/teams/:id/members/:userId", async (c) => {
  const user = c.get("user")!;
  const teamId = idParam(c, "id");
  const targetId = idParam(c, "userId");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team || !targetId) return fail(c, 404, "Player not found on this team.");
  if (team.captain_id !== user.id) return fail(c, 403, "Only the team captain can remove players.");
  if (targetId === user.id) return fail(c, 400, "Captains can't remove themselves. Make someone else captain first, or disband the team.");
  const r = await c.env.DB.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").bind(team.id, targetId).run();
  if (!r.meta.changes) return fail(c, 404, "Player not found on this team.");
  return c.json({ ok: true });
});

// ---- Player leaves a team ----
teams.post("/teams/:id/leave", async (c) => {
  const user = c.get("user")!;
  const teamId = idParam(c, "id");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team) return fail(c, 404, "Team not found.");
  if (team.captain_id === user.id)
    return fail(c, 400, "Captains can't leave their team. Make someone else captain first, or disband the team.");
  const r = await c.env.DB.prepare("DELETE FROM team_members WHERE team_id = ? AND user_id = ?").bind(team.id, user.id).run();
  if (!r.meta.changes) return fail(c, 400, "You're not on this team.");
  return c.json({ ok: true });
});

// ---- Captain hands captaincy to another player ----
teams.post("/teams/:id/captain", async (c) => {
  const user = c.get("user")!;
  const teamId = idParam(c, "id");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team) return fail(c, 404, "Team not found.");
  if (team.captain_id !== user.id) return fail(c, 403, "Only the team captain can do that.");
  const body = await readJson(c);
  const newCaptain = Number(body.userId);
  if (!Number.isInteger(newCaptain) || !(await isMember(c, team.id, newCaptain)))
    return fail(c, 400, "The new captain must already be on the team.");
  await c.env.DB.prepare("UPDATE teams SET captain_id = ? WHERE id = ?").bind(newCaptain, team.id).run();
  return c.json({ ok: true });
});

// ---- Captain makes a new share link (the old one stops working) ----
teams.post("/teams/:id/join-code", async (c) => {
  const user = c.get("user")!;
  const teamId = idParam(c, "id");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team) return fail(c, 404, "Team not found.");
  if (team.captain_id !== user.id) return fail(c, 403, "Only the team captain can do that.");
  const code = newJoinCode();
  await c.env.DB.prepare("UPDATE teams SET join_code = ? WHERE id = ?").bind(code, team.id).run();
  return c.json({ join_code: code });
});

// ---- Captain disbands the team ----
teams.delete("/teams/:id", async (c) => {
  const user = c.get("user")!;
  const teamId = idParam(c, "id");
  const team = teamId ? await getTeam(c, teamId) : null;
  if (!team) return fail(c, 404, "Team not found.");
  if (team.captain_id !== user.id) return fail(c, 403, "Only the team captain can disband the team.");
  const db = c.env.DB;
  const active = await activeEventsForTeam(db, team.id);
  if (active.length) return fail(c, 409, `This team is playing in ${active.join(", ")}. Wait until it finishes to disband.`);
  await db.batch([
    db.prepare("DELETE FROM team_invites WHERE team_id = ?").bind(team.id),
    db.prepare("DELETE FROM team_members WHERE team_id = ?").bind(team.id),
    db.prepare("DELETE FROM teams WHERE id = ?").bind(team.id),
  ]);
  return c.json({ ok: true });
});

// ---- Share link: preview and join ----
async function teamByCode(c: Context<AppEnv>) {
  const code = c.req.param("code") ?? "";
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(code)) return null;
  return c.env.DB.prepare("SELECT * FROM teams WHERE join_code = ?").bind(code).first<TeamRow>();
}

teams.get("/join/:code", async (c) => {
  const user = c.get("user")!;
  const team = await teamByCode(c);
  if (!team) return fail(c, 404, "This invite link is invalid or has been replaced by the captain.");
  return c.json({
    team: { id: team.id, name: team.name, tag: team.tag, member_count: await memberCount(c, team.id), max_size: MAX_TEAM_SIZE },
    already_member: await isMember(c, team.id, user.id),
  });
});

teams.post("/join/:code", async (c) => {
  const user = c.get("user")!;
  const team = await teamByCode(c);
  if (!team) return fail(c, 404, "This invite link is invalid or has been replaced by the captain.");
  if (await isMember(c, team.id, user.id)) return c.json({ ok: true, team_id: team.id });
  if ((await memberCount(c, team.id)) >= MAX_TEAM_SIZE) return fail(c, 409, "That team is already full.");
  await addMember(c, team.id, user.id);
  return c.json({ ok: true, team_id: team.id });
});
