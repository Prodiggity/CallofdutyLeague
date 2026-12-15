import { Hono } from "hono";
import { banLength, isBanned, requireUser } from "./auth";
import { PLATFORMS, PLAY_ROLES } from "./profiles";
import { siteAlert } from "./sitediscord";
import { MAX_TEAM_SIZE } from "./teams";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// Team recruiting posts (Free Agents page, "Teams recruiting" tab). A team owner posts the roles the
// team needs (SMG / AR / Flex), an optional platform and a short note. One open post per team.
//
// Alerts, kept from turning into spam:
// - Free agents ("Looking for team" on, not banned, not on the team) whose role is wanted and whose
//   platform matches get ONE dashboard notification when the post goes up (which also goes to their
//   Discord DMs / alert channel like every notification). Editing a post never notifies again.
// - A team that posts again within a day of its last post doesn't notify anyone.
// - A player gets at most MAX_ALERTS_PER_DAY recruiting notifications a day, however many teams post.
// - The post also goes in the site's Discord server (#recruiting), edited to Filled / Closed later.
// Players can press "I'm interested": the team owner gets one notification per player and sees them
// on the post with an Invite button.

export const recruiting = new Hono<AppEnv>();

/** Posts drop off the list on their own after this many days. */
export const RECRUIT_POST_DAYS = 30;
const POST_MS = RECRUIT_POST_DAYS * 86_400_000;
/** A team's new post within this long of its last one doesn't notify free agents again. */
const REPOST_QUIET_MS = 24 * 60 * 60_000;
/** Most recruiting notifications one player gets in a day. */
const MAX_ALERTS_PER_DAY = 3;
const NOTE_MAX = 300;
/** Recruiting notifications link here (also how they're counted and sorted for Discord). */
const LINK = "/free-agents";

type Role = keyof typeof PLAY_ROLES;
type Platform = keyof typeof PLATFORMS;

interface PostRow {
  id: number;
  team_id: number;
  created_by: number;
  roles: string;
  platform: string | null;
  note: string;
  status: string;
  created_at: number;
}

const parseRoles = (raw: string) => raw.split(",").filter((r): r is Role => r in PLAY_ROLES);

/** "an AR", "an SMG or Flex", "an SMG, AR or Flex" */
export function rolesText(roles: string[]) {
  const names = roles.map((r) => PLAY_ROLES[r as Role] ?? r);
  if (!names.length) return "players";
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
  return `${/^(?:A|S)/.test(list) ? "an" : "a"} ${list}`;
}

/** Teams this player owns that can recruit (not hidden 1v1 teams). */
async function ownedTeams(db: D1Database, userId: number) {
  return (
    await db
      .prepare(
        `SELECT t.id, t.name, t.tag, (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS members
           FROM teams t WHERE t.owner_id = ? AND t.solo_user_id IS NULL ORDER BY t.name`,
      )
      .bind(userId)
      .all<{ id: number; name: string; tag: string; members: number }>()
  ).results;
}

function readPostBody(body: Record<string, unknown>): { roles: Role[]; platform: Platform | null; note: string } | string {
  const raw = Array.isArray(body.roles) ? body.roles.map((r) => String(r)) : [];
  const roles = (Object.keys(PLAY_ROLES) as Role[]).filter((r) => raw.includes(r));
  if (!roles.length) return "Pick at least one role you're looking for: SMG, AR or Flex.";
  const p = String(body.platform ?? "");
  if (p && !(p in PLATFORMS)) return "Pick PlayStation, Xbox, PC or any platform.";
  const note = String(body.note ?? "").replace(/\r\n?/g, "\n").trim();
  if (note.length > NOTE_MAX) return `Keep the note under ${NOTE_MAX} characters.`;
  return { roles, platform: (p || null) as Platform | null, note };
}

