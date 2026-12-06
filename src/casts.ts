import { Hono } from "hono";
import type { Context } from "hono";
import { bannedMessage, isBanned } from "./auth";
import { eventAlert } from "./discord";
import { canManage, getEvent, matchWhere } from "./events";
import type { EventRow, MatchRow } from "./events";
import { isLive, twitchEnabled } from "./twitch";
import type { AppEnv, User } from "./types";
import { fail, readJson } from "./util";

// The streamer and caster hub (/watch) and casts of matches and events.
//
// A cast is one stream of a league or tournament match, or of a whole event ("Finals day").
// - The host, the event's admins and site admins (canManage) can feature a match or event for casting,
//   with or without a caster ("Needs a caster"), assign casters by username, change the time and stream,
//   and remove a cast.
// - Players with the Caster badge (users.is_caster, from /apply or the Admin page) can "Request to cast" a
//   match (unless they're playing in it) or ask to join a whole-event cast, but only in events where the host
//   switched on "Casters allowed" (events.casters_allowed). The host or an event admin approves or declines
//   each request (cast_requests); approving puts the caster on the match's cast (made if needed). Casters on
//   a cast can change its stream and time, and leave. Up to 3 casters per cast.
// - A match can also ask for a caster ("Caster wanted": a cast with no casters yet). The host can do that in any
//   event, and in "Casters allowed" events either team's owner, captain or coach can too. It shows on the Watch
//   page under "Caster wanted", and any caster can Accept it straight away (no approval needed).
// - With "Casters allowed" off, casters can't ask; the host can still feature matches and pick casters.
// - Banned players can't cast, are left out of every list, and a cast with only banned casters shows as
//   needing a caster. The Live now and Streamers tabs only list players who left "Let the site feature my
//   Twitch stream" on in Settings (users.twitch_embed); casters' streams show on the casts they took on.
//
// Who is live comes from the 5-minute Twitch check in twitch.ts (needs the Twitch app keys). Without
// the keys, casts still show with their Watch links, just without LIVE badges.

export const casts = new Hono<AppEnv>();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A cast shows as on air from this long before its start time... */
const EARLY = 30 * MINUTE;
/** ...until this long after it (match casts; an unfinished match keeps it going). */
const MATCH_WINDOW = 5 * HOUR;
/** Event casts (a whole day of an event) stay on the schedule this long after their start. */
const EVENT_WINDOW = 12 * HOUR;
export const MAX_CASTERS = 3;

const CHANNEL_RE = /^[A-Za-z0-9_]{3,25}$/;

/**
 * Reads the stream box: a Twitch channel name or twitch.tv link (stored as the channel), a YouTube or Kick
 * link (stored as stream_url), or empty (the first caster's own Twitch is used).
 */
