import { can } from "./perms";
import { Hono } from "hono";
import type { Context } from "hono";
import { randomToken } from "./crypto";
import type { AppEnv, Env } from "./types";
import { fail, readJson } from "./util";
import { sendSitePost } from "./sitediscord";
import { sendApplyPost } from "./applydiscord";

// Discord alerts.
//
// 1. Channel webhooks (no setup needed by the site): a team owner pastes a Discord webhook URL on
//    the team's Manage tab, and a host pastes one on the event page. Team alerts (match ready,
//    match times, no-shows, forfeits, check-in) post in the team's channel; host alerts (disputed
//    scores and no-shows, check-in closed) and announcements post in the event's channel.
// 2. Linked accounts: players press "Connect Discord" in Settings (needs DISCORD_CLIENT_ID and
//    DISCORD_CLIENT_SECRET). Linked players are @mentioned in those channel posts, and if the bot
//    is set up (DISCORD_BOT_TOKEN) every site notification is also sent to them as a Discord DM,
//    plus team invites. With DISCORD_GUILD_ID set, linking also adds them to the site's server so
//    the bot can DM them.
//
// Alerts are queued in discord_outbox (channel posts and invite DMs) or read from notifications
// (DMs), and sent right after the request that made them and by the one-minute cron.

export const discord = new Hono<AppEnv>();

const DISCORD = "https://discord.com/api/v10";
export const api = (env: Env) => (env.DISCORD_API ?? DISCORD).replace(/\/$/, "");
export const BRAND = "Crowned Arena";
export const COLOR = 0xf5a623;
const LIVE_COLOR = 0xe91916;
/** Alerts older than this aren't sent any more (e.g. after Discord was down for a while). */
export const STALE_MS = 2 * 60 * 60_000;

// https://discord.com/api/webhooks/<id>/<token> (also discordapp.com, ptb./canary., and /api/v10/).
const WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/(\d{15,25})\/([A-Za-z0-9_-]{20,200})\/?$/;

/** A pasted webhook URL as "id/token", or null if it isn't a Discord webhook URL. */
export function parseWebhook(raw: unknown): string | null {
  const m = WEBHOOK_RE.exec(String(raw ?? "").trim().split("?")[0]);
  return m ? `${m[1]}/${m[2]}` : null;
}

const webhookUrl = (env: Env, hook: string) => `${api(env)}/webhooks/${hook}?wait=true`;

// ---- Queueing alerts (used next to the on-site notifications) ----

// ---- Alert types: each can go to the main channel, its own channel, or be off ----

// Each type can be split further: a sub-alert (key "<type>_<sub>", e.g. "matches_ready") can go to
// its own channel or be off. A sub-alert that isn't set follows its type, which follows the main channel.
export const ALERT_TYPES = {
  team: [
    { key: "matches", label: "Match alerts", hint: "Match ready, match times, no-shows, check-in", subs: [
      { key: "ready", label: "Match ready" },
      { key: "times", label: "Match times" },
      { key: "noshows", label: "No-shows and forfeits" },
      { key: "checkin", label: "Check-in" },
    ] },
    { key: "results", label: "Results", hint: "Final scores of your matches", subs: [
      { key: "wins", label: "Wins" },
      { key: "losses", label: "Losses" },
    ] },
    { key: "signups", label: "Sign-ups", hint: "Event entries, approvals, playoffs, new seasons", subs: [
      { key: "entries", label: "Entries and approvals" },
      { key: "playoffs", label: "Made the playoffs" },
      { key: "seasons", label: "New seasons" },
    ] },
  ],
  event: [
    { key: "news", label: "Announcements", hint: "Announcements, start, check-in open, playoffs, casts", subs: [
      { key: "announcements", label: "Announcements" },
      { key: "start", label: "Event start and playoffs" },
      { key: "checkin", label: "Check-in open" },
      { key: "casts", label: "Casts" },
    ] },
    { key: "results", label: "Results", hint: "Every final score", subs: [
      { key: "regular", label: "League weeks" },
      { key: "bracket", label: "Playoffs and brackets" },
    ] },
    { key: "staff", label: "Host alerts", hint: "Disputes, no-shows, sign-up requests (@mentions you and event admins)", subs: [
      { key: "disputes", label: "Score disputes" },
      { key: "noshows", label: "No-show disputes" },
      { key: "signups", label: "Sign-up requests" },
      { key: "checkin", label: "Check-in closed" },
    ] },
  ],
  eights: [
    { key: "pops", label: "Queue pops", hint: "@mentions the 8 players", subs: [] },
    { key: "matches", label: "Teams", hint: "Line-ups when a match starts", subs: [] },
    { key: "results", label: "Results", hint: "Final scores and disputes", subs: [
      { key: "finals", label: "Final scores" },
      { key: "disputes", label: "Disputes" },
    ] },
  ],
  // Ranked (src/ranked.ts), set on the Ranked page's Manage tab.
  ranked: [
    { key: "pops", label: "Queue pops", hint: "@mentions the 8 players", subs: [] },
    { key: "matches", label: "Matches", hint: "Teams when a match starts, then the map the players voted for", subs: [
      { key: "teams", label: "Teams" },
      { key: "map", label: "Map vote result" },
    ] },
    { key: "results", label: "Results", hint: "Final scores and disputes", subs: [
      { key: "finals", label: "Final scores" },
      { key: "disputes", label: "Disputes" },
    ] },
  ],
  // The site's own Discord server (Admin > Site settings > Discord, src/sitediscord.ts).
  site: [
    { key: "scrims", label: "Scrim Finder", hint: "New scrims, marked taken or cancelled later", subs: [] },
    { key: "freeagents", label: "Free agents", hint: "Players who switch on Looking for team (once a day at most)", subs: [] },
    { key: "recruiting", label: "Teams recruiting", hint: "Teams looking for an SMG, AR or Flex, marked filled or closed later", subs: [] },
    { key: "sponsors", label: "Sponsors", hint: "New sponsors with their logo, and the pinned sponsor list", subs: [] },
  ],
  // New applications on the Apply page (its Edit tab, site owner only; src/applydiscord.ts).
  apply: [
    { key: "staff", label: "Staff", hint: "Staff applications, with the role they want", subs: [] },
    { key: "host", label: "Host", hint: "Players asking to host leagues or tournaments", subs: [] },
    { key: "partner", label: "Partner", hint: "Partnered host applications", subs: [] },
    { key: "caster", label: "Caster", hint: "Caster applications", subs: [] },
    { key: "sponsor", label: "Sponsor", hint: "\"Become a sponsor\" applications", subs: [] },
  ],
  // A player's own alert channel (Settings > Discord). Sorted by playerAlertType().
  player: [
    { key: "matches", label: "Matches", hint: "Match ready, times, scores, disputes, no-shows, check-in, 8s", subs: [
      { key: "ready", label: "Match ready" },
      { key: "times", label: "Match times" },
      { key: "scores", label: "Scores and disputes" },
      { key: "noshows", label: "No-shows and forfeits" },
      { key: "checkin", label: "Check-in" },
      { key: "eights", label: "8s" },
      { key: "ranked", label: "Ranked" },
    ] },
    { key: "events", label: "Events", hint: "Sign-ups, announcements, playoffs, casts", subs: [
      { key: "signups", label: "Sign-ups and approvals" },
      { key: "announcements", label: "Announcements" },
      { key: "playoffs", label: "Event start and playoffs" },
      { key: "casts", label: "Casts" },
    ] },
    { key: "teams", label: "Teams & scrims", hint: "Team news, accepted scrims and teams recruiting your role", subs: [
      { key: "news", label: "Team news" },
      { key: "scrims", label: "Scrims" },
      { key: "recruiting", label: "Teams recruiting" },
    ] },
    { key: "other", label: "Everything else", hint: "Friends, achievements, staff and account", subs: [
      { key: "friends", label: "Friends" },
      { key: "achievements", label: "Achievements" },
      { key: "staff", label: "Staff and applications" },
      { key: "account", label: "Account" },
    ] },
  ],
} as const;
export type RouteKind = keyof typeof ALERT_TYPES;
type Entry<K extends RouteKind> = (typeof ALERT_TYPES)[K][number];
/** A type ("matches") or one of its sub-alerts ("matches_ready"). */
export type RouteKey<K extends RouteKind> = Entry<K> extends infer E
  ? E extends { key: infer P extends string; subs: readonly (infer S)[] }
    ? P | (S extends { key: infer Q extends string } ? `${P}_${Q}` : never)
    : never
  : never;
