import { Hono } from "hono";
import { banLength, isBanned, LAST_SEEN_EVERY_MS } from "./auth";
import { userAlert } from "./discord";
import { PLATFORMS } from "./profiles";
import type { AppEnv } from "./types";
import { fail, readJson } from "./util";

// Friends list (/friends, reached from the dashboard).
// A player sends a friend request (from someone's profile, or by username on the Friends page); the
// other player accepts or declines it. Friends see each other's online status ("Online now" or
// "Last seen ..."; players can hide this in Settings > Profile), current teams, and a Message button. Either friend can remove the other.
// Rules: blocking a player (either way) stops friend requests and ends an existing friendship.
// Banned players can't send friend requests (like messages), but can answer requests and remove friends.
// Pending requests count toward the number next to the username in the menu, like team invites, and
// linked players get a Discord DM for each new request. Accepting notifies the player who asked.

export const friends = new Hono<AppEnv>();

export const MAX_FRIENDS = 200;
/** Requests a player can have waiting for an answer at once, to stop spam. */
const MAX_OUTGOING = 50;
/** "Online now" if they used the site this recently (last_seen_at is updated every 2 minutes). */
export const ONLINE_MS = LAST_SEEN_EVERY_MS + 3 * 60_000;

const pair = (a: number, b: number) => (a < b ? [a, b] : [b, a]);

/** Pending friend requests waiting for this player's answer (for the menu count). */
export async function incomingRequests(db: D1Database, userId: number) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM friend_requests WHERE to_id = ?").bind(userId).first<{ n: number }>();
  return r?.n ?? 0;
}

/** Where two players stand, as seen by `me`: for profiles and the Add friend form. */
export async function friendState(db: D1Database, me: number, other: number) {
  const [a, b] = pair(me, other);
  const [friend, req, block] = await db.batch([
    db.prepare("SELECT created_at FROM friendships WHERE user_a = ? AND user_b = ?").bind(a, b),
    db.prepare("SELECT id, from_id FROM friend_requests WHERE (from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1)").bind(me, other),
    db.prepare("SELECT 1 FROM user_blocks WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1)").bind(me, other),
  ]);
  if (friend.results.length) return { status: "friends" as const, since: (friend.results[0] as { created_at: number }).created_at };
  if (block.results.length) return { status: "blocked" as const };
  const r = req.results[0] as { id: number; from_id: number } | undefined;
  if (r) return { status: r.from_id === me ? ("sent" as const) : ("received" as const), request_id: r.id };
  return { status: "none" as const };
}

/** Statements that end a friendship and any requests between two players (used when one blocks the other). */
export function unfriendStatements(db: D1Database, x: number, y: number) {
  const [a, b] = pair(x, y);
  return [
    db.prepare("DELETE FROM friendships WHERE user_a = ? AND user_b = ?").bind(a, b),
    db.prepare("DELETE FROM friend_requests WHERE (from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1)").bind(x, y),
  ];
}

interface PlayerRow {
  id: number;
  username: string;
  ign: string | null;
  avatar_at: number | null;
  platform: string | null;
  last_seen_at: number | null;
  show_online: number;
  banned_until: number | null;
  teams: string | null;
  at: number;
  request_id?: number;
}

/** A player as shown in the lists. Online status is only for friends, and only if the player hasn't hidden it in Settings. */
function shape(p: PlayerRow, withOnline: boolean) {
  const now = Date.now();
  const teams = (JSON.parse(p.teams || "[]") as { id: number; tag: string; name: string }[]).filter((t) => t.id);
  return {
    id: p.id,
    username: p.username,
    ign: p.ign,
    avatar_at: p.avatar_at,
    platform: p.platform ? PLATFORMS[p.platform as keyof typeof PLATFORMS] ?? null : null,
    banned: isBanned(p.banned_until),
    teams,
    at: p.at,
    ...(p.request_id ? { request_id: p.request_id } : {}),
    ...(withOnline
      ? p.show_online
        ? { online: !!p.last_seen_at && now - p.last_seen_at < ONLINE_MS, last_seen_at: p.last_seen_at }
        : { online: false, last_seen_at: null } // hidden: shown as plain "Offline", same as anyone offline
      : {}),
  };
}