export function parseStream(raw: unknown): { channel: string | null; stream_url: string | null } | string {
  const s = String(raw ?? "").trim();
  if (!s) return { channel: null, stream_url: null };
  const tw = s.match(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/([A-Za-z0-9_]+)\/?(?:[?#].*)?$/i);
  if (tw) return CHANNEL_RE.test(tw[1]) ? { channel: tw[1], stream_url: null } : "That Twitch link doesn't look right.";
  if (CHANNEL_RE.test(s.replace(/^@/, ""))) return { channel: s.replace(/^@/, ""), stream_url: null };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return "Type a Twitch channel name, or a Twitch, YouTube or Kick link.";
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, "");
  if (!["youtube.com", "youtu.be", "kick.com"].includes(host)) return "Streams can be on Twitch, YouTube or Kick. Type a channel name or paste the link.";
  if (url.protocol !== "https:" && url.protocol !== "http:") return "That link doesn't look right.";
  url.protocol = "https:";
  const out = url.toString();
  return out.length > 300 ? "That link is too long." : { channel: null, stream_url: out };
}

// ---- Loading casts ----

interface CastRow {
  id: number;
  event_id: number;
  match_id: number | null;
  title: string | null;
  starts_at: number | null;
  channel: string | null;
  stream_url: string | null;
  live_at: number | null;
  created_by: number | null;
  event_name: string;
  event_kind: "league" | "tournament";
  event_status: string;
  organizer_id: number;
  event_logo_at: number | null;
  series_id: number | null;
  series_logo_at: number | null;
  team_size: number;
  casters_allowed: number;
  team1_id: number | null;
  team2_id: number | null;
  m_status: string | null;
  sched_at: number | null;
  ready_at: number | null;
  stage: MatchRow["stage"];
  label: string | null;
  week: number | null;
  round: number | null;
  is_bye: number | null;
  t1_name: string | null;
  t1_tag: string | null;
  t1_logo_at: number | null;
  t1_solo: number | null;
  t1_avatar: number | null;
  t2_name: string | null;
  t2_tag: string | null;
  t2_logo_at: number | null;
  t2_solo: number | null;
  t2_avatar: number | null;
}

const CAST_SELECT = `
  SELECT c.id, c.event_id, c.match_id, c.title, c.starts_at, c.channel, c.stream_url, c.live_at, c.created_by,
         e.name AS event_name, e.kind AS event_kind, e.status AS event_status, e.organizer_id, e.logo_at AS event_logo_at,
         e.series_id, s.logo_at AS series_logo_at, e.team_size, e.casters_allowed,
         m.team1_id, m.team2_id, m.status AS m_status, m.sched_at, m.ready_at, m.stage, m.label, m.week, m.round, m.is_bye,
         COALESCE(u1.username, t1.name) AS t1_name, t1.tag AS t1_tag, t1.logo_at AS t1_logo_at, t1.solo_user_id AS t1_solo, u1.avatar_at AS t1_avatar,
         COALESCE(u2.username, t2.name) AS t2_name, t2.tag AS t2_tag, t2.logo_at AS t2_logo_at, t2.solo_user_id AS t2_solo, u2.avatar_at AS t2_avatar
    FROM casts c
    JOIN events e ON e.id = c.event_id
    LEFT JOIN series s ON s.id = e.series_id
    LEFT JOIN matches m ON m.id = c.match_id
    LEFT JOIN teams t1 ON t1.id = m.team1_id LEFT JOIN users u1 ON u1.id = t1.solo_user_id
    LEFT JOIN teams t2 ON t2.id = m.team2_id LEFT JOIN users u2 ON u2.id = t2.solo_user_id`;

interface CasterRow {
  cast_id: number;
  id: number;
  username: string;
  ign: string | null;
  avatar_at: number | null;
  twitch: string | null;
  twitch_live_at: number | null;
}

/** When the cast starts: the match's agreed time wins over the time the caster or host typed. */
function startOf(r: CastRow) {
  return r.match_id ? (r.sched_at ?? r.starts_at) : r.starts_at;
}

/** Still worth showing: the event and match aren't finished, and its time (if any) isn't long gone. */
function isCurrent(r: CastRow, now: number) {
  if (r.event_status === "completed") return false;
  if (r.match_id && (r.m_status === "completed" || r.is_bye)) return false;
  const t = startOf(r);
  if (t === null) return true;
  return now < t + (r.match_id ? MATCH_WINDOW : EVENT_WINDOW) || (!!r.match_id && r.event_status === "in_progress");
}

/** Close enough to its start time to be on air now (no time = whenever the stream is live). */
function inWindow(r: CastRow, now: number) {
  const t = startOf(r);
  if (t === null) return r.event_status === "in_progress";
  return now >= t - EARLY && (now < t + (r.match_id ? MATCH_WINDOW : EVENT_WINDOW) || (!!r.match_id && r.m_status !== "completed" && r.event_status === "in_progress"));
}

async function castersFor(db: D1Database, castIds: number[], now: number) {
  if (!castIds.length) return new Map<number, CasterRow[]>();
  const rows = (
    await db
      .prepare(
        `SELECT cc.cast_id, u.id, u.username, u.ign, u.avatar_at, u.twitch, u.twitch_live_at
           FROM cast_casters cc JOIN users u ON u.id = cc.user_id
          WHERE cc.cast_id IN (SELECT value FROM json_each(?1)) AND (u.banned_until IS NULL OR u.banned_until <= ?2)
          ORDER BY cc.added_at, u.id`,
      )
      .bind(JSON.stringify(castIds), now)
      .all<CasterRow>()
  ).results;
  const map = new Map<number, CasterRow[]>();
  for (const r of rows) map.set(r.cast_id, [...(map.get(r.cast_id) ?? []), r]);
  return map;
}

/** What the pages get for one cast. */
function shape(c: Context<AppEnv>, r: CastRow, casters: CasterRow[], now: number) {
  const env = c.env;
  const lead = casters[0] ?? null;
  // Where to watch: the cast's own Twitch channel or link, else the first caster's Twitch.
  const channel = r.channel ?? (r.stream_url ? null : lead?.twitch ?? null);
  const liveAt = r.channel ? r.live_at : !r.stream_url ? lead?.twitch_live_at ?? null : null;
  const live = channel ? isLive(env, liveAt, now) : null;
  const team = (n: 1 | 2) => {
    const id = n === 1 ? r.team1_id : r.team2_id;
    if (!id) return null;
    return n === 1
      ? { id, name: r.t1_name, tag: r.t1_tag, logo_at: r.t1_logo_at, solo_user_id: r.t1_solo, avatar_at: r.t1_avatar }
      : { id, name: r.t2_name, tag: r.t2_tag, logo_at: r.t2_logo_at, solo_user_id: r.t2_solo, avatar_at: r.t2_avatar };
  };
  return {
    id: r.id,
    kind: r.match_id ? ("match" as const) : ("event" as const),
    title: r.match_id ? null : r.title,
    event: {
      id: r.event_id, name: r.event_name, kind: r.event_kind, status: r.event_status, logo_at: r.event_logo_at,
      series_id: r.series_id, series_logo_at: r.series_logo_at, team_size: r.team_size, casters_allowed: !!r.casters_allowed,
    },
    match: r.match_id
      ? {
          id: r.match_id,
          team1: team(1),
          team2: team(2),
          where: matchWhere(r.event_kind, { stage: r.stage, label: r.label, week: r.week, round: r.round ?? 0 }),
          status: r.m_status,
          agreed_time: r.sched_at !== null,
        }
      : null,
    starts_at: startOf(r),
    casters: casters.map((x) => ({ id: x.id, username: x.username, ign: x.ign, avatar_at: x.avatar_at, twitch: x.twitch })),
    channel,
    stream_url: r.stream_url,
    custom_channel: !!r.channel || !!r.stream_url,
    watch_url: channel ? `https://twitch.tv/${channel}` : r.stream_url,
    live,
    on_air: inWindow(r, now) && (live === true || (live === null && !!(channel || r.stream_url) && startOf(r) !== null && now >= startOf(r)!)),
    in_window: inWindow(r, now),
    needs_caster: casters.length === 0,
  };
}
export type CastOut = ReturnType<typeof shape>;

async function loadCasts(c: Context<AppEnv>, where: string, binds: unknown[], now: number) {
  const rows = (await c.env.DB.prepare(`${CAST_SELECT} WHERE ${where}`).bind(...binds).all<CastRow>()).results.filter((r) => isCurrent(r, now));
  const casters = await castersFor(c.env.DB, rows.map((r) => r.id), now);
  return rows.map((r) => shape(c, r, casters.get(r.id) ?? [], now));
}

/** Soonest first; casts without a time go last. */
function byTime(a: CastOut, b: CastOut) {
  return (a.starts_at ?? Infinity) - (b.starts_at ?? Infinity) || a.id - b.id;
}

// ---- Who may do what ----

async function casterInfo(db: D1Database, userId: number) {
  return db.prepare("SELECT is_caster, twitch FROM users WHERE id = ?").bind(userId).first<{ is_caster: number; twitch: string | null }>();
}

function isCaster(user: User | null, info: { is_caster: number } | null) {
  return !!user && !!info?.is_caster && !isBanned(user.banned_until);
}

/** True if the player is on either team in the match (players can't cast their own match). */
async function playsIn(db: D1Database, userId: number, m: Pick<MatchRow, "team1_id" | "team2_id">) {
  const r = await db
    .prepare(
      `SELECT 1 AS x FROM team_members WHERE user_id = ?1 AND team_id IN (?2, ?3)
       UNION SELECT 1 FROM teams WHERE solo_user_id = ?1 AND id IN (?2, ?3) LIMIT 1`,
    )
    .bind(userId, m.team1_id ?? 0, m.team2_id ?? 0)
    .first();
  return !!r;
}

/** True if the player runs either team in the match (owner, captain or coach): they can ask for a caster. */
async function leadsIn(db: D1Database, userId: number, m: Pick<MatchRow, "team1_id" | "team2_id">) {
  const r = await db
    .prepare("SELECT 1 AS x FROM teams WHERE id IN (?2, ?3) AND (owner_id = ?1 OR captain_id = ?1 OR coach_id = ?1 OR solo_user_id = ?1) LIMIT 1")
    .bind(userId, m.team1_id ?? 0, m.team2_id ?? 0)
    .first();
  return !!r;
}

/**
 * Casters only see a match once it has a date and time: a league match once the teams agree on one (or the
 * host typed a cast time), a tournament match (one-day events) once both teams are known.
 */
function hasTime(event: Pick<EventRow, "kind">, m: Pick<MatchRow, "sched_at" | "team1_id" | "team2_id">, castStart: number | null = null) {
  if (event.kind === "tournament") return !!m.team1_id && !!m.team2_id;
  return m.sched_at !== null || castStart !== null;
}
const NO_TIME = "This match doesn't have a date and time yet. Casting opens once the teams agree on one.";

class CastError extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409, message: string) {
    super(message);
  }
}
function wrap(fn: (c: Context<AppEnv>) => Promise<Response>) {
  return async (c: Context<AppEnv>) => {
    try {
      return await fn(c);
    } catch (e) {
      if (e instanceof CastError) return fail(c, e.status, e.message);
      throw e;
    }
  };
}

function needUser(c: Context<AppEnv>) {
  const user = c.get("user");
  if (!user) throw new CastError(401, "Please log in first.");
  return user;
}

/** The event can still get casts: not finished. */
function checkEventOpen(event: EventRow) {
  if (event.status === "completed") throw new CastError(409, "This event is finished.");
}

/** A match can be cast while it's still to be played. */
function checkMatchOpen(event: EventRow, m: MatchRow) {
  checkEventOpen(event);
  if (m.is_bye) throw new CastError(400, "This is a bye, so there's nothing to cast.");
  if (m.status === "completed") throw new CastError(409, "This match is already finished.");
}

function parseTime(raw: unknown, now: number): number | null | "bad" {
  if (raw === null || raw === undefined || raw === "") return null;
  const t = Number(raw);
  if (!Number.isFinite(t) || t < now - 7 * 24 * HOUR || t > now + 365 * 24 * HOUR) return "bad";
  return Math.round(t);
}

async function loadCastRow(c: Context<AppEnv>) {
  const id = Number(c.req.param("id"));
  const row = Number.isInteger(id) && id > 0
    ? await c.env.DB.prepare("SELECT * FROM casts WHERE id = ?").bind(id).first<{ id: number; event_id: number; match_id: number | null; created_by: number | null; title: string | null; starts_at: number | null; channel: string | null; stream_url: string | null }>()
    : null;
  if (!row) throw new CastError(404, "Cast not found.");
  const event = await getEvent(c, row.event_id);
  if (!event) throw new CastError(404, "Event not found.");
  const match = row.match_id ? await c.env.DB.prepare("SELECT * FROM matches WHERE id = ?").bind(row.match_id).first<MatchRow>() : null;
  return { cast: row, event, match };
}

