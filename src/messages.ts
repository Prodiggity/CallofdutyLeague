import { Hono } from "hono";
import { banLength, isBanned } from "./auth";
import { messageAlert } from "./discord";
import { unfriendStatements } from "./friends";
import type { AppEnv, User } from "./types";
import { fail, readJson } from "./util";

// Messaging (/inbox): direct messages between two players, a chat for each team (its members), and a
// chat for each match (both teams' members plus the event host and event admins). It updates when the
// page refreshes or every few seconds while open, not live.
// Players can block someone (no direct messages either way) and report a message to the site admins.
// Richard's rule: banned players can read but can't send messages until the ban ends.

export const messages = new Hono<AppEnv>();

export const MAX_MESSAGE = 1000;
const PAGE = 100;
/** Sending limit per player, to stop spam. */
const RATE_LIMIT = { count: 20, perMs: 60_000 };
/** Finished matches keep their chat in the list for this long after the last message. */
const MATCH_CHAT_DAYS = 14;

interface Conversation {
  id: number;
  kind: "dm" | "team" | "match";
  user_a: number | null;
  user_b: number | null;
  team_id: number | null;
  match_id: number | null;
}

/** The ids of every conversation a player can read. Team and match chats must exist already. */
const ACCESSIBLE = `
  my_teams AS (SELECT team_id FROM team_members WHERE user_id = ?1 UNION SELECT id FROM teams WHERE solo_user_id = ?1),
  acc AS (
    SELECT id FROM conversations WHERE kind = 'dm' AND (user_a = ?1 OR user_b = ?1)
    UNION SELECT id FROM conversations WHERE kind = 'team' AND team_id IN (SELECT team_id FROM my_teams)
    UNION SELECT c.id FROM conversations c JOIN matches m ON m.id = c.match_id
      WHERE c.kind = 'match' AND (m.team1_id IN (SELECT team_id FROM my_teams) OR m.team2_id IN (SELECT team_id FROM my_teams))
    UNION SELECT c.id FROM conversations c JOIN matches m ON m.id = c.match_id JOIN events e ON e.id = m.event_id
      WHERE c.kind = 'match' AND c.last_message_at IS NOT NULL
        AND (e.organizer_id = ?1 OR EXISTS (SELECT 1 FROM event_admins ea WHERE ea.event_id = e.id AND ea.user_id = ?1))
  )`;

/** Unread messages across all of a player's conversations (for the menu). */
export async function unreadMessages(db: D1Database, userId: number) {
  const r = await db
    .prepare(
      `WITH ${ACCESSIBLE}
       SELECT COUNT(*) AS n FROM messages msg
         JOIN acc ON acc.id = msg.conversation_id
         LEFT JOIN chat_reads r ON r.conversation_id = msg.conversation_id AND r.user_id = ?1
        WHERE msg.sender_id != ?1 AND msg.deleted_at IS NULL AND msg.created_at > COALESCE(r.last_read_at, 0)`,
    )
    .bind(userId)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/** Makes sure every team the player is on, and every open match of theirs, has a chat. */
async function ensureChats(db: D1Database, userId: number) {
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO conversations (kind, team_id, created_at)
         SELECT 'team', team_id, ?2 FROM team_members WHERE user_id = ?1`,
      )
      .bind(userId, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO conversations (kind, match_id, created_at)
         SELECT 'match', m.id, ?2 FROM matches m
          WHERE m.status = 'pending' AND m.is_bye = 0 AND m.team1_id IS NOT NULL AND m.team2_id IS NOT NULL
            AND (m.team1_id IN (SELECT team_id FROM team_members WHERE user_id = ?1 UNION SELECT id FROM teams WHERE solo_user_id = ?1)
              OR m.team2_id IN (SELECT team_id FROM team_members WHERE user_id = ?1 UNION SELECT id FROM teams WHERE solo_user_id = ?1))`,
      )
      .bind(userId, now),
  ]);
}

async function isBlocked(db: D1Database, a: number, b: number) {
  const r = await db
    .prepare("SELECT blocker_id FROM user_blocks WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1)")
    .bind(a, b)
    .all<{ blocker_id: number }>();
  return { by_me: r.results.some((x) => x.blocker_id === a), by_them: r.results.some((x) => x.blocker_id === b) };
}