recruiting.get("/recruiting", async (c) => {
  const db = c.env.DB;
  const viewer = c.get("user");
  const since = Date.now() - POST_MS;
  const posts = (
    await db
      .prepare(
        `SELECT p.id, p.team_id, p.roles, p.platform, p.note, p.created_at, p.updated_at,
                t.name AS team_name, t.tag AS team_tag, t.logo_at, t.owner_id, u.username AS posted_by,
                (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS members,
                (SELECT COUNT(*) FROM recruit_interest i WHERE i.post_id = p.id) AS interested
           FROM recruit_posts p JOIN teams t ON t.id = p.team_id JOIN users u ON u.id = p.created_by
          WHERE p.status = 'open' AND p.created_at > ? AND t.solo_user_id IS NULL
          ORDER BY p.created_at DESC`,
      )
      .bind(since)
      .all<{ id: number; team_id: number; roles: string; platform: string | null; note: string; created_at: number; updated_at: number;
        team_name: string; team_tag: string; logo_at: number | null; owner_id: number; posted_by: string; members: number; interested: number }>()
  ).results;

  let mine: { id: number; name: string; tag: string; members: number }[] = [];
  const myTeamIds = new Set<number>();
  const interestedIn = new Set<number>();
  // Interested players, only for the team's owner.
  const interest = new Map<number, unknown[]>();
  if (viewer) {
    mine = await ownedTeams(db, viewer.id);
    const [memberOf, mineInterest] = await Promise.all([
      db.prepare("SELECT team_id FROM team_members WHERE user_id = ?").bind(viewer.id).all<{ team_id: number }>(),
      db.prepare("SELECT post_id FROM recruit_interest WHERE user_id = ?").bind(viewer.id).all<{ post_id: number }>(),
    ]);
    for (const r of memberOf.results) myTeamIds.add(r.team_id);
    for (const r of mineInterest.results) interestedIn.add(r.post_id);
    const ownPosts = posts.filter((p) => p.owner_id === viewer.id).map((p) => p.id);
    if (ownPosts.length) {
      const rows = (
        await db
          .prepare(
            `SELECT i.post_id, i.created_at, u.id, u.username, u.ign, u.avatar_at, u.platform, u.play_role,
                    EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = p.team_id AND m.user_id = u.id) AS on_team,
                    EXISTS (SELECT 1 FROM team_invites v WHERE v.team_id = p.team_id AND v.user_id = u.id AND v.status = 'pending') AS invited
               FROM recruit_interest i JOIN users u ON u.id = i.user_id JOIN recruit_posts p ON p.id = i.post_id
              WHERE i.post_id IN (${ownPosts.map(() => "?").join(",")})
              ORDER BY i.created_at`,
          )
          .bind(...ownPosts)
          .all<{ post_id: number; created_at: number; id: number; username: string; ign: string | null; avatar_at: number | null;
            platform: string | null; play_role: string | null; on_team: number; invited: number }>()
      ).results;
      for (const r of rows) {
        const list = interest.get(r.post_id) ?? [];
        list.push({ ...r, on_team: !!r.on_team, invited: !!r.invited });
        interest.set(r.post_id, list);
      }
    }
  }
  const openTeams = new Set(posts.map((p) => p.team_id));
  const banned = !!viewer && isBanned(viewer.banned_until);
  return c.json({
    days: RECRUIT_POST_DAYS,
    note_max: NOTE_MAX,
    logged_in: !!viewer,
    banned,
    // Teams the viewer owns, and whether each already has an open post.
    my_teams: mine.map((t) => ({ ...t, has_post: openTeams.has(t.id), full: t.members >= MAX_TEAM_SIZE })),
    posts: posts.map((p) => {
      const own = !!viewer && p.owner_id === viewer.id;
      return {
        id: p.id,
        team_id: p.team_id,
        team_name: p.team_name,
        team_tag: p.team_tag,
        logo_at: p.logo_at,
        posted_by: p.posted_by,
        members: p.members,
        roles: parseRoles(p.roles),
        platform: p.platform,
        note: p.note,
        created_at: p.created_at,
        expires_at: p.created_at + POST_MS,
        interested_count: p.interested,
        can_manage: own,
        interested: own ? interest.get(p.id) ?? [] : undefined,
        me_interested: interestedIn.has(p.id),
        can_interest: !!viewer && !own && !myTeamIds.has(p.team_id) && !banned,
      };
    }),
  });
});