async function onCast(db: D1Database, castId: number, userId: number) {
  return !!(await db.prepare("SELECT 1 AS x FROM cast_casters WHERE cast_id = ? AND user_id = ?").bind(castId, userId).first());
}

async function liveCasterCount(db: D1Database, castId: number, now: number) {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM cast_casters cc JOIN users u ON u.id = cc.user_id
        WHERE cc.cast_id = ? AND (u.banned_until IS NULL OR u.banned_until <= ?)`,
    )
    .bind(castId, now)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/** "[ABC] vs [XYZ] (Week 2, Summer League)" or the event cast's title, for messages. */
async function castName(db: D1Database, event: EventRow, match: MatchRow | null, title: string | null) {
  if (!match) return `${event.name}: ${title ?? "event cast"}`;
  const t = await db
    .prepare(
      `SELECT COALESCE(u.username, t.name) AS name, t.id FROM teams t LEFT JOIN users u ON u.id = t.solo_user_id WHERE t.id IN (?, ?)`,
    )
    .bind(match.team1_id ?? 0, match.team2_id ?? 0)
    .all<{ name: string; id: number }>();
  const name = (id: number | null) => t.results.find((x) => x.id === id)?.name ?? "TBD";
  return `${name(match.team1_id)} vs ${name(match.team2_id)} (${matchWhere(event.kind, match)}, ${event.name})`;
}

function castLink(event: EventRow, match: MatchRow | null) {
  return match ? `/match?id=${match.id}#watch` : `/event?id=${event.id}#watch`;
}

function notify(db: D1Database, userIds: number[], eventId: number, message: string, link: string, now: number) {
  return db
    .prepare(
      `INSERT INTO notifications (user_id, event_id, message, link, created_at)
       SELECT DISTINCT value, ?, ?, ?, ? FROM json_each(?)`,
    )
    .bind(eventId, message, link, now, JSON.stringify([...new Set(userIds)]));
}

/** Tell both teams' players (and the host) that their match will be cast. */
function notifyTeams(db: D1Database, event: EventRow, match: MatchRow, message: string, link: string, now: number, exceptIds: number[]) {
  return db
    .prepare(
      `INSERT INTO notifications (user_id, event_id, message, link, created_at)
       SELECT u, ?1, ?2, ?3, ?4 FROM (
         SELECT user_id AS u FROM team_members WHERE team_id IN (?5, ?6)
         UNION SELECT solo_user_id FROM teams WHERE id IN (?5, ?6)
         UNION SELECT organizer_id FROM events WHERE id = ?1
       ) WHERE u IS NOT NULL AND u NOT IN (SELECT value FROM json_each(?7))`,
    )
    .bind(event.id, message, link, now, match.team1_id ?? 0, match.team2_id ?? 0, JSON.stringify(exceptIds));
}

// ---- The hub page ----

interface PlayerRow {
  id: number;
  username: string;
  ign: string | null;
  avatar_at: number | null;
  twitch: string | null;
  twitch_live_at: number | null;
  twitch_title: string | null;
  twitch_game: string | null;
  is_caster: number;
  youtube?: string | null;
  x_handle?: string | null;
  bio?: string | null;
  platform?: string | null;
}

casts.get("/watch", async (c) => {
  c.header("Cache-Control", "no-store");
  const db = c.env.DB;
  const now = Date.now();
  const user = c.get("user");
  const enabled = twitchEnabled(c.env);
  const notBanned = "(u.banned_until IS NULL OR u.banned_until <= ?1)";
  const [list, streamerRows, casterRows, castCounts, me] = await Promise.all([
    loadCasts(c, "e.status != 'completed' AND (c.match_id IS NULL OR (m.status = 'pending' AND m.is_bye = 0))", [], now),
    // Streamers: players who added a Twitch name and left featuring on (Settings), not banned. Live first.
    db
      .prepare(
        `SELECT u.id, u.username, u.ign, u.avatar_at, u.twitch, u.twitch_live_at, u.twitch_title, u.twitch_game, u.is_caster
           FROM users u WHERE u.twitch IS NOT NULL AND u.twitch_embed = 1 AND ${notBanned}
          ORDER BY (u.twitch_live_at >= ?2) DESC, u.twitch_live_at DESC, u.username COLLATE NOCASE LIMIT 500`,
      )
      .bind(now, now - 12 * MINUTE)
      .all<PlayerRow>(),
    db
      .prepare(
        `SELECT u.id, u.username, u.ign, u.avatar_at, u.twitch, u.twitch_live_at, u.twitch_title, u.twitch_game, u.is_caster,
                u.youtube, u.x_handle, u.bio, u.platform
           FROM users u WHERE u.is_caster = 1 AND ${notBanned} ORDER BY u.username COLLATE NOCASE`,
      )
      .bind(now)
      .all<PlayerRow>(),
    // Casts each caster has done (finished matches and past event casts).
    db
      .prepare(
        `SELECT cc.user_id, COUNT(*) AS n FROM cast_casters cc JOIN casts c ON c.id = cc.cast_id
           LEFT JOIN matches m ON m.id = c.match_id
          WHERE (c.match_id IS NOT NULL AND m.status = 'completed' AND m.is_bye = 0) OR (c.match_id IS NULL AND c.starts_at < ?)
          GROUP BY cc.user_id`,
      )
      .bind(now)
      .all<{ user_id: number; n: number }>(),
    user ? casterInfo(db, user.id) : null,
  ]);
  // A match asking for a caster only shows once it has a date and time.
  for (let i = list.length - 1; i >= 0; i--) if (list[i].needs_caster && list[i].match && list[i].event.kind === "league" && list[i].starts_at === null) list.splice(i, 1);
  list.sort(byTime);
  const done = new Map(castCounts.results.map((r) => [r.user_id, r.n]));
  const upcoming = new Map<number, number>();
  for (const k of list) for (const x of k.casters) upcoming.set(x.id, (upcoming.get(x.id) ?? 0) + 1);
  // A player's Twitch only shows as live here if they let the site feature it (or they're casting a match now).
  const featurable = new Set(streamerRows.results.map((s) => s.id));
  const player = (p: PlayerRow) => ({
    id: p.id, username: p.username, ign: p.ign, avatar_at: p.avatar_at, twitch: p.twitch, caster: !!p.is_caster,
    live: p.twitch && featurable.has(p.id) ? isLive(c.env, p.twitch_live_at, now) : null,
    title: featurable.has(p.id) && isLive(c.env, p.twitch_live_at, now) ? p.twitch_title : null,
    game: featurable.has(p.id) && isLive(c.env, p.twitch_live_at, now) ? p.twitch_game : null,
  });
  const streamers = streamerRows.results.map(player);
  const casters = casterRows.results.map((p) => ({
    ...player(p),
    youtube: p.youtube ?? null, x: p.x_handle ?? null, platform: p.platform ?? null,
    bio: p.bio ? (p.bio.length > 180 ? `${p.bio.slice(0, 180)}…` : p.bio) : null,
    casts_done: done.get(p.id) ?? 0,
    casts_upcoming: upcoming.get(p.id) ?? 0,
  }));
  // Casters on a cast that's on air show as live even if they switched off featuring (they took the cast on).
  const onAir = list.filter((k) => k.on_air);
  for (const k of onAir) for (const x of k.casters) {
    const cs = casters.find((y) => y.id === x.id);
    if (cs && k.live && cs.twitch && k.channel && cs.twitch.toLowerCase() === k.channel.toLowerCase()) cs.live = true;
  }
  // Casters also get upcoming matches nobody is casting yet (not their own), soonest first.
  let castable: unknown[] = [];
  if (user && isCaster(user, me)) {
    const rows = (
      await db
        .prepare(
          `
          SELECT m.id, m.event_id, m.sched_at, m.stage, m.label, m.week, m.round, e.name AS event_name, e.kind AS event_kind,
                 e.logo_at AS event_logo_at, e.series_id, s.logo_at AS series_logo_at,
                 m.team1_id, COALESCE(u1.username, t1.name) AS t1_name, t1.tag AS t1_tag, t1.logo_at AS t1_logo_at, t1.solo_user_id AS t1_solo, u1.avatar_at AS t1_avatar,
                 m.team2_id, COALESCE(u2.username, t2.name) AS t2_name, t2.tag AS t2_tag, t2.logo_at AS t2_logo_at, t2.solo_user_id AS t2_solo, u2.avatar_at AS t2_avatar
            FROM matches m JOIN events e ON e.id = m.event_id LEFT JOIN series s ON s.id = e.series_id
            JOIN teams t1 ON t1.id = m.team1_id LEFT JOIN users u1 ON u1.id = t1.solo_user_id
            JOIN teams t2 ON t2.id = m.team2_id LEFT JOIN users u2 ON u2.id = t2.solo_user_id
           WHERE e.status = 'in_progress' AND e.casters_allowed = 1 AND m.status = 'pending' AND m.is_bye = 0
             AND NOT EXISTS (SELECT 1 FROM casts k WHERE k.match_id = m.id)
             AND NOT EXISTS (SELECT 1 FROM team_members tm WHERE tm.user_id = ?1 AND tm.team_id IN (m.team1_id, m.team2_id))
             AND COALESCE(t1.solo_user_id, 0) != ?1 AND COALESCE(t2.solo_user_id, 0) != ?1
             AND (m.sched_at > ?2 OR (m.sched_at IS NULL AND e.kind = 'tournament'))
           ORDER BY m.sched_at IS NULL, m.sched_at, e.id, m.round, m.slot LIMIT 40`,
        )
        .bind(user.id, now - 2 * HOUR)
        .all<CastRow & { id: number }>()
    ).results;
    castable = rows.map((r) => ({
      match_id: r.id,
      starts_at: r.sched_at,
      event: { id: r.event_id, name: r.event_name, kind: r.event_kind, logo_at: r.event_logo_at, series_id: r.series_id, series_logo_at: r.series_logo_at },
      where: matchWhere(r.event_kind, { stage: r.stage, label: r.label, week: r.week, round: r.round ?? 0 }),
      team1: { id: r.team1_id, name: r.t1_name, tag: r.t1_tag, logo_at: r.t1_logo_at, solo_user_id: r.t1_solo, avatar_at: r.t1_avatar },
      team2: { id: r.team2_id, name: r.t2_name, tag: r.t2_tag, logo_at: r.t2_logo_at, solo_user_id: r.t2_solo, avatar_at: r.t2_avatar },
    }));
  }
  return c.json({
    now,
    twitch_enabled: enabled,
    castable,
    my_requests: user && isCaster(user, me) ? await myRequests(db, user.id, null) : [],
    viewer: user ? { id: user.id, caster: isCaster(user, me), banned: isBanned(user.banned_until), twitch: me?.twitch ?? null } : null,
    live_casts: onAir,
    casts: list.filter((k) => !k.on_air),
    streamers,
    casters,
  });
});