/** What the player can do in a conversation, plus how to show it. Null if they can't see it. */
async function describe(db: D1Database, user: User, conv: Conversation) {
  if (conv.kind === "dm") {
    if (conv.user_a !== user.id && conv.user_b !== user.id) return null;
    const otherId = conv.user_a === user.id ? conv.user_b! : conv.user_a!;
    const other = await db.prepare("SELECT id, username, avatar_at FROM users WHERE id = ?").bind(otherId).first<{ id: number; username: string; avatar_at: number | null }>();
    const blocked = await isBlocked(db, user.id, otherId);
    return {
      title: other?.username ?? "Deleted player",
      subtitle: "Direct message",
      other,
      link: other ? `/player?u=${encodeURIComponent(other.username)}` : null,
      blocked,
      can_send: !!other && !blocked.by_me && !blocked.by_them,
      send_note: blocked.by_me ? "You blocked this player. Unblock them to send messages." : blocked.by_them ? "You can't message this player." : null,
    };
  }
  if (conv.kind === "team") {
    const team = await db
      .prepare(
        `SELECT t.id, t.name, t.tag, t.logo_at, EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = t.id AND m.user_id = ?2) AS member
           FROM teams t WHERE t.id = ?1`,
      )
      .bind(conv.team_id, user.id)
      .first<{ id: number; name: string; tag: string; logo_at: number | null; member: number }>();
    if (!team?.member) return null;
    return { title: `${team.name} team chat`, subtitle: `[${team.tag}] members only`, team, link: `/team?id=${team.id}`, can_send: true, send_note: null };
  }
  const m = await db
    .prepare(
      `SELECT m.id, m.event_id, m.team1_id, m.team2_id, m.status, e.name AS event_name, e.organizer_id,
              t1.name AS team1_name, t1.tag AS team1_tag, t2.name AS team2_name, t2.tag AS team2_tag,
              (EXISTS (SELECT 1 FROM team_members tm WHERE tm.user_id = ?2 AND tm.team_id IN (m.team1_id, m.team2_id))
                OR EXISTS (SELECT 1 FROM teams st WHERE st.solo_user_id = ?2 AND st.id IN (m.team1_id, m.team2_id))) AS player,
              EXISTS (SELECT 1 FROM event_admins ea WHERE ea.event_id = m.event_id AND ea.user_id = ?2) AS event_admin
         FROM matches m JOIN events e ON e.id = m.event_id
         LEFT JOIN teams t1 ON t1.id = m.team1_id LEFT JOIN teams t2 ON t2.id = m.team2_id
        WHERE m.id = ?1`,
    )
    .bind(conv.match_id, user.id)
    .first<{
      id: number; event_id: number; team1_id: number | null; team2_id: number | null; status: string; event_name: string; organizer_id: number;
      team1_name: string | null; team1_tag: string | null; team2_name: string | null; team2_tag: string | null; player: number; event_admin: number;
    }>();
  if (!m) return null;
  const official = m.organizer_id === user.id || !!m.event_admin;
  if (!m.player && !official) return null;
  return {
    title: `${m.team1_tag ?? "TBD"} vs ${m.team2_tag ?? "TBD"}`,
    subtitle: `Match chat · ${m.event_name}${official && !m.player ? " · you're running this event" : ""}`,
    match: m,
    link: `/event?id=${m.event_id}`,
    can_send: true,
    send_note: null,
  };
}

/** The Discord DM for a new chat message: who, where, and the start of the message. */
function discordText(from: string, kind: string, info: { title: string; subtitle: string }, body: string) {
  const preview = body.length > 200 ? `${body.slice(0, 200)}…` : body;
  const where = kind === "dm" ? "sent you a message" : kind === "team" ? `in ${info.title}` : `in the ${info.title} match chat (${info.subtitle.replace(/^Match chat · /, "").replace(/ · you're running this event$/, "")})`;
  return `**${from}** ${where}:\n> ${preview.replace(/\n/g, "\n> ")}`;
}