recruiting.post("/recruiting", requireUser, async (c) => {
  const user = c.get("user")!;
  if (isBanned(user.banned_until)) return fail(c, 403, `You're banned ${banLength(user.banned_until!)}, so you can't post recruiting listings.`);
  const db = c.env.DB;
  const body = await readJson(c);
  const team = (await ownedTeams(db, user.id)).find((t) => t.id === Number(body.teamId));
  if (!team) return fail(c, 403, "Only a team's owner can post a recruiting listing for it.");
  if (team.members >= MAX_TEAM_SIZE) return fail(c, 409, `${team.name} already has ${MAX_TEAM_SIZE} players, the most a team can have.`);
  const input = readPostBody(body);
  if (typeof input === "string") return fail(c, 400, input);

  const now = Date.now();
  const existing = await db
    .prepare("SELECT id FROM recruit_posts WHERE team_id = ? AND status = 'open' AND created_at > ?")
    .bind(team.id, now - POST_MS)
    .first<{ id: number }>();
  if (existing) return fail(c, 409, `${team.name} already has a recruiting post up. Edit that one, or close it first.`);
  // Anything older still marked open has run out: close it so there's only ever one open post.
  await db.prepare("UPDATE recruit_posts SET status = 'closed', closed_at = ? WHERE team_id = ? AND status = 'open'").bind(now, team.id).run();
  const last = await db.prepare("SELECT MAX(created_at) AS at FROM recruit_posts WHERE team_id = ?").bind(team.id).first<{ at: number | null }>();
  const quiet = !!last?.at && now - last.at < REPOST_QUIET_MS;

  const row = await db
    .prepare(
      `INSERT INTO recruit_posts (team_id, created_by, roles, platform, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(team.id, user.id, `,${input.roles.join(",")},`, input.platform, input.note, now, now)
    .first<{ id: number }>();
  const id = row!.id;

  let notified = 0;
  if (!quiet) {
    const where = input.platform ? ` on ${PLATFORMS[input.platform]}` : "";
    const message = `🔎 [${team.tag}] ${team.name} is looking for ${rolesText(input.roles)}${where}. See their post on Free Agents.`;
    // Matching free agents: looking for a team, not banned, wanted role, same platform (or any),
    // not already on the team, and under today's recruiting alert limit.
    const r = await db
      .prepare(
        `INSERT INTO notifications (user_id, message, link, created_at)
         SELECT u.id, ?1, ?2, ?3 FROM users u
          WHERE u.looking_for_team = 1
            AND COALESCE(u.banned_until, 0) <= ?3
            AND u.play_role IS NOT NULL AND instr(?4, ',' || u.play_role || ',') > 0
            AND (?5 IS NULL OR u.platform = ?5)
            AND u.id != ?6
            AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = ?7 AND m.user_id = u.id)
            AND (SELECT COUNT(*) FROM notifications n WHERE n.user_id = u.id AND n.link LIKE ?8 AND n.created_at > ?9) < ?10`,
      )
      .bind(message, `${LINK}?post=${id}#teams`, now, `,${input.roles.join(",")},`, input.platform, user.id, team.id,
        `${LINK}?post=%`, now - 86_400_000, MAX_ALERTS_PER_DAY)
      .run();
    notified = r.meta.changes ?? 0;
  }
  await db.batch([
    db.prepare("UPDATE recruit_posts SET notified = ? WHERE id = ?").bind(notified, id),
    siteAlert(db, "recruiting", id, "new"),
  ]);
  return c.json({ ok: true, id, notified, quiet }, 201);
});

async function ownPost(c: { env: AppEnv["Bindings"] }, id: number, userId: number): Promise<PostRow | string> {
  const p = await c.env.DB
    .prepare(
      `SELECT p.id, p.team_id, p.created_by, p.roles, p.platform, p.note, p.status, p.created_at, t.owner_id
         FROM recruit_posts p JOIN teams t ON t.id = p.team_id WHERE p.id = ?`,
    )
    .bind(id)
    .first<PostRow & { owner_id: number }>();
  if (!p || p.status !== "open") return "That recruiting post isn't up any more.";
  if (p.owner_id !== userId) return "Only the team's owner can change this recruiting post.";
  return p;
}