// ---- One match's or one event's casts (match and event pages) ----

casts.get("/matches/:id/cast", wrap(async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  const id = Number(c.req.param("id"));
  const match = Number.isInteger(id) && id > 0 ? await db.prepare("SELECT * FROM matches WHERE id = ?").bind(id).first<MatchRow>() : null;
  if (!match) throw new CastError(404, "Match not found.");
  const event = await getEvent(c, match.event_id);
  if (!event) throw new CastError(404, "Event not found.");
  const user = c.get("user");
  const rows = (await db.prepare(`${CAST_SELECT} WHERE c.match_id = ?`).bind(id).all<CastRow>()).results;
  const casters = await castersFor(db, rows.map((r) => r.id), now);
  const cast = rows[0] ? shape(c, rows[0], casters.get(rows[0].id) ?? [], now) : null;
  const info = user ? await casterInfo(db, user.id) : null;
  const manage = await canManage(c, user, event);
  const open = event.status !== "completed" && match.status !== "completed" && !match.is_bye;
  const caster = isCaster(user, info);
  const playing = user ? await playsIn(db, user.id, match) : false;
  const mine = !!user && !!cast?.casters.some((x) => x.id === user.id);
  const myRequest = user && caster ? (await myRequests(db, user.id, event.id)).find((r) => r.match_id === match.id) ?? null : null;
  const roomLeft = (cast?.casters.length ?? 0) < MAX_CASTERS;
  const leads = user && !isBanned(user.banned_until) ? await leadsIn(db, user.id, match) : false;
  const timed = hasTime(event, match, rows[0]?.starts_at ?? null);
  return c.json({
    cast,
    open,
    casters_allowed: !!event.casters_allowed,
    my_request: myRequest,
    // The host and event admins see who is asking to cast this match.
    requests: manage ? (await pendingRequests(db, event, match.id)) : [],
    viewer: {
      can_manage: manage && open,
      caster,
      on_cast: mine,
      // Casters accept a match that asked for a caster straight away; hosts with the badge can always put themselves on.
      can_claim: open && caster && !playing && !mine && !isBanned(user!.banned_until) && (manage ? roomLeft : !!cast && cast.needs_caster && timed),
      // Either team's owner, captain or coach can ask for a caster ("Casters allowed" events).
      can_want_caster: open && !cast && leads && !manage && !!event.casters_allowed && timed,
      // Casting opens once the match has a date and time.
      needs_time: open && !timed,
      wanted_by_me: !!user && !!cast && cast.needs_caster && rows[0]?.created_by === user.id,
      can_request: open && caster && !manage && !!event.casters_allowed && timed && !playing && !mine && roomLeft &&
        !isBanned(user!.banned_until) && (!myRequest || myRequest.status === "approved"),
      plays_in_match: playing,
      twitch: info?.twitch ?? null,
    },
    max_casters: MAX_CASTERS,
  });
}));

casts.get("/events/:id/casts", wrap(async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  const event = await getEvent(c, Number(c.req.param("id")) || null);
  if (!event) throw new CastError(404, "Event not found.");
  const user = c.get("user");
  const list = (await loadCasts(c, "c.event_id = ?", [event.id], now)).sort(byTime);
  const info = user ? await casterInfo(db, user.id) : null;
  const manage = await canManage(c, user, event);
  const caster = isCaster(user, info);
  // Every match in the event that has a cast (for the match boxes), even ones past their time.
  const matchCasts = (
    await db
      .prepare(
        `SELECT c.match_id, c.id AS cast_id, c.starts_at,
                (SELECT COUNT(*) FROM cast_casters cc JOIN users u ON u.id = cc.user_id
                  WHERE cc.cast_id = c.id AND (u.banned_until IS NULL OR u.banned_until <= ?2)) AS casters
           FROM casts c WHERE c.event_id = ?1 AND c.match_id IS NOT NULL`,
      )
      .bind(event.id, now)
      .all<{ match_id: number; cast_id: number; starts_at: number | null; casters: number }>()
  ).results;
  return c.json({
    casts: list,
    casters_allowed: !!event.casters_allowed,
    match_casts: matchCasts,
    my_requests: user && caster ? await myRequests(db, user.id, event.id) : [],
    requests: manage ? await pendingRequests(db, event, null) : [],
    viewer: {
      can_manage: event.status !== "completed" && manage, caster, id: user?.id ?? null,
      banned: !!user && isBanned(user.banned_until),
    },
    max_casters: MAX_CASTERS,
  });
}));