async function loadConversation(db: D1Database, id: number) {
  return db.prepare("SELECT id, kind, user_a, user_b, team_id, match_id FROM conversations WHERE id = ?").bind(id).first<Conversation>();
}

// ---- Conversation list ----
messages.get("/chats", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  await ensureChats(db, user.id);
  const since = Date.now() - MATCH_CHAT_DAYS * 86_400_000;
  const rows = (
    await db
      .prepare(
        `WITH ${ACCESSIBLE}
         SELECT c.id, c.kind, c.last_message_at, c.created_at,
                -- direct message: the other player
                ou.username AS other_username, ou.id AS other_id, ou.avatar_at AS other_avatar_at,
                -- team chat
                t.id AS team_id, t.name AS team_name, t.tag AS team_tag, t.logo_at AS team_logo_at,
                -- match chat
                m.id AS match_id, m.status AS match_status, m.event_id, e.name AS event_name,
                t1.tag AS team1_tag, t2.tag AS team2_tag,
                (SELECT body FROM messages x WHERE x.conversation_id = c.id AND x.deleted_at IS NULL ORDER BY x.created_at DESC LIMIT 1) AS last_body,
                (SELECT u.username FROM messages x JOIN users u ON u.id = x.sender_id WHERE x.conversation_id = c.id AND x.deleted_at IS NULL ORDER BY x.created_at DESC LIMIT 1) AS last_sender,
                (SELECT COUNT(*) FROM messages x WHERE x.conversation_id = c.id AND x.sender_id != ?1 AND x.deleted_at IS NULL
                   AND x.created_at > COALESCE((SELECT last_read_at FROM chat_reads r WHERE r.conversation_id = c.id AND r.user_id = ?1), 0)) AS unread
           FROM conversations c JOIN acc ON acc.id = c.id
           LEFT JOIN users ou ON c.kind = 'dm' AND ou.id = CASE WHEN c.user_a = ?1 THEN c.user_b ELSE c.user_a END
           LEFT JOIN teams t ON c.kind = 'team' AND t.id = c.team_id
           LEFT JOIN matches m ON c.kind = 'match' AND m.id = c.match_id
           LEFT JOIN events e ON e.id = m.event_id
           LEFT JOIN teams t1 ON t1.id = m.team1_id LEFT JOIN teams t2 ON t2.id = m.team2_id
          WHERE (c.kind != 'match' OR m.status = 'pending' OR c.last_message_at > ?2)
            AND (c.kind != 'dm' OR c.last_message_at IS NOT NULL)
          ORDER BY COALESCE(c.last_message_at, 0) DESC, c.kind = 'match', c.id DESC
          LIMIT 300`,
      )
      .bind(user.id, since)
      .all<Record<string, unknown>>()
  ).results;
  return c.json({ chats: rows, banned: isBanned(user.banned_until) });
});

// ---- Open (or find) a chat ----
messages.post("/chats/dm", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  const username = String((await readJson(c)).username ?? "").trim();
  const other = await db.prepare("SELECT id, username FROM users WHERE username = ? COLLATE NOCASE").bind(username).first<{ id: number; username: string }>();
  if (!other) return fail(c, 404, "No player with that username.");
  if (other.id === user.id) return fail(c, 400, "You can't message yourself.");
  const [a, b] = user.id < other.id ? [user.id, other.id] : [other.id, user.id];
  await db.prepare("INSERT OR IGNORE INTO conversations (kind, user_a, user_b, created_at) VALUES ('dm', ?, ?, ?)").bind(a, b, Date.now()).run();
  const row = await db.prepare("SELECT id FROM conversations WHERE kind = 'dm' AND user_a = ? AND user_b = ?").bind(a, b).first<{ id: number }>();
  return c.json({ id: row!.id });
});

messages.get("/chats/team/:teamId", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  const teamId = Number(c.req.param("teamId"));
  const member = await db.prepare("SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?").bind(teamId, user.id).first();
  if (!member) return fail(c, 403, "Only the team's players can see its chat.");
  await db.prepare("INSERT OR IGNORE INTO conversations (kind, team_id, created_at) VALUES ('team', ?, ?)").bind(teamId, Date.now()).run();
  const row = await db.prepare("SELECT id FROM conversations WHERE kind = 'team' AND team_id = ?").bind(teamId).first<{ id: number }>();
  return c.json({ id: row!.id });
});