const PLAYER_COLS = `u.id, u.username, u.ign, u.avatar_at, u.platform, u.last_seen_at, u.show_online, u.banned_until,
  (SELECT json_group_array(json_object('id', t.id, 'tag', t.tag, 'name', t.name)) FROM team_members m JOIN teams t ON t.id = m.team_id
    WHERE m.user_id = u.id AND t.solo_user_id IS NULL) AS teams`;

// ---- Everything on the Friends page ----
friends.get("/friends", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  const [list, incoming, outgoing] = await db.batch([
    db
      .prepare(
        `SELECT ${PLAYER_COLS}, f.created_at AS at FROM friendships f
           JOIN users u ON u.id = CASE WHEN f.user_a = ?1 THEN f.user_b ELSE f.user_a END
          WHERE f.user_a = ?1 OR f.user_b = ?1
          ORDER BY CASE WHEN u.show_online = 1 THEN COALESCE(u.last_seen_at, 0) ELSE 0 END DESC, u.username COLLATE NOCASE`,
      )
      .bind(user.id),
    db
      .prepare(
        `SELECT ${PLAYER_COLS}, r.created_at AS at, r.id AS request_id FROM friend_requests r JOIN users u ON u.id = r.from_id
          WHERE r.to_id = ? ORDER BY r.created_at DESC`,
      )
      .bind(user.id),
    db
      .prepare(
        `SELECT ${PLAYER_COLS}, r.created_at AS at, r.id AS request_id FROM friend_requests r JOIN users u ON u.id = r.to_id
          WHERE r.from_id = ? ORDER BY r.created_at DESC`,
      )
      .bind(user.id),
  ]);
  const friendsList = (list.results as unknown as PlayerRow[]).map((p) => shape(p, true) as ReturnType<typeof shape> & { online: boolean; last_seen_at: number | null });
  // Online friends first, then most recently seen.
  friendsList.sort((x, y) => Number(y.online) - Number(x.online) || (y.last_seen_at ?? 0) - (x.last_seen_at ?? 0));
  return c.json({
    friends: friendsList,
    incoming: (incoming.results as unknown as PlayerRow[]).map((p) => shape(p, false)),
    outgoing: (outgoing.results as unknown as PlayerRow[]).map((p) => shape(p, false)),
    max_friends: MAX_FRIENDS,
    banned: isBanned(user.banned_until),
  });
});

/** Makes two players friends and clears any requests between them. */
async function befriend(db: D1Database, x: number, y: number, now: number) {
  const [a, b] = pair(x, y);
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO friendships (user_a, user_b, created_at) VALUES (?, ?, ?)").bind(a, b, now),
    db.prepare("DELETE FROM friend_requests WHERE (from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1)").bind(x, y),
  ]);
}

async function friendCount(db: D1Database, userId: number) {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM friendships WHERE user_a = ?1 OR user_b = ?1").bind(userId).first<{ n: number }>();
  return r?.n ?? 0;
}

async function acceptedNotice(db: D1Database, toId: number, accepter: string, now: number) {
  await db
    .prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
    .bind(toId, `${accepter} accepted your friend request.`, `/player?u=${encodeURIComponent(accepter)}`, now)
    .run();
}