// ---- Making casts ----

/**
 * Feature a match or event for casting, or (casters) claim a match.
 * Body: { match_id } or { event_id, title, starts_at }, plus optional caster (username; hosts only),
 * stream (channel or link) and starts_at (ms; matches without an agreed time).
 */
casts.post("/casts", wrap(async (c) => {
  const user = needUser(c);
  const db = c.env.DB;
  const now = Date.now();
  const body = await readJson(c);
  if (isBanned(user.banned_until)) throw new CastError(403, bannedMessage(user));
  const stream = parseStream(body.stream);
  if (typeof stream === "string") throw new CastError(400, stream);
  const time = parseTime(body.starts_at, now);
  if (time === "bad") throw new CastError(400, "Pick a date and time within the next year.");

  let event: EventRow | null;
  let match: MatchRow | null = null;
  if (body.match_id !== undefined) {
    match = await db.prepare("SELECT * FROM matches WHERE id = ?").bind(Number(body.match_id) || 0).first<MatchRow>();
    if (!match) throw new CastError(404, "Match not found.");
    event = await getEvent(c, match.event_id);
  } else {
    event = await getEvent(c, Number(body.event_id) || null);
  }
  if (!event) throw new CastError(404, "Event not found.");
  if (match) checkMatchOpen(event, match);
  else checkEventOpen(event);

  const manage = await canManage(c, user, event);
  const info = await casterInfo(db, user.id);
  const caster = isCaster(user, info);
  // Team owners, captains and coaches can ask for a caster for their own match ("Casters allowed" events).
  const teamAsk = !manage && !!match && !!event.casters_allowed && !body.caster && body.claim !== true && (await leadsIn(db, user.id, match));
  if (!manage && !teamAsk)
    throw new CastError(403, caster
      ? event.casters_allowed ? "Use \"Request to cast\": the host approves casters for this event." : "The host hasn't allowed casters to ask to cast this event."
      : "Only the host and event admins can set up casts.");
  if (teamAsk && !hasTime(event, match!)) throw new CastError(409, NO_TIME);
  // Asking for a caster (no caster named) needs the match to have a date and time, so casters can plan.
  if (match && !body.caster && body.claim !== true && !hasTime(event, match, time))
    throw new CastError(400, "Pick a start time to ask for a caster, or wait until the teams agree on a match time.");
  const title = String(body.title ?? "").trim().slice(0, 80);
  if (!match && !title) throw new CastError(400, "Give the cast a name, like \"Grand final day\".");
  if (!match && time === null) throw new CastError(400, "Pick when the cast starts.");

  // Who casts it: a host can name a caster (or nobody, so casters can claim it); a caster claiming it is the caster.
  let casterId: number | null = null;
  let casterName: string | null = null;
  const wanted = String(body.caster ?? "").trim();
  if (wanted && manage) {
    const p = await db.prepare("SELECT id, username, is_caster, banned_until FROM users WHERE username = ? COLLATE NOCASE").bind(wanted).first<{ id: number; username: string; is_caster: number; banned_until: number | null }>();
    if (!p) throw new CastError(400, `There's no player called "${wanted}".`);
    if (!p.is_caster) throw new CastError(400, `${p.username} doesn't have the Caster badge. Casters apply on the Apply page (Caster tab).`);
    if (isBanned(p.banned_until)) throw new CastError(400, `${p.username} is banned, so they can't cast right now.`);
    casterId = p.id;
    casterName = p.username;
  } else if (body.claim === true) {
    if (!caster) throw new CastError(403, "Only players with the Caster badge can cast matches.");
    casterId = user.id;
    casterName = user.username;
  }
  if (casterId && match && (await playsIn(db, casterId, match)))
    throw new CastError(400, casterId === user.id ? "You're playing in this match, so you can't cast it." : `${casterName} is playing in this match, so they can't cast it.`);

  if (match) {
    const existing = await db.prepare("SELECT id FROM casts WHERE match_id = ?").bind(match.id).first<{ id: number }>();
    if (existing) throw new CastError(409, "This match already has a cast. Add casters to it instead.");
  }
  const row = await db
    .prepare(
      `INSERT INTO casts (event_id, match_id, title, starts_at, channel, stream_url, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(event.id, match?.id ?? null, match ? null : title, time, stream.channel, stream.stream_url, user.id, now)
    .first<{ id: number }>();
  const castId = row!.id;
  const stmts: D1PreparedStatement[] = [];
  const name = await castName(db, event, match, match ? null : title);
  const link = castLink(event, match);
  if (casterId) {
    stmts.push(db.prepare("INSERT INTO cast_casters (cast_id, user_id, added_by, added_at) VALUES (?, ?, ?, ?)").bind(castId, casterId, user.id, now));
    if (casterId !== user.id) stmts.push(notify(db, [casterId], event.id, `🎙 ${user.username} picked you to cast ${name}.`, link, now));
    // Both teams (and the host) hear about it, and the event's Discord channel if it has one.
    if (match) stmts.push(notifyTeams(db, event, match, `🎙 ${name} will be cast live by ${casterName}.`, link, now, [user.id, casterId]));
    stmts.push(eventAlert(db, event.id, `🎙 **${name}** will be cast live by ${casterName}.`, link, false));
  } else {
    // Featured with no caster yet ("Caster wanted"): tell every caster there's one to accept.
    if (teamAsk) stmts.push(notifyRunners(db, event, `🎙 ${user.username} asked for a caster for ${name}. Casters can accept it on the Watch page.`, link, now));
    stmts.push(
      db
        .prepare(
          `INSERT INTO notifications (user_id, event_id, message, link, created_at)
           SELECT id, ?, ?, ?, ? FROM users WHERE is_caster = 1 AND (banned_until IS NULL OR banned_until <= ?) AND id != ?`,
        )
        .bind(event.id, `🎙 Caster wanted: ${name}. Accept it on the Watch page.`, "/watch#schedule", now, now, user.id),
    );
  }
  if (stmts.length) await db.batch(stmts);
  return c.json({ ok: true, id: castId });
}));

/** A caster joins a cast (a featured one that needs a caster, or as a second caster). */
casts.post("/casts/:id/claim", wrap(async (c) => {
  const user = needUser(c);
  const db = c.env.DB;
  const now = Date.now();
  const { cast, event, match } = await loadCastRow(c);
  if (match) checkMatchOpen(event, match);
  else checkEventOpen(event);
  if (isBanned(user.banned_until)) throw new CastError(403, bannedMessage(user));
  if (!isCaster(user, await casterInfo(db, user.id))) throw new CastError(403, "Only players with the Caster badge can cast.");
  if (match && (await playsIn(db, user.id, match))) throw new CastError(400, "You're playing in this match, so you can't cast it.");
  if (await onCast(db, cast.id, user.id)) throw new CastError(409, "You're already casting this.");
  const count = await liveCasterCount(db, cast.id, now);
  // A cast asking for a caster ("Caster wanted") can be accepted by any caster. Joining a cast that already
  // has one is a request the host approves (see /cast-requests), unless you run the event.
  if (match && count === 0 && !(await canManage(c, user, event)) && !hasTime(event, match, cast.starts_at)) throw new CastError(409, NO_TIME);
  if (count > 0 && !(await canManage(c, user, event)))
    throw new CastError(409, event.casters_allowed ? "Someone accepted this first. Use \"Request to cast\" to ask the host to join as a co-caster." : "Someone accepted this first.");
  if (count >= MAX_CASTERS) throw new CastError(409, `This cast already has ${MAX_CASTERS} casters.`);
  const name = await castName(db, event, match, cast.title);
  const link = castLink(event, match);
  const stmts = [
    db.prepare("INSERT INTO cast_casters (cast_id, user_id, added_by, added_at) VALUES (?, ?, ?, ?)").bind(cast.id, user.id, user.id, now),
    // A request they sent for the same match or cast is answered by this.
    db.prepare("DELETE FROM cast_requests WHERE user_id = ? AND status = 'pending' AND (match_id = ? OR cast_id = ?)").bind(user.id, match?.id ?? 0, cast.id),
  ];
  // The host (and whoever asked for a caster) and other casters hear about it; when it was waiting for a caster, the teams do too.
  const others = (await db.prepare("SELECT user_id FROM cast_casters WHERE cast_id = ?").bind(cast.id).all<{ user_id: number }>()).results.map((r) => r.user_id);
  stmts.push(notify(db, [event.organizer_id, ...(cast.created_by ? [cast.created_by] : []), ...others].filter((id) => id !== user.id), event.id, `🎙 ${user.username} is casting ${name}.`, link, now));
  if (match && count === 0) stmts.push(notifyTeams(db, event, match, `🎙 ${name} will be cast live by ${user.username}.`, link, now, [user.id, event.organizer_id]));
  if (count === 0) stmts.push(eventAlert(db, event.id, `🎙 **${name}** will be cast live by ${user.username}.`, link, false));
  await db.batch(stmts);
  return c.json({ ok: true });
}));

/** A caster stops casting this. A cast left with no casters goes back to "needs a caster" (or is removed if a caster made it). */
casts.post("/casts/:id/leave", wrap(async (c) => {
  const user = needUser(c);
  const db = c.env.DB;
  const now = Date.now();
  const { cast, event, match } = await loadCastRow(c);
  if (!(await onCast(db, cast.id, user.id))) throw new CastError(400, "You aren't casting this.");
  const rest = (await db.prepare("SELECT user_id FROM cast_casters WHERE cast_id = ? AND user_id != ?").bind(cast.id, user.id).all<{ user_id: number }>()).results.map((r) => r.user_id);
  const name = await castName(db, event, match, cast.title);
  const stmts = [db.prepare("DELETE FROM cast_casters WHERE cast_id = ? AND user_id = ?").bind(cast.id, user.id)];
  let removed = false;
  // A cast a caster set up themselves goes away when they leave it; one the host featured waits for a new caster.
  if (!rest.length && cast.created_by === user.id) {
    stmts.push(db.prepare("DELETE FROM casts WHERE id = ?").bind(cast.id));
    removed = true;
  }
  if (event.organizer_id !== user.id)
    stmts.push(notify(db, [event.organizer_id, ...rest], event.id,
      removed ? `🎙 ${user.username} is no longer casting ${name}, so the cast is off.` : `🎙 ${user.username} is no longer casting ${name}.${rest.length ? "" : " It needs a caster again."}`,
      castLink(event, match), now));
  await db.batch(stmts);
  return c.json({ ok: true, removed });
}));

/** Host: add a caster by username. */
casts.post("/casts/:id/casters", wrap(async (c) => {
  const user = needUser(c);
  const db = c.env.DB;
  const now = Date.now();
  const { cast, event, match } = await loadCastRow(c);
  if (!(await canManage(c, user, event))) throw new CastError(403, "Only the host or an event admin can add casters.");
  if (match) checkMatchOpen(event, match);
  else checkEventOpen(event);
  const wanted = String((await readJson(c)).username ?? "").trim();
  if (!wanted) throw new CastError(400, "Type the caster's username.");
  const p = await db.prepare("SELECT id, username, is_caster, banned_until FROM users WHERE username = ? COLLATE NOCASE").bind(wanted).first<{ id: number; username: string; is_caster: number; banned_until: number | null }>();
  if (!p) throw new CastError(400, `There's no player called "${wanted}".`);
  if (!p.is_caster) throw new CastError(400, `${p.username} doesn't have the Caster badge. Casters apply on the Apply page (Caster tab).`);
  if (isBanned(p.banned_until)) throw new CastError(400, `${p.username} is banned, so they can't cast right now.`);
  if (match && (await playsIn(db, p.id, match))) throw new CastError(400, `${p.username} is playing in this match, so they can't cast it.`);
  if (await onCast(db, cast.id, p.id)) throw new CastError(409, `${p.username} is already casting this.`);
  const count = await liveCasterCount(db, cast.id, now);
  if (count >= MAX_CASTERS) throw new CastError(409, `A cast can have up to ${MAX_CASTERS} casters.`);
  const name = await castName(db, event, match, cast.title);
  const link = castLink(event, match);
  const stmts = [db.prepare("INSERT INTO cast_casters (cast_id, user_id, added_by, added_at) VALUES (?, ?, ?, ?)").bind(cast.id, p.id, user.id, now)];
  if (p.id !== user.id) stmts.push(notify(db, [p.id], event.id, `🎙 ${user.username} picked you to cast ${name}.`, link, now));
  if (match && count === 0) stmts.push(notifyTeams(db, event, match, `🎙 ${name} will be cast live by ${p.username}.`, link, now, [user.id, p.id]));
  if (count === 0) stmts.push(eventAlert(db, event.id, `🎙 **${name}** will be cast live by ${p.username}.`, link, false));
  await db.batch(stmts);
  return c.json({ ok: true });
}));

/** Host: take a caster off a cast. */
casts.delete("/casts/:id/casters/:userId", wrap(async (c) => {
  const user = needUser(c);
  const db = c.env.DB;
  const now = Date.now();
  const { cast, event, match } = await loadCastRow(c);
  if (!(await canManage(c, user, event))) throw new CastError(403, "Only the host or an event admin can remove casters.");
  const uid = Number(c.req.param("userId"));
  if (!(await onCast(db, cast.id, uid))) throw new CastError(404, "That player isn't casting this.");
  const name = await castName(db, event, match, cast.title);
  const stmts = [db.prepare("DELETE FROM cast_casters WHERE cast_id = ? AND user_id = ?").bind(cast.id, uid)];
  if (uid !== user.id) stmts.push(notify(db, [uid], event.id, `🎙 ${user.username} took you off the cast of ${name}.`, castLink(event, match), now));
  await db.batch(stmts);
  return c.json({ ok: true });
}));

/** Host or one of its casters: change the stream, the start time (when the match has no agreed time) or the name. */
casts.patch("/casts/:id", wrap(async (c) => {
  const user = needUser(c);
  const db = c.env.DB;
  const now = Date.now();
  const { cast, event, match } = await loadCastRow(c);
  const manage = await canManage(c, user, event);
  const mine = await onCast(db, cast.id, user.id);
  if (!manage && !(mine && !isBanned(user.banned_until))) throw new CastError(403, "Only the host, event admins and this cast's casters can change it.");
  if (match) checkMatchOpen(event, match);
  else checkEventOpen(event);
  const body = await readJson(c);
  const sets: string[] = [];
  const binds: unknown[] = [];
  if ("stream" in body) {
    const s = parseStream(body.stream);
    if (typeof s === "string") throw new CastError(400, s);
    sets.push("channel = ?", "stream_url = ?", "live_at = NULL");
    binds.push(s.channel, s.stream_url);
  }
  if ("starts_at" in body) {
    const t = parseTime(body.starts_at, now);
    if (t === "bad") throw new CastError(400, "Pick a date and time within the next year.");
    if (!match && t === null) throw new CastError(400, "Pick when the cast starts.");
    sets.push("starts_at = ?");
    binds.push(t);
  }
  if ("title" in body && !match) {
    const title = String(body.title ?? "").trim().slice(0, 80);
    if (!title) throw new CastError(400, "Give the cast a name.");
    sets.push("title = ?");
    binds.push(title);
  }
  if (!sets.length) throw new CastError(400, "Nothing to change.");
  await db.prepare(`UPDATE casts SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, cast.id).run();
  return c.json({ ok: true });
}));

/** Host: remove the cast. Its casters are told. */
casts.delete("/casts/:id", wrap(async (c) => {
  const user = needUser(c);
  const db = c.env.DB;
  const now = Date.now();
  const { cast, event, match } = await loadCastRow(c);
  if (!(await canManage(c, user, event)) && !(cast.created_by === user.id && (await liveCasterCount(db, cast.id, now)) === 0))
    throw new CastError(403, "Only the host or an event admin can remove a cast.");
  const ids = (await db.prepare("SELECT user_id FROM cast_casters WHERE cast_id = ? AND user_id != ?").bind(cast.id, user.id).all<{ user_id: number }>()).results.map((r) => r.user_id);
  const name = await castName(db, event, match, cast.title);
  const stmts = [db.prepare("DELETE FROM casts WHERE id = ?").bind(cast.id)];
  if (ids.length && event.status !== "completed" && match?.status !== "completed")
    stmts.push(notify(db, ids, event.id, `🎙 ${user.username} removed the cast of ${name}.`, match ? `/match?id=${match.id}` : `/event?id=${event.id}`, now));
  await db.batch(stmts);
  return c.json({ ok: true });
}));

// ---- Requests to cast ("Casters allowed" events) ----

interface RequestRow {
  id: number;
  event_id: number;
  match_id: number | null;
  cast_id: number | null;
  user_id: number;
  note: string | null;
  status: "pending" | "approved" | "declined";
  created_at: number;
}

/** The viewer's own requests (in one event, or everywhere), so pages can show "Requested" or "Declined". */
async function myRequests(db: D1Database, userId: number, eventId: number | null) {
  return (
    await db
      .prepare(
        `SELECT id, event_id, match_id, cast_id, status, created_at FROM cast_requests
          WHERE user_id = ?1 AND (?2 IS NULL OR event_id = ?2) ORDER BY id DESC LIMIT 500`,
      )
      .bind(userId, eventId)
      .all<{ id: number; event_id: number; match_id: number | null; cast_id: number | null; status: string; created_at: number }>()
  ).results;
}

/** Requests waiting for the host: every one in the event, or one match's. With the caster and what they asked for. */
async function pendingRequests(db: D1Database, event: EventRow, matchId: number | null) {
  const rows = (
    await db
      .prepare(
        `SELECT r.id, r.match_id, r.cast_id, r.note, r.created_at, u.id AS user_id, u.username, u.ign, u.avatar_at, u.twitch,
                k.title AS cast_title
           FROM cast_requests r JOIN users u ON u.id = r.user_id LEFT JOIN casts k ON k.id = r.cast_id
          WHERE r.event_id = ?1 AND r.status = 'pending' AND (?2 IS NULL OR r.match_id = ?2)
            AND (u.banned_until IS NULL OR u.banned_until <= ?3)
          ORDER BY r.created_at`,
      )
      .bind(event.id, matchId, Date.now())
      .all<{ id: number; match_id: number | null; cast_id: number | null; note: string | null; created_at: number; user_id: number; username: string; ign: string | null; avatar_at: number | null; twitch: string | null; cast_title: string | null }>()
  ).results;
  const out = [];
  for (const r of rows) {
    const m = r.match_id ? await db.prepare("SELECT * FROM matches WHERE id = ?").bind(r.match_id).first<MatchRow>() : null;
    out.push({
      id: r.id, match_id: r.match_id, cast_id: r.cast_id, note: r.note, created_at: r.created_at,
      what: await castName(db, event, m, r.cast_title),
      caster: { id: r.user_id, username: r.username, ign: r.ign, avatar_at: r.avatar_at, twitch: r.twitch },
    });
  }
  return out;
}

/** The host and the event's admins (who answer requests). */
function notifyRunners(db: D1Database, event: EventRow, message: string, link: string, now: number) {
  return db
    .prepare(
      `INSERT INTO notifications (user_id, event_id, message, link, created_at)
       SELECT u, ?1, ?2, ?3, ?4 FROM (SELECT organizer_id AS u FROM events WHERE id = ?1 UNION SELECT user_id FROM event_admins WHERE event_id = ?1)`,
    )
    .bind(event.id, message, link, now);
}

/**
 * A caster asks to cast a match ({ match_id }) or to join a whole-event cast ({ cast_id }), with an optional note.
 * Only in events with "Casters allowed" on. The host and event admins are told.
 */
casts.post("/cast-requests", wrap(async (c) => {
  const user = needUser(c);
  const db = c.env.DB;
  const now = Date.now();
  const body = await readJson(c);
  if (isBanned(user.banned_until)) throw new CastError(403, bannedMessage(user));
  if (!isCaster(user, await casterInfo(db, user.id))) throw new CastError(403, "Only players with the Caster badge can ask to cast. Casters apply on the Apply page (Caster tab).");
  let event: EventRow | null;
  let match: MatchRow | null = null;
  let cast: { id: number; title: string | null } | null = null;
  if (body.match_id !== undefined) {
    match = await db.prepare("SELECT * FROM matches WHERE id = ?").bind(Number(body.match_id) || 0).first<MatchRow>();
    if (!match) throw new CastError(404, "Match not found.");
    event = await getEvent(c, match.event_id);
    if (!event) throw new CastError(404, "Event not found.");
    checkMatchOpen(event, match);
    if (!hasTime(event, match)) throw new CastError(409, NO_TIME);
    if (await playsIn(db, user.id, match)) throw new CastError(400, "You're playing in this match, so you can't cast it.");
    cast = await db.prepare("SELECT id, title FROM casts WHERE match_id = ?").bind(match.id).first<{ id: number; title: string | null }>();
  } else {
    const k = await db.prepare("SELECT id, title, event_id, match_id FROM casts WHERE id = ?").bind(Number(body.cast_id) || 0).first<{ id: number; title: string | null; event_id: number; match_id: number | null }>();
    if (!k) throw new CastError(404, "Cast not found.");
    if (k.match_id) throw new CastError(400, "Ask to cast the match itself.");
    cast = k;
    event = await getEvent(c, k.event_id);
    if (!event) throw new CastError(404, "Event not found.");
    checkEventOpen(event);
  }
  if (!event.casters_allowed) throw new CastError(403, "The host hasn't allowed casters to ask to cast this event.");
  if (await canManage(c, user, event)) throw new CastError(400, "You run this event, so you can put yourself on the cast without asking.");
  if (cast) {
    if (await onCast(db, cast.id, user.id)) throw new CastError(409, "You're already casting this.");
    if ((await liveCasterCount(db, cast.id, now)) >= MAX_CASTERS) throw new CastError(409, `This cast already has ${MAX_CASTERS} casters.`);
  }
  const note = String(body.note ?? "").trim().slice(0, 300) || null;
  const old = await db
    .prepare(match ? "SELECT id, status FROM cast_requests WHERE user_id = ? AND match_id = ?" : "SELECT id, status FROM cast_requests WHERE user_id = ? AND cast_id = ?")
    .bind(user.id, match ? match.id : cast!.id)
    .first<{ id: number; status: string }>();
  if (old?.status === "pending") throw new CastError(409, "You've already asked. The host will answer soon.");
  if (old?.status === "declined") throw new CastError(409, "The host already declined your request for this one.");
  // An approved caster who left can ask again.
  if (old) await db.prepare("UPDATE cast_requests SET status = 'pending', note = ?, created_at = ?, decided_by = NULL, decided_at = NULL WHERE id = ?").bind(note, now, old.id).run();
  else
    await db
      .prepare("INSERT INTO cast_requests (event_id, match_id, cast_id, user_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(event.id, match?.id ?? null, match ? null : cast!.id, user.id, note, now)
      .run();
  const name = await castName(db, event, match, cast?.title ?? null);
  await notifyRunners(db, event, `🎙 ${user.username} asked to cast ${name}. Approve or decline it.`, castLink(event, match), now).run();
  return c.json({ ok: true });
}));

/** The caster takes back a request that's still waiting. */
casts.delete("/cast-requests/:id", wrap(async (c) => {
  const user = needUser(c);
  const db = c.env.DB;
  const r = await db.prepare("SELECT * FROM cast_requests WHERE id = ?").bind(Number(c.req.param("id")) || 0).first<RequestRow>();
  if (!r || r.user_id !== user.id) throw new CastError(404, "Request not found.");
  if (r.status !== "pending") throw new CastError(409, "The host already answered this request.");
  await db.prepare("DELETE FROM cast_requests WHERE id = ?").bind(r.id).run();
  return c.json({ ok: true });
}));

async function loadRequest(c: Context<AppEnv>) {
  const user = needUser(c);
  const db = c.env.DB;
  const r = await db.prepare("SELECT * FROM cast_requests WHERE id = ?").bind(Number(c.req.param("id")) || 0).first<RequestRow>();
  if (!r) throw new CastError(404, "Request not found.");
  const event = await getEvent(c, r.event_id);
  if (!event) throw new CastError(404, "Event not found.");
  if (!(await canManage(c, user, event))) throw new CastError(403, "Only the host or an event admin can answer requests to cast.");
  if (r.status !== "pending") throw new CastError(409, r.status === "approved" ? "This request was already approved." : "This request was already declined.");
  const match = r.match_id ? await db.prepare("SELECT * FROM matches WHERE id = ?").bind(r.match_id).first<MatchRow>() : null;
  const cast = r.cast_id
    ? await db.prepare("SELECT id, title FROM casts WHERE id = ?").bind(r.cast_id).first<{ id: number; title: string | null }>()
    : match ? await db.prepare("SELECT id, title FROM casts WHERE match_id = ?").bind(match.id).first<{ id: number; title: string | null }>() : null;
  const caster = await db.prepare("SELECT id, username, is_caster, banned_until FROM users WHERE id = ?").bind(r.user_id).first<{ id: number; username: string; is_caster: number; banned_until: number | null }>();
  if (!caster) throw new CastError(404, "That player is gone.");
  return { user, db, r, event, match, cast, caster };
}

/** Host or event admin: approve. The caster goes on the match's cast (made now if there isn't one). */
casts.post("/cast-requests/:id/approve", wrap(async (c) => {
  const { user, db, r, event, match, cast, caster } = await loadRequest(c);
  const now = Date.now();
  if (match) checkMatchOpen(event, match);
  else if (!cast) throw new CastError(404, "That cast was removed.");
  else checkEventOpen(event);
  if (!caster.is_caster) throw new CastError(400, `${caster.username} no longer has the Caster badge.`);
  if (isBanned(caster.banned_until)) throw new CastError(400, `${caster.username} is banned, so they can't cast right now.`);
  if (match && (await playsIn(db, caster.id, match))) throw new CastError(400, `${caster.username} is playing in this match now, so they can't cast it.`);
  let castId = cast?.id ?? null;
  const count = castId ? await liveCasterCount(db, castId, now) : 0;
  if (count >= MAX_CASTERS) throw new CastError(409, `This cast already has ${MAX_CASTERS} casters. Take one off first, or decline.`);
  if (castId && (await onCast(db, castId, caster.id))) {
    await db.prepare("UPDATE cast_requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?").bind(user.id, now, r.id).run();
    return c.json({ ok: true });
  }
  if (!castId) {
    // A new cast for the match. It counts as the caster's own, so it goes away if they stop casting it.
    const row = await db
      .prepare("INSERT INTO casts (event_id, match_id, created_by, created_at) VALUES (?, ?, ?, ?) RETURNING id")
      .bind(event.id, match!.id, caster.id, now)
      .first<{ id: number }>();
    castId = row!.id;
  }
  const name = await castName(db, event, match, cast?.title ?? null);
  const link = castLink(event, match);
  const stmts = [
    db.prepare("INSERT INTO cast_casters (cast_id, user_id, added_by, added_at) VALUES (?, ?, ?, ?)").bind(castId, caster.id, user.id, now),
    db.prepare("UPDATE cast_requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?").bind(user.id, now, r.id),
    notify(db, [caster.id], event.id, `🎙 ${user.username} approved your request: you're casting ${name}. Set your stream and time on the ${match ? "match" : "event"} page.`, link, now),
  ];
  if (match && count === 0) stmts.push(notifyTeams(db, event, match, `🎙 ${name} will be cast live by ${caster.username}.`, link, now, [user.id, caster.id]));
  if (count === 0) stmts.push(eventAlert(db, event.id, `🎙 **${name}** will be cast live by ${caster.username}.`, link, false));
  await db.batch(stmts);
  return c.json({ ok: true });
}));

/** Host or event admin: decline. The caster is told and can't ask for the same one again. */
casts.post("/cast-requests/:id/decline", wrap(async (c) => {
  const { user, db, r, event, match, cast, caster } = await loadRequest(c);
  const now = Date.now();
  const name = await castName(db, event, match, cast?.title ?? null);
  await db.batch([
    db.prepare("UPDATE cast_requests SET status = 'declined', decided_by = ?, decided_at = ? WHERE id = ?").bind(user.id, now, r.id),
    notify(db, [caster.id], event.id, `🎙 ${user.username} declined your request to cast ${name}.`, match ? `/match?id=${match.id}` : `/event?id=${event.id}`, now),
  ]);
  return c.json({ ok: true });
}));

// ---- Twitch check (called from syncTwitch) ----

/**
 * Twitch channels of casts that could be on air now (their own channel, or the first caster's Twitch), so the
 * 5-minute check covers casters who switched off being featured, and channels that aren't players'.
 */
export async function castChannels(db: D1Database, now: number) {
  const rows = (
    await db
      .prepare(
        `SELECT DISTINCT lower(COALESCE(c.channel, (
                  SELECT u.twitch FROM cast_casters cc JOIN users u ON u.id = cc.user_id
                   WHERE cc.cast_id = c.id AND (u.banned_until IS NULL OR u.banned_until <= ?1) ORDER BY cc.added_at, u.id LIMIT 1))) AS login
           FROM casts c JOIN events e ON e.id = c.event_id LEFT JOIN matches m ON m.id = c.match_id
          WHERE c.stream_url IS NULL AND e.status != 'completed' AND (c.match_id IS NULL OR m.status = 'pending')
            AND (COALESCE(m.sched_at, c.starts_at) IS NULL OR COALESCE(m.sched_at, c.starts_at) BETWEEN ?2 AND ?3 OR (c.match_id IS NOT NULL AND e.status = 'in_progress'))`,
      )
      .bind(now, now - EVENT_WINDOW, now + EARLY)
      .all<{ login: string | null }>()
  ).results;
  return rows.map((r) => r.login).filter((x): x is string => !!x);
}

/** After a Twitch check: mark casts whose own channel is live. */
export function markLiveCasts(db: D1Database, logins: string[], now: number) {
  return db
    .prepare("UPDATE casts SET live_at = ? WHERE channel IS NOT NULL AND lower(channel) IN (SELECT value FROM json_each(?))")
    .bind(now, JSON.stringify(logins));
}