messages.get("/chats/match/:matchId", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  const matchId = Number(c.req.param("matchId"));
  const m = await db
    .prepare(
      `SELECT m.id, m.team1_id, m.team2_id, m.is_bye,
              (EXISTS (SELECT 1 FROM team_members tm WHERE tm.user_id = ?2 AND tm.team_id IN (m.team1_id, m.team2_id))
                OR EXISTS (SELECT 1 FROM teams st WHERE st.solo_user_id = ?2 AND st.id IN (m.team1_id, m.team2_id))) AS player,
              (e.organizer_id = ?2 OR EXISTS (SELECT 1 FROM event_admins ea WHERE ea.event_id = m.event_id AND ea.user_id = ?2)) AS official
         FROM matches m JOIN events e ON e.id = m.event_id WHERE m.id = ?1`,
    )
    .bind(matchId, user.id)
    .first<{ id: number; team1_id: number | null; team2_id: number | null; is_bye: number; player: number; official: number }>();
  if (!m) return fail(c, 404, "Match not found.");
  if (!m.team1_id || !m.team2_id || m.is_bye) return fail(c, 400, "This match doesn't have two teams yet.");
  if (!m.player && !m.official) return fail(c, 403, "Only the two teams and the event's host and admins can see this match chat.");
  await db.prepare("INSERT OR IGNORE INTO conversations (kind, match_id, created_at) VALUES ('match', ?, ?)").bind(matchId, Date.now()).run();
  const row = await db.prepare("SELECT id FROM conversations WHERE kind = 'match' AND match_id = ?").bind(matchId).first<{ id: number }>();
  return c.json({ id: row!.id });
});

// ---- Read a conversation (and mark it read) ----
messages.get("/chats/:id", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  const conv = await loadConversation(db, Number(c.req.param("id")));
  const info = conv && (await describe(db, user, conv));
  if (!conv || !info) return fail(c, 404, "Conversation not found.");
  const rows = (
    await db
      .prepare(
        `SELECT * FROM (
           SELECT msg.id, msg.body, msg.created_at, msg.deleted_at, msg.sender_id, u.username, u.avatar_at
             FROM messages msg JOIN users u ON u.id = msg.sender_id
            WHERE msg.conversation_id = ? ORDER BY msg.created_at DESC LIMIT ?
         ) ORDER BY created_at`,
      )
      .bind(conv.id, PAGE)
      .all<{ id: number; body: string; created_at: number; deleted_at: number | null; sender_id: number; username: string; avatar_at: number | null }>()
  ).results;
  await db
    .prepare("INSERT INTO chat_reads (conversation_id, user_id, last_read_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET last_read_at = excluded.last_read_at")
    .bind(conv.id, user.id, Date.now())
    .run();
  const banned = isBanned(user.banned_until);
  return c.json({
    chat: {
      id: conv.id,
      kind: conv.kind,
      ...info,
      can_send: info.can_send && !banned,
      send_note: banned ? `You're banned ${banLength(user.banned_until!)}, so you can read messages but can't send them.` : info.send_note,
    },
    messages: rows.map((m) => ({
      id: m.id,
      body: m.deleted_at ? null : m.body,
      deleted: !!m.deleted_at,
      created_at: m.created_at,
      sender: { id: m.sender_id, username: m.username, avatar_at: m.avatar_at },
      mine: m.sender_id === user.id,
    })),
  });
});