export type TeamAlertType = RouteKey<"team">;
export type EventAlertType = RouteKey<"event">;
export type EightsAlertType = RouteKey<"eights">;
export type RankedAlertType = RouteKey<"ranked">;
export type PlayerAlertType = RouteKey<"player">;
export type SiteAlertType = RouteKey<"site">;

/** The main type of a route key: "matches_ready" -> "matches". */
export const parentType = (type: string) => type.split("_")[0];

/** Is this a type or sub-alert of this kind? */
export function isRouteKey(kind: RouteKind, type: string) {
  const [p, sub, extra] = type.split("_");
  if (extra !== undefined) return false;
  const t = (ALERT_TYPES[kind] as readonly { key: string; subs: readonly { key: string }[] }[]).find((x) => x.key === p);
  return !!t && (sub === undefined || t.subs.some((s) => s.key === sub));
}

/** Which type (and sub-alert) a player's notification is, from where it links and its wording. */
export function playerAlertType(link: string, message: string): PlayerAlertType {
  const m = message;
  if (/^\/(?:8s-match|8s)(?:[?#/]|$)/.test(link)) return "matches_eights";
  if (/^\/(?:ranked-match|ranked)(?:[?#/]|$)/.test(link)) return "matches_ranked";
  if (/check-?in/i.test(m)) return "matches_checkin";
  if (/^\/match(?:[?#/]|$)/.test(link)) {
    if (/🎙|\bcast/i.test(m)) return "events_casts";
    if (/no-show|forfeit|didn't show/i.test(m)) return "matches_noshows";
    if (/match time|proposed/i.test(m)) return "matches_times";
    if (/\bready\b|veto/i.test(m)) return "matches_ready";
    if (/score|report|confirm|disput|\bbeat\b|\bwon\b|result/i.test(m)) return "matches_scores";
    return "matches";
  }
  if (/^\/(?:event|events|series|watch)(?:[?#/]|$)/.test(link)) {
    if (/#announcements/.test(link) || m.startsWith("📣")) return "events_announcements";
    if (/^\/watch/.test(link) || /🎙|\bcast/i.test(m)) return "events_casts";
    if (/no-show|forfeit/i.test(m)) return "matches_noshows";
    if (/disput|score/i.test(m)) return "matches_scores";
    if (/sign(?:-| )?up|approv|declin|entered|registration/i.test(m)) return "events_signups";
    if (/playoff|bracket|has started|started/i.test(m)) return "events_playoffs";
    return "events";
  }
  if (/^\/scrims(?:[?#/]|$)/.test(link)) return "teams_scrims";
  if (/^\/free-agents(?:[?#/]|$)/.test(link)) return "teams_recruiting";
  if (/^\/team(?:[?#/]|$)/.test(link)) return "teams_news";
  if (/^\/friends(?:[?#/]|$)/.test(link) || /friend request/i.test(m)) return "other_friends";
  if (/#achievements/.test(link) || /achievement/i.test(m)) return "other_achievements";
  if (/^\/(?:admin|apply|contact|sponsors)(?:[?#/]|$)/.test(link)) return "other_staff";
  if (/^\/(?:settings|dashboard)(?:[?#/]|$)/.test(link) || /\bban|password|email|username/i.test(m)) return "other_account";
  return "other";
}

/** Where a kind's routes are kept (8s keeps them in app_state). */
const ROUTE_COLUMN = { team: ["teams", "discord_routes"], event: ["events", "discord_routes"], player: ["users", "discord_alert_routes"] } as const;
/** { type: "off" | bot channel value }. A type that isn't listed uses the main channel. */
export type Routes = Record<string, string>;
export function parseRoutes(raw: string | null | undefined): Routes {
  try {
    const r = JSON.parse(raw ?? "{}");
    return r && typeof r === "object" && !Array.isArray(r) ? (r as Routes) : {};
  } catch {
    return {};
  }
}

/**
 * Where one alert goes, and which route key picked it (null = the main channel): a sub-alert's own
 * channel, else its type's channel, else the main channel. Off (the type or the sub-alert) = nowhere.
 */
export function resolveRoute(main: string | null, routes: Routes, type: string | null): { target: string | null; key: string | null } {
  if (!main || !type) return { target: main, key: null };
  const parent = parentType(type);
  if (routes[parent] === "off" || routes[type] === "off") return { target: null, key: null };
  for (const key of type === parent ? [parent] : [type, parent]) {
    const r = routes[key];
    if (r && botChannel(r)) return { target: r, key };
  }
  return { target: main, key: null };
}
export const routeTarget = (main: string | null, routes: Routes, type: string | null) => resolveRoute(main, routes, type).target;

/** SQL: neither the alert's type nor its sub-alert is switched off. ?A = parent, ?B = full key. */
const notOff = (col: string, parent: string, full: string) =>
  `COALESCE(json_extract(${col}, '$.' || ${parent}), '') != 'off' AND COALESCE(json_extract(${col}, '$.' || ${full}), '') != 'off'`;

/** Post in a team's Discord channel, if the team has one. Linked owner, captain, coach (and a tournament's picked players) are @mentioned. */
export function teamAlert(db: D1Database, type: TeamAlertType, teamId: number, eventId: number | null, message: string, link: string, mention = true) {
  return db
    .prepare(
      `INSERT INTO discord_outbox (kind, target_id, event_id, message, link, mention, alert_type, created_at)
       SELECT 'team', id, ?, ?, ?, ?, ?, ? FROM teams WHERE id = ? AND discord_webhook IS NOT NULL
          AND ${notOff("discord_routes", "?", "?")}`,
    )
    .bind(eventId, message, link, mention ? 1 : 0, type, Date.now(), teamId, parentType(type), type);
}

/** Post in an event's Discord channel, if the host added one. mention = @ the host and event admins. */
export function eventAlert(db: D1Database, type: EventAlertType, eventId: number, message: string, link: string, mention = true) {
  return db
    .prepare(
      `INSERT INTO discord_outbox (kind, target_id, event_id, message, link, mention, alert_type, created_at)
       SELECT 'event', id, id, ?, ?, ?, ?, ? FROM events WHERE id = ? AND discord_webhook IS NOT NULL
          AND ${notOff("discord_routes", "?", "?")}`,
    )
    .bind(message, link, mention ? 1 : 0, type, Date.now(), eventId, parentType(type), type);
}

/** A Discord DM for something that isn't an on-site notification (team invites). Only queued for linked players. */
export function userAlert(db: D1Database, userId: number, message: string, link: string) {
  return db
    .prepare(
      `INSERT INTO discord_outbox (kind, target_id, message, link, created_at)
       SELECT 'user', id, ?, ?, ? FROM users WHERE id = ? AND discord_id IS NOT NULL AND discord_dm = 1`,
    )
    .bind(message, link, Date.now(), userId);
}

/**
 * A Discord DM when someone messages a player on the site (direct message, team chat or match
 * chat). To avoid a DM per message, it's only sent when the player has nothing unread in that
 * chat from before this message, so a burst of messages gives one DM until they read it.
 */
export function messageAlert(db: D1Database, conv: { id: number; kind: string; user_a: number | null; user_b: number | null; team_id: number | null; match_id: number | null },
  senderId: number, message: string, sentAt: number) {
  return db
    .prepare(
      `INSERT INTO discord_outbox (kind, target_id, message, link, created_at)
       SELECT 'user', u.id, ?1, ?2, ?3 FROM users u
        WHERE u.discord_id IS NOT NULL AND u.discord_dm = 1 AND u.discord_msg = 1 AND u.id != ?4
          AND u.id IN (
            SELECT ?5 WHERE ?6 = 'dm' UNION SELECT ?7 WHERE ?6 = 'dm'
            UNION SELECT user_id FROM team_members WHERE ?6 = 'team' AND team_id = ?8
            UNION SELECT tm.user_id FROM matches m JOIN team_members tm ON tm.team_id IN (m.team1_id, m.team2_id) WHERE ?6 = 'match' AND m.id = ?9
            UNION SELECT t.solo_user_id FROM matches m JOIN teams t ON t.id IN (m.team1_id, m.team2_id) WHERE ?6 = 'match' AND m.id = ?9)
          AND NOT EXISTS (
            SELECT 1 FROM messages x WHERE x.conversation_id = ?10 AND x.sender_id != u.id AND x.deleted_at IS NULL AND x.created_at < ?3
               AND x.created_at > COALESCE((SELECT last_read_at FROM chat_reads r WHERE r.conversation_id = ?10 AND r.user_id = u.id), 0))
          AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = u.id AND b.blocked_id = ?4)`,
    )
    .bind(message, `/inbox?c=${conv.id}`, sentAt, senderId, conv.user_a, conv.kind, conv.user_b, conv.team_id, conv.match_id, conv.id);
}

// ---- Sending ----

let knownOrigin: string | null = null;

/** The site's address for links. Remembered from requests so the cron can use it too. */
export async function siteOrigin(env: Env, fromRequest?: string) {
  if (env.SITE_URL) return env.SITE_URL.replace(/\/$/, "");
  if (fromRequest && fromRequest !== knownOrigin && /^https:\/\//.test(fromRequest)) {
    knownOrigin = fromRequest;
    await env.DB.prepare("INSERT INTO app_state (key, value) VALUES ('site_origin', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1")
      .bind(fromRequest)
      .run();
  }
  if (fromRequest) return fromRequest;
  if (knownOrigin) return knownOrigin;
  const r = await env.DB.prepare("SELECT value FROM app_state WHERE key = 'site_origin'").first<{ value: string }>();
  return (knownOrigin = r?.value ?? "");
}

/** A site path made into a full link (alerts can also carry a full https link, like a Twitch stream). */
function fullUrl(link: string, origin: string) {
  if (/^https:\/\//.test(link)) return link;
  return link && origin ? `${origin}${link}` : "";
}

function embed(message: string, link: string, origin: string) {
  const url = fullUrl(link, origin) || undefined;
  // "🔴 LIVE NOW" alerts are red so they stand out from the gold ones.
  const live = message.startsWith("🔴");
  return {
    color: live ? LIVE_COLOR : COLOR,
    description: message,
    ...(url ? { url, title: /^https:\/\/(www\.)?twitch\.tv\//.test(link) ? "🔴 Watch live on Twitch" : link.startsWith("/match") || link.startsWith("/8s-match") ? "Open the match" : link.startsWith("/event") ? "Open the event" : link.startsWith("/team") ? "Open the team" : link.startsWith("/inbox") ? "Open the chat" : "Open on the site" } : {}),
    footer: { text: BRAND },
  };
}

export type Sent = { ok: true } | { ok: false; retry: boolean; gone: boolean; status: number };

export async function post(url: string, body: unknown, auth?: string): Promise<Sent> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify(body),
    });
    if (res.ok) return { ok: true };
    return { ok: false, retry: res.status === 429 || res.status >= 500, gone: res.status === 404 || res.status === 401, status: res.status };
  } catch {
    return { ok: false, retry: true, gone: false, status: 0 };
  }
}

// ---- Bot channels: a channel picked from a list, posted in by the site's bot (no webhook needed) ----

/** "ch:<server id>:<channel id>|<label>" -> its parts, or null for a webhook. */
export function botChannel(target: string | null) {
  const m = /^ch:(\d{15,25}):(\d{15,25})(?:\|([\s\S]*))?$/.exec(target ?? "");
  return m ? { guild: m[1], channel: m[2], label: m[3] ?? "" } : null;
}
export const botChannelValue = (guild: string, channel: string, label: string) => `ch:${guild}:${channel}|${label.slice(0, 120)}`;

/** Posts one message in a channel as the site's bot. 403/404 (bot removed, no access, channel gone) counts as gone. */
export async function sendChannel(env: Env, channel: string, message: string, link: string, origin: string, mentions: string[] = []): Promise<Sent> {
  if (!env.DISCORD_BOT_TOKEN) return { ok: false, retry: false, gone: false, status: 0 };
  const url = `${api(env)}/channels/${channel}/messages`;
  const auth = `Bot ${env.DISCORD_BOT_TOKEN}`;
  const ping = mentions.length ? mentions.map((id) => `<@${id}>`).join(" ") : "";
  const allowed = { parse: [], users: mentions.slice(0, 100) };
  let sent = await post(url, { content: ping || undefined, embeds: [embed(message, link, origin)], allowed_mentions: allowed }, auth);
  if (!sent.ok && sent.status === 403) {
    // The bot can often send messages but not "Embed Links" (servers that added it with the first
    // invite link never got that one). Send the same alert as plain text instead.
    const full = fullUrl(link, origin);
    const text = [ping, message, full ? `<${full}>` : ""].filter(Boolean).join("\n").slice(0, 2000);
    sent = await post(url, { content: text, allowed_mentions: allowed }, auth);
  }
  if (!sent.ok && (sent.status === 403 || sent.status === 404)) return { ...sent, gone: true };
  return sent;
}

/** Posts through whichever a target is: a bot channel or a webhook. */
export function sendTarget(env: Env, target: string, message: string, link: string, origin: string, mentions: string[] = []) {
  const ch = botChannel(target);
  return ch ? sendChannel(env, ch.channel, message, link, origin, mentions) : sendWebhook(env, target, message, link, origin, mentions);
}

/** Posts one message through a channel webhook, @mentioning the given Discord user ids. */
export function sendWebhook(env: Env, hook: string, message: string, link: string, origin: string, mentions: string[] = []) {
  return post(webhookUrl(env, hook), {
    username: BRAND,
    content: mentions.length ? mentions.map((id) => `<@${id}>`).join(" ") : undefined,
    embeds: [embed(message, link, origin)],
    allowed_mentions: { parse: [], users: mentions.slice(0, 100) },
  });
}

/** The bot's DM channel with a player, opened (and saved) the first time. A Sent failure when Discord refuses. */
export async function dmChannel(env: Env, user: { id: number; discord_id: string; discord_channel: string | null }): Promise<string | Sent> {
  if (user.discord_channel) return user.discord_channel;
  try {
    const res = await fetch(`${api(env)}/users/@me/channels`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
      body: JSON.stringify({ recipient_id: user.discord_id }),
    });
    if (!res.ok) return { ok: false, retry: res.status === 429 || res.status >= 500, gone: false, status: res.status };
    const channel = ((await res.json()) as { id: string }).id;
    await env.DB.prepare("UPDATE users SET discord_channel = ? WHERE id = ?").bind(channel, user.id).run();
    return channel;
  } catch {
    return { ok: false, retry: true, gone: false, status: 0 };
  }
}

/** Sends a DM from the site's bot, opening (and saving) the DM channel the first time. */
export async function sendDm(env: Env, user: { id: number; discord_id: string; discord_channel: string | null }, message: string, link: string, origin: string): Promise<Sent> {
  const token = env.DISCORD_BOT_TOKEN;
  if (!token) return { ok: false, retry: false, gone: false, status: 0 };
  const channel = await dmChannel(env, user);
  if (typeof channel !== "string") return channel;
  return post(`${api(env)}/channels/${channel}/messages`, { embeds: [embed(message, link, origin)], allowed_mentions: { parse: [] } }, `Bot ${token}`);
}

/** Linked Discord ids of a team's owner, captain and coach, plus the players it picked for the event. */
async function teamMentions(db: D1Database, teamId: number, eventId: number | null) {
  const r = await db
    .prepare(
      `SELECT DISTINCT u.discord_id FROM users u WHERE u.discord_id IS NOT NULL AND u.id IN (
         SELECT owner_id FROM teams WHERE id = ?1 UNION SELECT captain_id FROM teams WHERE id = ?1
         UNION SELECT coach_id FROM teams WHERE id = ?1 UNION SELECT solo_user_id FROM teams WHERE id = ?1
         UNION SELECT user_id FROM event_players WHERE event_id = ?2 AND team_id = ?1)`,
    )
    .bind(teamId, eventId ?? 0)
    .all<{ discord_id: string }>();
  return r.results.map((x) => x.discord_id);
}

/** Linked Discord ids of an event's host and event admins. */
async function officialMentions(db: D1Database, eventId: number) {
  const r = await db
    .prepare(
      `SELECT DISTINCT u.discord_id FROM users u WHERE u.discord_id IS NOT NULL AND u.id IN (
         SELECT organizer_id FROM events WHERE id = ?1 UNION SELECT user_id FROM event_admins WHERE event_id = ?1)`,
    )
    .bind(eventId)
    .all<{ discord_id: string }>();
  return r.results.map((x) => x.discord_id);
}

type OutboxRow = { id: number; kind: "team" | "event" | "user" | "eights" | "ranked" | "site" | "apply"; target_id: number; event_id: number | null; message: string; link: string; mention: number; alert_type: string | null; created_at: number; tries: number };

async function flushOutbox(env: Env, origin: string) {
  const db = env.DB;
  const now = Date.now();
  const rows = await db
    .prepare(
      `UPDATE discord_outbox SET claimed_at = ?1, tries = tries + 1
        WHERE id IN (SELECT id FROM discord_outbox WHERE claimed_at IS NULL ORDER BY id LIMIT 40)
        RETURNING id, kind, target_id, event_id, message, link, mention, alert_type, created_at, tries`,
    )
    .bind(now)
    .all<OutboxRow>();
  const retry: number[] = [];
  const wait: number[] = [];
  for (const row of rows.results.sort((a, b) => a.id - b.id)) {
    if (now - row.created_at > STALE_MS) continue;
    let sent: Sent;
    if (row.kind === "site") {
      // The site's own server (src/sitediscord.ts). "wait" = not ready yet (a new sponsor's logo is still uploading).
      const r = await sendSitePost(env, row, origin);
      if (r === "wait") { wait.push(row.id); continue; }
      sent = r;
    } else if (row.kind === "apply") {
      // New applications (src/applydiscord.ts).
      sent = await sendApplyPost(env, row, origin);
    } else if (row.kind === "user") {
      const u = await db
        .prepare("SELECT id, discord_id, discord_channel FROM users WHERE id = ? AND discord_id IS NOT NULL AND discord_dm = 1")
        .bind(row.target_id)
        .first<{ id: number; discord_id: string; discord_channel: string | null }>();
      if (!u) continue;
      sent = await sendDm(env, u, row.message, row.link, origin);
    } else if (row.kind === "eights" || row.kind === "ranked") {
      // The 8s channel (src/eights.ts) or the Ranked channel (src/ranked.ts). event_id holds the match id;
      // pops @mention its linked players.
      const pre = row.kind;
      const st = await db.prepare("SELECT key, value FROM app_state WHERE key IN (?, ?)").bind(`${pre}_webhook`, `${pre}_routes`).all<{ key: string; value: string }>();
      const main = st.results.find((x) => x.key === `${pre}_webhook`)?.value ?? null;
      const routes = parseRoutes(st.results.find((x) => x.key === `${pre}_routes`)?.value);
      const { target, key } = resolveRoute(main, routes, row.alert_type);
      if (!target) continue;
      const players = pre === "eights" ? "eights_match_players" : "ranked_match_players";
      const mentions = !row.mention || !row.event_id ? [] : (await db
        .prepare(`SELECT u.discord_id FROM ${players} p JOIN users u ON u.id = p.user_id WHERE p.match_id = ? AND u.discord_id IS NOT NULL`)
        .bind(row.event_id).all<{ discord_id: string }>()).results.map((x) => x.discord_id);
      sent = await sendTarget(env, target, row.message, row.link, origin, mentions);
      if (!sent.ok && sent.gone) {
        if (!key) await db.prepare("DELETE FROM app_state WHERE key = ? AND value = ?").bind(`${pre}_webhook`, main).run();
        else await setRoute(db, pre, 0, key, "off", target);
      }
    } else {
      const table = row.kind === "team" ? "teams" : "events";
      const t = await db.prepare(`SELECT discord_webhook AS h, discord_routes AS r FROM ${table} WHERE id = ?`).bind(row.target_id).first<{ h: string | null; r: string | null }>();
      const { target, key } = resolveRoute(t?.h ?? null, parseRoutes(t?.r), row.alert_type);
      if (!target) continue;
      const mentions = !row.mention ? []
        : row.kind === "team" ? await teamMentions(db, row.target_id, row.event_id)
        : await officialMentions(db, row.target_id);
      sent = await sendTarget(env, target, row.message, row.link, origin, mentions);
      // The webhook was deleted in Discord (or the bot lost the channel): stop using it and tell whoever set it up.
      if (!sent.ok && sent.gone) {
        if (!key) await webhookGone(db, row.kind, row.target_id, target);
        else if (await setRoute(db, row.kind, row.target_id, key, "off", target)) await routeGone(db, row.kind, row.target_id, key);
      }
    }
    if (!sent.ok && sent.retry && row.tries < 3) retry.push(row.id);
  }
  if (retry.length)
    await db.prepare("UPDATE discord_outbox SET claimed_at = NULL WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(retry)).run();
  if (wait.length)
    await db.prepare("UPDATE discord_outbox SET claimed_at = NULL, tries = tries - 1 WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(wait)).run();
  // Keep the table small.
  await db.prepare("DELETE FROM discord_outbox WHERE claimed_at IS NOT NULL AND claimed_at < ?").bind(now - 24 * 60 * 60_000).run();
}

async function webhookGone(db: D1Database, kind: "team" | "event", id: number, hook: string) {
  const r = await db.prepare(`UPDATE ${kind === "team" ? "teams" : "events"} SET discord_webhook = NULL WHERE id = ? AND discord_webhook = ?`).bind(id, hook).run();
  if (!r.meta.changes) return;
  await db
    .prepare(
      kind === "team"
        ? `INSERT INTO notifications (user_id, message, link, created_at)
           SELECT owner_id, 'Discord alerts for ' || name || ' stopped: the channel or webhook is gone, or the bot can''t post there any more. Set it up again on the team''s Manage tab.', '/team?id=' || id || '#manage', ? FROM teams WHERE id = ?`
        : `INSERT INTO notifications (user_id, event_id, message, link, created_at)
           SELECT organizer_id, id, 'Discord alerts for ' || name || ' stopped: the channel or webhook is gone, or the bot can''t post there any more. Set it up again under Host tools.', '/event?id=' || id, ? FROM events WHERE id = ?`,
    )
    .bind(Date.now(), id)
    .run();
}

/** "Match alerts" for a type, "match alerts (match ready)" style for a sub-alert. */
export function typeLabel(kind: RouteKind, type: string) {
  const [p, sub] = type.split("_");
  const t = (ALERT_TYPES[kind] as readonly { key: string; label: string; subs: readonly { key: string; label: string }[] }[]).find((x) => x.key === p);
  if (!t) return type;
  const s = sub ? t.subs.find((x) => x.key === sub) : undefined;
  return s ? `${t.label} (${s.label.toLowerCase()})` : t.label;
}

/**
 * Changes one type's route. value null = back to the main channel. With onlyIf, it only changes
 * if the route is still that (so a channel picked again meanwhile isn't undone). Returns whether it changed.
 */
export async function setRoute(db: D1Database, kind: RouteKind, id: number, type: string, value: string | null, onlyIf?: string) {
  if (kind === "eights" || kind === "ranked" || kind === "site" || kind === "apply") {
    // Site-wide settings live in app_state.
    const stateKey = kind === "site" ? "site_discord_routes" : kind === "apply" ? "apply_discord_routes" : `${kind}_routes`;
    const row = await db.prepare("SELECT value FROM app_state WHERE key = ?").bind(stateKey).first<{ value: string }>();
    const routes = parseRoutes(row?.value);
    if (onlyIf !== undefined && routes[type] !== onlyIf) return false;
    if (value === null) delete routes[type]; else routes[type] = value;
    await db.prepare("INSERT INTO app_state (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2").bind(stateKey, JSON.stringify(routes)).run();
    return true;
  }
  const [table, col] = ROUTE_COLUMN[kind];
  const path = `$.${type}`;
  const guard = `(?4 IS NULL OR json_extract(${col}, ?1) = ?4)`;
  const r = value === null
    ? await db.prepare(`UPDATE ${table} SET ${col} = json_remove(COALESCE(${col}, '{}'), ?1) WHERE id = ?2 AND ?3 IS NULL AND ${guard}`).bind(path, id, null, onlyIf ?? null).run()
    : await db.prepare(`UPDATE ${table} SET ${col} = json_set(COALESCE(${col}, '{}'), ?1, ?3) WHERE id = ?2 AND ${guard}`).bind(path, id, value, onlyIf ?? null).run();
  return r.meta.changes > 0;
}

async function routeGone(db: D1Database, kind: "team" | "event" | "player", id: number, type: string) {
  const what = typeLabel(kind, type);
  if (kind === "player") {
    await db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, '/settings#discord', ?)")
      .bind(id, `Discord ${what.toLowerCase()} alerts are off: the bot can't post in that channel any more. Pick another in Settings > Discord.`, Date.now())
      .run();
    return;
  }
  await db
    .prepare(
      kind === "team"
        ? `INSERT INTO notifications (user_id, message, link, created_at)
           SELECT owner_id, 'Discord ' || ?1 || ' for ' || name || ' are off: the bot can''t post in that channel any more. Pick another on the team''s Manage tab.', '/team?id=' || id || '#manage', ?2 FROM teams WHERE id = ?3`
        : `INSERT INTO notifications (user_id, event_id, message, link, created_at)
           SELECT organizer_id, id, 'Discord ' || ?1 || ' for ' || name || ' are off: the bot can''t post in that channel any more. Pick another under Host tools.', '/event?id=' || id, ?2 FROM events WHERE id = ?3`,
    )
    .bind(what.toLowerCase(), Date.now(), id)
    .run();
}

/** Sends new site notifications as DMs to linked players who have DMs on, and to their own alert channel if they picked one. */
async function flushDms(env: Env, origin: string) {
  const db = env.DB;
  const cur = await db.prepare("SELECT value FROM app_state WHERE key = 'discord_dm_cursor'").first<{ value: string }>();
  if (!cur) return;
  const rows = await db
    .prepare(
      `SELECT n.id, n.message, n.link, n.created_at, u.id AS user_id, u.discord_id, u.discord_channel, u.discord_dm, u.discord_alert_channel, u.discord_alert_routes
         FROM notifications n JOIN users u ON u.id = n.user_id
        WHERE n.id > ? ORDER BY n.id LIMIT 100`,
    )
    .bind(Number(cur.value))
    .all<{ id: number; message: string; link: string; created_at: number; user_id: number; discord_id: string | null; discord_channel: string | null; discord_dm: number; discord_alert_channel: string | null; discord_alert_routes: string | null }>();
  if (!rows.results.length) return;
  // Move the cursor first (only if nobody else just did), so each notification is sent once.
  const last = rows.results[rows.results.length - 1].id;
  const claim = await db
    .prepare("UPDATE app_state SET value = ? WHERE key = 'discord_dm_cursor' AND value = ?")
    .bind(String(last), cur.value)
    .run();
  if (!claim.meta.changes || !env.DISCORD_BOT_TOKEN) return;
  const now = Date.now();
  for (const n of rows.results) {
    if (!n.discord_id || now - n.created_at > STALE_MS) continue;
    if (n.discord_dm) await sendDm(env, { id: n.user_id, discord_id: n.discord_id, discord_channel: n.discord_channel }, n.message, n.link, origin);
    // Their own alert channel (Settings > Discord), or the channel they picked for this type, @mentioning them.
    if (!botChannel(n.discord_alert_channel)) continue;
    const type = playerAlertType(n.link, n.message);
    const { target, key } = resolveRoute(n.discord_alert_channel, parseRoutes(n.discord_alert_routes), type);
    const ch = botChannel(target);
    if (!ch) continue;
    const sent = await sendChannel(env, ch.channel, n.message, n.link, origin, [n.discord_id]);
    if (!sent.ok && sent.gone) {
      if (!key) await db.prepare("UPDATE users SET discord_alert_channel = NULL WHERE id = ? AND discord_alert_channel = ?").bind(n.user_id, n.discord_alert_channel).run();
      else if (await setRoute(db, "player", n.user_id, key, "off", target!)) await routeGone(db, "player", n.user_id, key);
    }
  }
}

/** Sends everything waiting. Safe to call often: it does two small queries when there's nothing to send. */
export async function flushDiscord(env: Env, fromRequest?: string) {
  const origin = await siteOrigin(env, fromRequest);
  await Promise.all([flushOutbox(env, origin), flushDms(env, origin)]);
}

// ---- Settings: link your Discord account ----

const linkConfigured = (env: Env) => !!(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET);

/**
 * Discord's "add this bot to a server" link for the site's bot, or null until the bot is set up.
 * A bot can only DM people it shares a server with, so when a team or community adds it to their
 * own server, their members get DMs without joining the site's server. Permissions: View Channels
 * (1024) + Send Messages (2048). Discord makes the bot public or not (Bot page, Public Bot).
 */
export function botInviteUrl(env: Env) {
  if (!env.DISCORD_CLIENT_ID || !env.DISCORD_BOT_TOKEN) return null;
  return `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, scope: "bot", permissions: String(BOT_PERMS) })}`;
}

discord.get("/discord/invite", (c) => c.json({ url: botInviteUrl(c.env) }));

discord.get("/discord/me", async (c) => {
  const user = c.get("user")!;
  const row = await c.env.DB.prepare("SELECT discord_id, discord_name, discord_dm, discord_msg, discord_alert_channel, discord_alert_routes FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ discord_id: string | null; discord_name: string | null; discord_dm: number; discord_msg: number; discord_alert_channel: string | null; discord_alert_routes: string | null }>();
  return c.json({
    can_link: linkConfigured(c.env),
    can_dm: !!c.env.DISCORD_BOT_TOKEN,
    linked: row?.discord_id ? { name: row.discord_name } : null,
    dm: !!row?.discord_dm,
    msg: !!row?.discord_msg,
    bot_invite: botInviteUrl(c.env),
    alert_channel: alertSummary("player", row?.discord_alert_channel ?? null, row?.discord_alert_routes),
  });
});

const redirectUri = (c: Context<AppEnv>) => `${new URL(c.req.url).origin}/api/discord/callback`;

// Step 1: off to Discord to approve.
discord.get("/discord/link", async (c) => {
  if (!linkConfigured(c.env)) return c.redirect("/settings?discord=off#discord");
  const state = randomToken(24);
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM discord_link_states WHERE created_at < ? OR user_id = ?").bind(Date.now() - 10 * 60_000, c.get("user")!.id),
    db.prepare("INSERT INTO discord_link_states (state, user_id, created_at) VALUES (?, ?, ?)").bind(state, c.get("user")!.id, Date.now()),
  ]);
  const params = new URLSearchParams({
    client_id: c.env.DISCORD_CLIENT_ID!,
    response_type: "code",
    redirect_uri: redirectUri(c),
    // guilds.join lets the bot add them to the site's server, which it needs to DM them.
    // "guilds" lists their servers, so they can pick a channel in a server they manage.
    scope: c.env.DISCORD_GUILD_ID && c.env.DISCORD_BOT_TOKEN ? "identify guilds guilds.join" : "identify guilds",
    state,
    prompt: "consent",
  });
  return c.redirect(`https://discord.com/oauth2/authorize?${params}`);
});

// Step 2: Discord sends them back here with a code.
discord.get("/discord/callback", async (c) => {
  const done = (result: string) => c.redirect(`/settings?discord=${result}#discord`);
  if (!linkConfigured(c.env)) return done("off");
  const user = c.get("user")!;
  const db = c.env.DB;
  const state = c.req.query("state") ?? "";
  const code = c.req.query("code");
  const saved = await db
    .prepare("DELETE FROM discord_link_states WHERE state = ? AND user_id = ? AND created_at > ? RETURNING state")
    .bind(state, user.id, Date.now() - 10 * 60_000)
    .first();
  if (!saved) return done("expired");
  if (!code) return done("cancelled");
  try {
    const tokenRes = await fetch(`${api(c.env)}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: c.env.DISCORD_CLIENT_ID!,
        client_secret: c.env.DISCORD_CLIENT_SECRET!,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(c),
      }),
    });
    if (!tokenRes.ok) return done("failed");
    const { access_token } = (await tokenRes.json()) as { access_token: string };
    const meRes = await fetch(`${api(c.env)}/users/@me`, { headers: { Authorization: `Bearer ${access_token}` } });
    if (!meRes.ok) return done("failed");
    const me = (await meRes.json()) as { id: string; username: string; global_name?: string | null };
    const taken = await db.prepare("SELECT id FROM users WHERE discord_id = ? AND id != ?").bind(me.id, user.id).first();
    if (taken) return done("taken");
    await db
      .prepare("UPDATE users SET discord_id = ?, discord_name = ?, discord_channel = NULL WHERE id = ?")
      .bind(me.id, me.global_name && me.global_name !== me.username ? `${me.global_name} (@${me.username})` : `@${me.username}`, user.id)
      .run();
    await saveManagedGuilds(db, user.id, access_token, c.env);
    // Add them to the site's Discord server so the bot can DM them (does nothing if they're already in).
    if (c.env.DISCORD_GUILD_ID && c.env.DISCORD_BOT_TOKEN) {
      await fetch(`${api(c.env)}/guilds/${c.env.DISCORD_GUILD_ID}/members/${me.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bot ${c.env.DISCORD_BOT_TOKEN}` },
        body: JSON.stringify({ access_token }),
      }).catch(() => null);
    }
    return done("linked");
  } catch {
    return done("failed");
  }
});

discord.put("/discord/me", async (c) => {
  const body = await readJson(c);
  const db = c.env.DB;
  const id = c.get("user")!.id;
  if (body.dm !== undefined) await db.prepare("UPDATE users SET discord_dm = ? WHERE id = ?").bind(body.dm ? 1 : 0, id).run();
  if (body.msg !== undefined) await db.prepare("UPDATE users SET discord_msg = ? WHERE id = ?").bind(body.msg ? 1 : 0, id).run();
  return c.json({ ok: true });
});

discord.delete("/discord/me", async (c) => {
  const id = c.get("user")!.id;
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET discord_id = NULL, discord_name = NULL, discord_channel = NULL, discord_alert_channel = NULL, discord_alert_routes = NULL WHERE id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM discord_user_guilds WHERE user_id = ?").bind(id),
  ]);
  return c.json({ ok: true });
});

discord.post("/discord/me/test", async (c) => {
  const user = c.get("user")!;
  const row = await c.env.DB.prepare("SELECT id, discord_id, discord_channel FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ id: number; discord_id: string | null; discord_channel: string | null }>();
  if (!row?.discord_id) return fail(c, 409, "Connect your Discord account first.");
  if (!c.env.DISCORD_BOT_TOKEN) return fail(c, 409, "Discord DMs aren't switched on for this site yet.");
  const sent = await sendDm(c.env, { id: row.id, discord_id: row.discord_id, discord_channel: row.discord_channel },
    `Test alert for ${user.username}. Match alerts, no-shows and team invites will arrive here.`, "/dashboard", new URL(c.req.url).origin);
  if (!sent.ok)
    return fail(c, 502, sent.status === 403 || sent.status === 400
      ? "Discord wouldn't deliver the DM. Make sure you're in the site's Discord server and allow DMs from server members."
      : "Discord didn't accept the message. Try again in a minute.");
  return c.json({ ok: true });
});

// ---- Team and event channel webhooks ----

/** The bits of a webhook that are safe to show back: never the token. */
export const webhookSummary = (hook: string | null) => {
  if (!hook) return { set: false };
  const ch = botChannel(hook);
  if (ch) return { set: true, kind: "channel", label: ch.label, guild_id: ch.guild, channel_id: ch.channel };
  return { set: true, kind: "webhook", id_end: hook.split("/")[0].slice(-4) };
};

function routeState(routes: Routes, key: string) {
  const r = routes[key];
  const ch = r && r !== "off" ? botChannel(r) : null;
  return { type: key, on: r !== "off", channel: ch ? { label: ch.label, channel_id: ch.channel } : null };
}

/** The main channel plus where each type of alert (and each sub-alert) goes, for the settings box. */
export function alertSummary(kind: RouteKind, hook: string | null, routesRaw: string | null | undefined) {
  const routes = parseRoutes(routesRaw);
  return {
    ...webhookSummary(hook),
    routes: ALERT_TYPES[kind].map((t) => ({
      ...routeState(routes, t.key), label: t.label, hint: t.hint,
      subs: t.subs.map((s: { key: string; label: string }) => ({ ...routeState(routes, `${t.key}_${s.key}`), label: s.label })),
    })),
  };
}

/**
 * Sets where one type of alert goes: { type, on: false } = off, { type, on: true } = the main
 * channel, { type, on: true, channel_id } = a channel in the main channel's server (the bot posts a
 * welcome message there first). Returns an error Response, or nothing when saved.
 */
export async function saveRoute(c: Context<AppEnv>, kind: RouteKind, id: number, name: string, main: string | null, link: string): Promise<Response | void> {
  const body = await readJson(c);
  const type = String(body.type ?? "");
  if (!isRouteKey(kind, type)) return fail(c, 400, "Unknown alert type.");
  const isSub = type !== parentType(type);
  if (!main) return fail(c, 409, "Pick the main channel first.");
  const db = c.env.DB;
  if (!body.on) return void (await setRoute(db, kind, id, type, "off"));
  const mainCh = botChannel(main);
  const channel = body.channel_id ? String(body.channel_id) : "";
  // A type set to the main channel just follows it. A sub-alert with no channel follows its type;
  // one set to the main channel is kept, so it stays there even when its type goes elsewhere.
  if (!channel || (!isSub && mainCh && channel === mainCh.channel)) return void (await setRoute(db, kind, id, type, null));
  if (!mainCh) return fail(c, 409, "Separate channels need the main channel picked from the list (not a webhook).");
  if (channel === mainCh.channel) return void (await setRoute(db, kind, id, type, main));
  const value = await pickChannel(c, { guild_id: mainCh.guild, channel_id: channel }, `**${name}**: ${typeLabel(kind, type).toLowerCase()} alerts will post in this channel.`, link);
  if (value instanceof Response) return value;
  await setRoute(db, kind, id, type, value);
}

async function webhookTarget(c: Context<AppEnv>, kind: "team" | "event") {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return fail(c, 404, "Not found.");
  const user = c.get("user")!;
  if (kind === "team") {
    const t = await c.env.DB.prepare("SELECT id, name, owner_id, discord_webhook, discord_routes FROM teams WHERE id = ? AND solo_user_id IS NULL")
      .bind(id)
      .first<{ id: number; name: string; owner_id: number; discord_webhook: string | null; discord_routes: string | null }>();
    if (!t) return fail(c, 404, "Team not found.");
    if (t.owner_id !== user.id) return fail(c, 403, "Only the team owner can set up Discord alerts.");
    return { id: t.id, name: t.name, hook: t.discord_webhook, routes: t.discord_routes };
  }
  const e = await c.env.DB.prepare("SELECT id, name, organizer_id, discord_webhook, discord_routes FROM events WHERE id = ?")
    .bind(id)
    .first<{ id: number; name: string; organizer_id: number; discord_webhook: string | null; discord_routes: string | null }>();
  if (!e) return fail(c, 404, "Event not found.");
  if (e.organizer_id !== user.id && !can(user, "events")) return fail(c, 403, "Only the host can set up the event's Discord alerts.");
  return { id: e.id, name: e.name, hook: e.discord_webhook, routes: e.discord_routes };
}

for (const kind of ["team", "event"] as const) {
  const base = kind === "team" ? "/teams/:id/discord" : "/events/:id/discord";
  const table = kind === "team" ? "teams" : "events";

  discord.get(base, async (c) => {
    const t = await webhookTarget(c, kind);
    if (t instanceof Response) return t;
    return c.json({ webhook: alertSummary(kind, t.hook, t.routes) });
  });

  // Where each type of alert goes.
  discord.put(`${base}/routes`, async (c) => {
    const t = await webhookTarget(c, kind);
    if (t instanceof Response) return t;
    const err = await saveRoute(c, kind, t.id, t.name, t.hook, kind === "team" ? `/team?id=${t.id}` : `/event?id=${t.id}`);
    if (err) return err;
    const fresh = await c.env.DB.prepare(`SELECT discord_routes AS r FROM ${table} WHERE id = ?`).bind(t.id).first<{ r: string | null }>();
    return c.json({ webhook: alertSummary(kind, t.hook, fresh?.r) });
  });

  // Save a webhook. A welcome message is posted first, so a bad URL is caught straight away.
  discord.put(base, async (c) => {
    const t = await webhookTarget(c, kind);
    if (t instanceof Response) return t;
    const body = await readJson(c);
    // A channel picked from the list (the bot posts there), or a pasted webhook.
    if (body.channel_id !== undefined) {
      const value = await pickChannel(c, body, kind === "team"
        ? `Discord alerts are on for **${t.name}**. Match-ready pings, match times, no-show reports and check-in reminders will post here. Players who link Discord in Settings get @mentioned.`
        : `Discord alerts are on for **${t.name}**. Check-in, announcements, disputed scores and no-show disputes will post here.`,
        kind === "team" ? `/team?id=${t.id}` : `/event?id=${t.id}`);
      if (value instanceof Response) return value;
      await c.env.DB.prepare(`UPDATE ${table} SET discord_webhook = ? WHERE id = ?`).bind(value, t.id).run();
      return c.json({ webhook: alertSummary(kind, value, t.routes) });
    }
    const hook = parseWebhook(body.url);
    if (!hook) return fail(c, 400, "That isn't a Discord webhook link. In Discord: channel settings, Integrations, Webhooks, New Webhook, Copy Webhook URL.");
    const origin = new URL(c.req.url).origin;
    const sent = await sendWebhook(c.env, hook, kind === "team"
      ? `Discord alerts are on for **${t.name}**. Match-ready pings, match times, no-show reports and check-in reminders will post here. Players who link Discord in Settings get @mentioned.`
      : `Discord alerts are on for **${t.name}**. Check-in, disputed scores and no-show disputes will post here.`,
      kind === "team" ? `/team?id=${t.id}` : `/event?id=${t.id}`, origin);
    if (!sent.ok)
      return fail(c, 400, sent.gone ? "Discord says that webhook doesn't exist. Copy the webhook URL again." : "Discord didn't accept a test message. Check the link and try again.");
    await c.env.DB.prepare(`UPDATE ${table} SET discord_webhook = ? WHERE id = ?`).bind(hook, t.id).run();
    return c.json({ webhook: alertSummary(kind, hook, t.routes) });
  });

  discord.delete(base, async (c) => {
    const t = await webhookTarget(c, kind);
    if (t instanceof Response) return t;
    // Turning alerts off forgets the per-type channels too.
    await c.env.DB.prepare(`UPDATE ${table} SET discord_webhook = NULL, discord_routes = NULL WHERE id = ?`).bind(t.id).run();
    return c.json({ webhook: alertSummary(kind, null, null) });
  });

  discord.post(`${base}/test`, async (c) => {
    const t = await webhookTarget(c, kind);
    if (t instanceof Response) return t;
    if (!t.hook) return fail(c, 409, "Add a webhook first.");
    const db = c.env.DB;
    const mentions = kind === "team" ? await teamMentions(db, t.id, null) : await officialMentions(db, t.id);
    const link = kind === "team" ? `/team?id=${t.id}` : `/event?id=${t.id}`;
    const origin = new URL(c.req.url).origin;
    const sent = await sendTarget(c.env, t.hook, `Test alert for **${t.name}**. Everything's working.`, link, origin, mentions);
    if (!sent.ok) {
      if (sent.gone) await db.prepare(`UPDATE ${table} SET discord_webhook = NULL WHERE id = ?`).bind(t.id).run();
      return fail(c, 502, sent.gone ? "That channel or webhook is gone, or the bot can't post there any more. Set it up again." : "Discord didn't accept the message. Try again in a minute.");
    }
    // Each separate channel gets one too, naming the alerts that go there.
    const routes = parseRoutes(t.routes);
    const failed: string[] = [];
    const tested = new Set([t.hook]);
    for (const [key, r] of Object.entries(routes)) {
      if (r === "off" || !botChannel(r) || tested.has(r) || !isRouteKey(kind, key) || resolveRoute(t.hook, routes, key).target !== r) continue;
      tested.add(r);
      const s = await sendTarget(c.env, r, `Test alert for **${t.name}** (${typeLabel(kind, key).toLowerCase()}). Everything's working.`, link, origin);
      if (!s.ok) failed.push(typeLabel(kind, key));
    }
    if (failed.length) return fail(c, 502, `The main channel worked, but the bot couldn't post the ${failed.join(", ").toLowerCase()} test. Check that channel's permissions.`);
    return c.json({ ok: true, mentioned: mentions.length });
  });
}

// ---- Picking a channel for the bot to post in ----
//
// When a player connects Discord, the servers they can manage (Manage Server or Administrator) are
// saved. Any of those that also have the site's bot can be picked from a list, then a text channel
// in it. Players use it for their own alerts (Settings > Discord); team owners, hosts and 8s staff
// use it for team, event and 8s alerts instead of pasting a webhook.

const MANAGE_GUILD = 0x20n;
const ADMINISTRATOR = 0x8n;
const VIEW_CHANNEL = 0x400n;
const SEND_MESSAGES = 0x800n;
const EMBED_LINKS = 0x4000n;
/** What the "Add our bot" link asks for: View Channel, Send Messages, Embed Links. */
const BOT_PERMS = VIEW_CHANNEL | SEND_MESSAGES | EMBED_LINKS;

type Overwrite = { id: string; type: number | string; allow: string; deny: string };

/**
 * Works out the bot's permissions in a channel the way Discord does (server roles, then the
 * channel's @everyone, role and member overrides), so a failed test can say exactly what's missing.
 * Returns null if Discord won't tell us.
 */
async function botChannelPerms(env: Env, guildId: string, channelId: string) {
  const auth = { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` };
  const get = async <T>(path: string) => {
    const r = await fetch(`${api(env)}${path}`, { headers: auth });
    return r.ok ? ((await r.json()) as T) : null;
  };
  try {
    const me = await get<{ id: string }>("/users/@me");
    if (!me) return null;
    const [guild, member, roles, channel] = await Promise.all([
      get<{ owner_id: string }>(`/guilds/${guildId}`),
      get<{ roles: string[] }>(`/guilds/${guildId}/members/${me.id}`),
      get<{ id: string; name: string; permissions: string; managed?: boolean }[]>(`/guilds/${guildId}/roles`),
      get<{ type: number; permission_overwrites?: Overwrite[] }>(`/channels/${channelId}`),
    ]);
    if (!guild || !member || !roles || !channel) return null;
    const ALL = (1n << 64n) - 1n;
    if (guild.owner_id === me.id) return { perms: ALL, botRole: null as string | null, announcement: channel.type === 5 };
    const byId = new Map(roles.map((r) => [r.id, r]));
    let perms = BigInt(byId.get(guildId)?.permissions ?? "0");
    for (const id of member.roles) perms |= BigInt(byId.get(id)?.permissions ?? "0");
    const botRole = member.roles.map((id) => byId.get(id)).find((r) => r?.managed)?.name ?? member.roles.map((id) => byId.get(id)?.name).find(Boolean) ?? null;
    const announcement = channel.type === 5;
    if (perms & ADMINISTRATOR) return { perms: ALL, botRole, announcement };
    const ow = channel.permission_overwrites ?? [];
    const everyone = ow.find((o) => o.id === guildId);
    if (everyone) perms = (perms & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
    let allow = 0n, deny = 0n;
    for (const o of ow) if (o.id !== guildId && (o.type === 0 || o.type === "role") && member.roles.includes(o.id)) { allow |= BigInt(o.allow); deny |= BigInt(o.deny); }
    perms = (perms & ~deny) | allow;
    const mine = ow.find((o) => o.id === me.id && (o.type === 1 || o.type === "member"));
    if (mine) perms = (perms & ~BigInt(mine.deny)) | BigInt(mine.allow);
    return { perms, botRole, announcement };
  } catch {
    return null;
  }
}

/** A plain-words reason the bot couldn't post in a channel, with the Discord steps to fix it. */
export async function cantPostMessage(env: Env, guildId: string, channelId: string, name: string) {
  const info = await botChannelPerms(env, guildId, channelId);
  const who = info?.botRole ? `the "${info.botRole}" role` : "the bot";
  const steps = `In Discord, right-click #${name} > Edit Channel > Permissions > add ${who}, and set View Channel and Send Messages to the green tick. Then try again.`;
  if (!info) return `The bot can't post in #${name}. ${steps}`;
  const missing = [
    !(info.perms & VIEW_CHANNEL) && "View Channel",
    !(info.perms & SEND_MESSAGES) && "Send Messages",
  ].filter(Boolean) as string[];
  if (!missing.length) return `Discord stopped the bot posting in #${name}. Check that #${name} isn't locked to certain roles, then try again.`;
  const why = info.announcement && missing.includes("Send Messages") && !missing.includes("View Channel")
    ? ` #${name} is an announcement channel, and Discord only lets admins post in those unless you allow it.`
    : "";
  return `The bot can't post in #${name}: it's missing ${missing.join(" and ")} there.${why} ${steps}`;
}

/** Saves the servers a player can manage, from their Discord login (needs the "guilds" scope). */
export async function saveManagedGuilds(db: D1Database, userId: number, accessToken: string, env: Env) {
  try {
    const res = await fetch(`${api(env)}/users/@me/guilds`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return;
    const guilds = (await res.json()) as { id: string; name: string; owner?: boolean; permissions?: string }[];
    const managed = guilds.filter((g) => {
      const p = BigInt(g.permissions ?? "0");
      return g.owner || (p & MANAGE_GUILD) !== 0n || (p & ADMINISTRATOR) !== 0n;
    });
    const now = Date.now();
    await db.batch([
      db.prepare("DELETE FROM discord_user_guilds WHERE user_id = ?").bind(userId),
      ...managed.slice(0, 200).map((g) => db.prepare("INSERT INTO discord_user_guilds (user_id, guild_id, name, saved_at) VALUES (?, ?, ?, ?)").bind(userId, g.id, g.name.slice(0, 100), now)),
    ]);
  } catch {
    // Not fatal: they can reconnect to load their servers.
  }
}

/** Server ids the site's bot is in. */
async function botGuildIds(env: Env): Promise<Set<string> | null> {
  if (!env.DISCORD_BOT_TOKEN) return null;
  try {
    const res = await fetch(`${api(env)}/users/@me/guilds?limit=200`, { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` } });
    if (!res.ok) return null;
    return new Set(((await res.json()) as { id: string }[]).map((g) => g.id));
  } catch {
    return null;
  }
}

/** Text and announcement channels in a server, as the bot sees them, in Discord's order. */
export async function guildChannels(env: Env, guildId: string): Promise<{ id: string; name: string }[] | null> {
  try {
    const res = await fetch(`${api(env)}/guilds/${guildId}/channels`, { headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` } });
    if (!res.ok) return null;
    const list = (await res.json()) as { id: string; name: string; type: number; position?: number }[];
    return list.filter((ch) => ch.type === 0 || ch.type === 5).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).map((ch) => ({ id: ch.id, name: ch.name }));
  } catch {
    return null;
  }
}

/** Servers this player manages that have the bot. */
discord.get("/discord/servers", async (c) => {
  const user = c.get("user")!;
  const db = c.env.DB;
  const linked = await db.prepare("SELECT discord_id FROM users WHERE id = ?").bind(user.id).first<{ discord_id: string | null }>();
  const saved = (await db.prepare("SELECT guild_id AS id, name FROM discord_user_guilds WHERE user_id = ? ORDER BY name COLLATE NOCASE").bind(user.id).all<{ id: string; name: string }>()).results;
  const bot = await botGuildIds(c.env);
  return c.json({
    linked: !!linked?.discord_id,
    // Linked before servers were saved: they need to connect again once to load them.
    needs_reconnect: !!linked?.discord_id && saved.length === 0,
    bot_ready: !!bot,
    servers: bot ? saved.filter((g) => bot.has(g.id)) : [],
    managed_without_bot: bot ? saved.filter((g) => !bot.has(g.id)).length : 0,
    bot_invite: botInviteUrl(c.env),
  });
});

discord.get("/discord/servers/:guild{[0-9]{15,25}}/channels", async (c) => {
  const user = c.get("user")!;
  const guild = c.req.param("guild");
  const mine = await c.env.DB.prepare("SELECT name FROM discord_user_guilds WHERE user_id = ? AND guild_id = ?").bind(user.id, guild).first();
  if (!mine) return fail(c, 403, "You can only pick channels in servers you manage.");
  if (!c.env.DISCORD_BOT_TOKEN) return fail(c, 409, "The site's bot isn't set up.");
  const list = await guildChannels(c.env, guild);
  if (!list) return fail(c, 502, "Discord didn't list that server's channels. Make sure the bot is still in it.");
  return c.json({ channels: list });
});

/**
 * Checks a picked server and channel (the player manages the server, the bot is in it, the channel
 * is a text channel there) and posts a welcome message as the bot. Returns the value to save, or an error Response.
 */
export async function pickChannel(c: Context<AppEnv>, body: Record<string, unknown>, welcome: string, link: string): Promise<string | Response> {
  const user = c.get("user")!;
  const guild = String(body.guild_id ?? "");
  const channel = String(body.channel_id ?? "");
  if (!/^\d{15,25}$/.test(guild) || !/^\d{15,25}$/.test(channel)) return fail(c, 400, "Pick a server and a channel.");
  if (!c.env.DISCORD_BOT_TOKEN) return fail(c, 409, "The site's bot isn't set up.");
  const g = await c.env.DB.prepare("SELECT name FROM discord_user_guilds WHERE user_id = ? AND guild_id = ?").bind(user.id, guild).first<{ name: string }>();
  if (!g) return fail(c, 403, "You can only pick channels in servers you manage (Manage Server permission). Reconnect Discord in Settings if you got it recently.");
  const list = await guildChannels(c.env, guild);
  const ch = list?.find((x) => x.id === channel);
  if (!ch) return fail(c, 400, "That channel isn't in that server, or the bot can't see it.");
  const sent = await sendChannel(c.env, channel, welcome, link, new URL(c.req.url).origin);
  if (!sent.ok)
    return fail(c, 400, sent.status === 403
      ? await cantPostMessage(c.env, guild, channel, ch.name)
      : "Discord didn't accept a test message. Try again in a minute.");
  return botChannelValue(guild, channel, `${g.name} #${ch.name}`);
}

// A player's own alert channel: their notifications post there (@mentioning them) as well as any DMs.
discord.put("/discord/me/channel", async (c) => {
  const user = c.get("user")!;
  const row = await c.env.DB.prepare("SELECT discord_id FROM users WHERE id = ?").bind(user.id).first<{ discord_id: string | null }>();
  if (!row?.discord_id) return fail(c, 409, "Connect your Discord account first.");
  const value = await pickChannel(c, await readJson(c), `${user.username}'s site alerts will post in this channel.`, "/dashboard");
  if (value instanceof Response) return value;
  // A channel in another server can't keep the per-type channels (they're picked from the main channel's server).
  const old = await c.env.DB.prepare("SELECT discord_alert_channel AS ch, discord_alert_routes AS r FROM users WHERE id = ?").bind(user.id).first<{ ch: string | null; r: string | null }>();
  const routes = parseRoutes(old?.r);
  const guild = botChannel(value)!.guild;
  if (botChannel(old?.ch ?? null)?.guild !== guild)
    for (const [k, v] of Object.entries(routes)) if (v !== "off") delete routes[k];
  const kept = Object.keys(routes).length ? JSON.stringify(routes) : null;
  await c.env.DB.prepare("UPDATE users SET discord_alert_channel = ?, discord_alert_routes = ? WHERE id = ?").bind(value, kept, user.id).run();
  return c.json({ channel: alertSummary("player", value, kept) });
});

discord.delete("/discord/me/channel", async (c) => {
  // Removing the channel forgets the per-type channels too.
  await c.env.DB.prepare("UPDATE users SET discord_alert_channel = NULL, discord_alert_routes = NULL WHERE id = ?").bind(c.get("user")!.id).run();
  return c.json({ channel: alertSummary("player", null, null) });
});

// Which of a player's alerts post in their alert channel, and which go to another channel in the same server.
discord.put("/discord/me/routes", async (c) => {
  const user = c.get("user")!;
  const row = await c.env.DB.prepare("SELECT discord_id, discord_alert_channel FROM users WHERE id = ?").bind(user.id).first<{ discord_id: string | null; discord_alert_channel: string | null }>();
  if (!row?.discord_id) return fail(c, 409, "Connect your Discord account first.");
  const err = await saveRoute(c, "player", user.id, `${user.username}'s alerts`, row.discord_alert_channel, "/dashboard");
  if (err) return err;
  const fresh = await c.env.DB.prepare("SELECT discord_alert_routes AS r FROM users WHERE id = ?").bind(user.id).first<{ r: string | null }>();
  return c.json({ channel: alertSummary("player", row.discord_alert_channel, fresh?.r) });
});