// ---- Send a friend request (by username) ----
friends.post("/friends/requests", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  if (isBanned(user.banned_until)) return fail(c, 403, `You're banned ${banLength(user.banned_until!)}, so you can't send friend requests.`);
  const username = String((await readJson(c)).username ?? "").trim();
  if (!username) return fail(c, 400, "Enter the username of the player to add.");
  const other = await db.prepare("SELECT id, username FROM users WHERE username = ? COLLATE NOCASE").bind(username).first<{ id: number; username: string }>();
  if (!other) return fail(c, 404, "No player with that username.");
  if (other.id === user.id) return fail(c, 400, "You can't add yourself as a friend.");

  const state = await friendState(db, user.id, other.id);
  if (state.status === "friends") return fail(c, 409, `You and ${other.username} are already friends.`);
  if (state.status === "blocked") return fail(c, 403, "You can't add this player as a friend.");
  if (state.status === "sent") return fail(c, 409, `You already sent ${other.username} a friend request.`);
  if ((await friendCount(db, user.id)) >= MAX_FRIENDS) return fail(c, 400, `You can have at most ${MAX_FRIENDS} friends. Remove someone first.`);

  const now = Date.now();
  // They already asked you: sending one back just accepts theirs.
  if (state.status === "received") {
    if ((await friendCount(db, other.id)) >= MAX_FRIENDS) return fail(c, 400, `${other.username} already has the most friends allowed.`);
    await befriend(db, user.id, other.id, now);
    await acceptedNotice(db, other.id, user.username, now);
    return c.json({ ok: true, status: "friends", message: `${other.username} had already sent you a request, so you're now friends.` });
  }

  const waiting = await db.prepare("SELECT COUNT(*) AS n FROM friend_requests WHERE from_id = ?").bind(user.id).first<{ n: number }>();
  if ((waiting?.n ?? 0) >= MAX_OUTGOING)
    return fail(c, 429, `You have ${MAX_OUTGOING} friend requests waiting for an answer. Cancel some on the Sent tab first.`);
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO friend_requests (from_id, to_id, created_at) VALUES (?, ?, ?)").bind(user.id, other.id, now),
    // Friend requests have their own list (like team invites), so linked players get a Discord DM here.
    userAlert(db, other.id, `${user.username} sent you a friend request. Accept or decline it on your dashboard.`, "/friends#requests"),
  ]);
  return c.json({ ok: true, status: "sent", message: `Friend request sent to ${other.username}.` }, 201);
});

async function loadRequest(db: D1Database, id: number) {
  return db.prepare("SELECT id, from_id, to_id FROM friend_requests WHERE id = ?").bind(id).first<{ id: number; from_id: number; to_id: number }>();
}

// ---- Answer a request sent to you ----
friends.post("/friends/requests/:id/accept", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  const req = await loadRequest(db, Number(c.req.param("id")));
  if (!req || req.to_id !== user.id) return fail(c, 404, "That friend request is no longer waiting.");
  if ((await friendCount(db, user.id)) >= MAX_FRIENDS) return fail(c, 400, `You can have at most ${MAX_FRIENDS} friends. Remove someone first.`);
  if ((await friendCount(db, req.from_id)) >= MAX_FRIENDS) return fail(c, 400, "That player already has the most friends allowed.");
  const now = Date.now();
  await befriend(db, user.id, req.from_id, now);
  await acceptedNotice(db, req.from_id, user.username, now);
  return c.json({ ok: true });
});

// Declining is silent: the other player isn't told.
friends.post("/friends/requests/:id/decline", async (c) => {
  const user = c.get("user")!;
  const r = await c.env.DB.prepare("DELETE FROM friend_requests WHERE id = ? AND to_id = ?").bind(Number(c.req.param("id")), user.id).run();
  if (!r.meta.changes) return fail(c, 404, "That friend request is no longer waiting.");
  return c.json({ ok: true });
});

// ---- Cancel a request you sent ----
friends.delete("/friends/requests/:id", async (c) => {
  const user = c.get("user")!;
  const r = await c.env.DB.prepare("DELETE FROM friend_requests WHERE id = ? AND from_id = ?").bind(Number(c.req.param("id")), user.id).run();
  if (!r.meta.changes) return fail(c, 404, "That friend request is no longer waiting.");
  return c.json({ ok: true });
});

// ---- Remove a friend (they aren't told) ----
friends.delete("/friends/:userId", async (c) => {
  const user = c.get("user")!;
  const [a, b] = pair(user.id, Number(c.req.param("userId")));
  const r = await c.env.DB.prepare("DELETE FROM friendships WHERE user_a = ? AND user_b = ?").bind(a, b).run();
  if (!r.meta.changes) return fail(c, 404, "You're not friends with that player.");
  return c.json({ ok: true });
});