// ---- Send ----
messages.post("/chats/:id/messages", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  if (isBanned(user.banned_until)) return fail(c, 403, `You're banned ${banLength(user.banned_until!)}, so you can't send messages.`);
  const conv = await loadConversation(db, Number(c.req.param("id")));
  const info = conv && (await describe(db, user, conv));
  if (!conv || !info) return fail(c, 404, "Conversation not found.");
  if (!info.can_send) return fail(c, 403, info.send_note ?? "You can't send messages here.");
  const body = String((await readJson(c)).body ?? "").trim();
  if (!body) return fail(c, 400, "Type a message first.");
  if (body.length > MAX_MESSAGE) return fail(c, 400, `Messages can be at most ${MAX_MESSAGE} characters.`);
  const now = Date.now();
  const recent = await db
    .prepare("SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND created_at > ?")
    .bind(user.id, now - RATE_LIMIT.perMs)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= RATE_LIMIT.count) return fail(c, 429, "You're sending messages too fast. Wait a minute and try again.");
  await db.batch([
    db.prepare("INSERT INTO messages (conversation_id, sender_id, body, created_at) VALUES (?, ?, ?, ?)").bind(conv.id, user.id, body, now),
    db.prepare("UPDATE conversations SET last_message_at = ? WHERE id = ?").bind(now, conv.id),
    db
      .prepare("INSERT INTO chat_reads (conversation_id, user_id, last_read_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET last_read_at = excluded.last_read_at")
      .bind(conv.id, user.id, now),
    // Linked players get a Discord DM (one per burst of unread messages; see discord.ts).
    messageAlert(db, conv, user.id, discordText(user.username, conv.kind, info, body), now),
  ]);
  return c.json({ ok: true }, 201);
});

// ---- Delete your own message ----
messages.delete("/messages/:id", async (c) => {
  const user = c.get("user")!;
  const r = await c.env.DB.prepare("UPDATE messages SET deleted_at = ? WHERE id = ? AND sender_id = ? AND deleted_at IS NULL")
    .bind(Date.now(), Number(c.req.param("id")), user.id)
    .run();
  if (!r.meta.changes) return fail(c, 404, "You can only delete your own messages.");
  return c.json({ ok: true });
});

// ---- Report a message to the site admins ----
messages.post("/messages/:id/report", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  const msg = await db
    .prepare("SELECT id, conversation_id, sender_id, deleted_at FROM messages WHERE id = ?")
    .bind(Number(c.req.param("id")))
    .first<{ id: number; conversation_id: number; sender_id: number; deleted_at: number | null }>();
  const conv = msg && (await loadConversation(db, msg.conversation_id));
  if (!msg || !conv || msg.deleted_at || !(await describe(db, user, conv))) return fail(c, 404, "Message not found.");
  if (msg.sender_id === user.id) return fail(c, 400, "You can't report your own message.");
  const reason = String((await readJson(c)).reason ?? "").trim().slice(0, 300);
  const r = await db
    .prepare("INSERT OR IGNORE INTO message_reports (message_id, reporter_id, reason, created_at) VALUES (?, ?, ?, ?)")
    .bind(msg.id, user.id, reason, Date.now())
    .run();
  if (!r.meta.changes) return fail(c, 409, "You've already reported this message.");
  await db
    .prepare("INSERT INTO notifications (user_id, message, link, created_at) SELECT id, ?, '/admin#reports', ? FROM users WHERE is_admin = 1")
    .bind(`${user.username} reported a message. Check Reported messages on the Admin page.`, Date.now())
    .run();
  return c.json({ ok: true }, 201);
});

// ---- Blocking (direct messages and friend requests) ----
messages.get("/blocks", async (c) => {
  const user = c.get("user")!;
  const rows = await c.env.DB.prepare(
    "SELECT u.id, u.username FROM user_blocks b JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY u.username COLLATE NOCASE",
  )
    .bind(user.id)
    .all();
  return c.json({ blocked: rows.results });
});

messages.post("/blocks", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  const username = String((await readJson(c)).username ?? "").trim();
  const other = await db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").bind(username).first<{ id: number }>();
  if (!other) return fail(c, 404, "No player with that username.");
  if (other.id === user.id) return fail(c, 400, "You can't block yourself.");
  // Blocking also ends any friendship and friend requests between the two.
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)").bind(user.id, other.id, Date.now()),
    ...unfriendStatements(db, user.id, other.id),
  ]);
  return c.json({ ok: true });
});

messages.delete("/blocks/:username", async (c) => {
  const db = c.env.DB;
  const user = c.get("user")!;
  const other = await db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").bind(c.req.param("username")).first<{ id: number }>();
  if (other) await db.prepare("DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?").bind(user.id, other.id).run();
  return c.json({ ok: true });
});