// Edit roles, platform or note. Never notifies anyone again.
recruiting.put("/recruiting/:id", requireUser, async (c) => {
  const user = c.get("user")!;
  if (isBanned(user.banned_until)) return fail(c, 403, `You're banned ${banLength(user.banned_until!)}, so you can't change recruiting listings.`);
  const p = await ownPost(c, Number(c.req.param("id")), user.id);
  if (typeof p === "string") return fail(c, p.startsWith("Only") ? 403 : 404, p);
  const input = readPostBody(await readJson(c));
  if (typeof input === "string") return fail(c, 400, input);
  const db = c.env.DB;
  await db.batch([
    db.prepare("UPDATE recruit_posts SET roles = ?, platform = ?, note = ?, updated_at = ? WHERE id = ?")
      .bind(`,${input.roles.join(",")},`, input.platform, input.note, Date.now(), p.id),
    siteAlert(db, "recruiting", p.id, "edit"),
  ]);
  return c.json({ ok: true });
});

// Take a post down: "filled" (found someone) or just closed.
recruiting.post("/recruiting/:id/close", requireUser, async (c) => {
  const user = c.get("user")!;
  const p = await ownPost(c, Number(c.req.param("id")), user.id);
  if (typeof p === "string") return fail(c, p.startsWith("Only") ? 403 : 404, p);
  const filled = (await readJson(c)).filled === true;
  const db = c.env.DB;
  const r = await db
    .prepare("UPDATE recruit_posts SET status = ?, closed_at = ? WHERE id = ? AND status = 'open'")
    .bind(filled ? "filled" : "closed", Date.now(), p.id)
    .run();
  if (r.meta.changes) await siteAlert(db, "recruiting", p.id, filled ? "taken" : "cancelled").run();
  return c.json({ ok: true });
});

// "I'm interested": the team owner is notified once per player.
recruiting.post("/recruiting/:id/interest", requireUser, async (c) => {
  const user = c.get("user")!;
  if (isBanned(user.banned_until)) return fail(c, 403, `You're banned ${banLength(user.banned_until!)}, so you can't answer recruiting posts.`);
  const db = c.env.DB;
  const p = await db
    .prepare(
      `SELECT p.id, p.team_id, p.status, p.created_at, t.owner_id, t.name, t.tag FROM recruit_posts p JOIN teams t ON t.id = p.team_id
        WHERE p.id = ? AND t.solo_user_id IS NULL`,
    )
    .bind(Number(c.req.param("id")))
    .first<{ id: number; team_id: number; status: string; created_at: number; owner_id: number; name: string; tag: string }>();
  if (!p || p.status !== "open" || p.created_at <= Date.now() - POST_MS) return fail(c, 404, "That recruiting post isn't up any more.");
  if (p.owner_id === user.id) return fail(c, 400, "That's your own team's post.");
  const member = await db.prepare("SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?").bind(p.team_id, user.id).first();
  if (member) return fail(c, 400, `You're already on ${p.name}.`);
  const now = Date.now();
  const r = await db.prepare("INSERT OR IGNORE INTO recruit_interest (post_id, user_id, created_at) VALUES (?, ?, ?)").bind(p.id, user.id, now).run();
  if (r.meta.changes) {
    const u = await db.prepare("SELECT play_role, platform FROM users WHERE id = ?").bind(user.id).first<{ play_role: string | null; platform: string | null }>();
    const extra = [u?.play_role ? PLAY_ROLES[u.play_role as Role] : null, u?.platform ? PLATFORMS[u.platform as Platform] : null].filter(Boolean).join(", ");
    await db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
      .bind(p.owner_id, `🔎 ${user.username}${extra ? ` (${extra})` : ""} is interested in joining [${p.tag}] ${p.name}. Invite them from your recruiting post.`,
        `${LINK}?mine=${p.id}#teams`, now)
      .run();
  }
  return c.json({ ok: true });
});

// Take back "I'm interested" (the owner's notification stays; it was only an alert).
recruiting.delete("/recruiting/:id/interest", requireUser, async (c) => {
  const user = c.get("user")!;
  await c.env.DB.prepare("DELETE FROM recruit_interest WHERE post_id = ? AND user_id = ?").bind(Number(c.req.param("id")), user.id).run();
  return c.json({ ok: true });
});
