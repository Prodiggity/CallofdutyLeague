import { Hono } from "hono";
import type { AppEnv, Env } from "./types";
import { isBanned } from "./auth";
import { fail, readJson } from "./util";
import { castChannels, markLiveCasts, sendLiveCastAlerts } from "./casts";

// Twitch streams: players add their Twitch name under Settings > Public profile (profiles link to it, with a
// LIVE badge while live, but don't embed it). Each week the home page features one stream, picked at
// random from players who are live on Twitch at the time.
//
// Knowing who is live needs the Twitch API, which needs a (free) Twitch app: set the Worker secrets
// TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET. The cron asks Twitch every 5 minutes which channels are live.
// Without the keys the featured stream section stays hidden.
//
// Admins can instead hand-pick a Twitch channel (a player's, or any channel) on the Admin page; it stays
// featured until they switch back to random. While it's offline the home page fills in with a live player.
//
// When the week's featured streamer is offline, the home page fills in with another player who is live
// right now (the same one for the rest of the hour), and the featured streamer gets the spot back as soon
// as they go live again. When nobody is live, the section is hidden.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How often the cron asks Twitch who is live. */
export const TWITCH_CHECK_MINUTES = 5;
/** A channel counts as live if Twitch said so within this long (two missed checks and it's offline). */
const LIVE_WINDOW = (TWITCH_CHECK_MINUTES * 2 + 2) * MINUTE;
/** At most this many channels are checked per run (100 per request). */
const MAX_CHANNELS = 2000;

export function twitchEnabled(env: Env) {
  return !!(env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET);
}

/** Monday 00:00 UTC of the week `now` is in. */
export function weekStart(now: number) {
  const d = new Date(now);
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - sinceMonday * DAY;
}

/** Whether a player counts as live now (null when the Twitch keys aren't set, so nobody can know). */
export function isLive(env: Env, liveAt: number | null | undefined, now = Date.now()) {
  if (!twitchEnabled(env)) return null;
  return !!liveAt && liveAt >= now - LIVE_WINDOW;
}

/** Players who may be shown: a Twitch name, the player switched on in Settings, and not banned. */
const ELIGIBLE = `u.twitch IS NOT NULL AND u.twitch_embed = 1 AND (u.banned_until IS NULL OR u.banned_until <= ?1)`;
const LIVE = `${ELIGIBLE} AND u.twitch_live_at >= ?2`;

interface StreamRow {
  id: number;
  username: string;
  ign: string | null;
  avatar_at: number | null;
  twitch: string;
  twitch_title: string | null;
  twitch_game: string | null;
  twitch_live_at: number | null;
}
const STREAM_COLS = "u.id, u.username, u.ign, u.avatar_at, u.twitch, u.twitch_title, u.twitch_game, u.twitch_live_at";

function randomIndex(n: number) {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % n;
}

async function liveIds(db: D1Database, now: number) {
  return (await db.prepare(`SELECT u.id FROM users u WHERE ${LIVE} ORDER BY u.id`).bind(now, now - LIVE_WINDOW).all<{ id: number }>()).results.map((r) => r.id);
}

/**
 * Pick this week's featured stream at random from the players live right now.
 * Unless `force`, keeps a pick that's already made (and still allowed). Returns the picked user id, or null when nobody is live.
 */
export async function pickFeatured(env: Env, now = Date.now(), opts: { force?: boolean; by?: number | null } = {}) {
  const db = env.DB;
  const week = weekStart(now);
  if (!opts.force) {
    const cur = await db
      .prepare(`SELECT f.user_id FROM featured_streams f JOIN users u ON u.id = f.user_id WHERE f.week_start = ?3 AND ${ELIGIBLE}`)
      .bind(now, null, week)
      .first<{ user_id: number }>();
    if (cur) return cur.user_id;
  }
  const ids = await liveIds(db, now);
  if (!ids.length) return null;
  const id = ids[randomIndex(ids.length)];
  await db
    .prepare(
      `INSERT INTO featured_streams (week_start, user_id, picked_at, picked_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(week_start) DO UPDATE SET user_id = excluded.user_id, picked_at = excluded.picked_at, picked_by = excluded.picked_by`,
    )
    .bind(week, id, now, opts.by ?? null)
    .run();
  return id;
}

/** A Twitch app access token (client credentials), kept in D1 until it nearly expires. */
async function appToken(env: Env, now: number, fresh = false) {
  const db = env.DB;
  if (!fresh) {
    const row = await db.prepare("SELECT token, token_expires_at FROM twitch_state WHERE id = 1").first<{ token: string | null; token_expires_at: number | null }>();
    if (row?.token && (row.token_expires_at ?? 0) > now + HOUR) return row.token;
  }
  const body = new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID!, client_secret: env.TWITCH_CLIENT_SECRET!, grant_type: "client_credentials" });
  const res = await fetch(`${env.TWITCH_AUTH_API ?? "https://id.twitch.tv"}/oauth2/token`, { method: "POST", body });
  if (!res.ok) throw new Error(`Twitch refused the app keys (${res.status}). Check TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET.`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  await db.prepare("UPDATE twitch_state SET token = ?, token_expires_at = ? WHERE id = 1").bind(j.access_token, now + j.expires_in * 1000).run();
  return j.access_token;
}

/**
 * Ask Twitch which players' channels are live, record it, and make this week's pick if there isn't one yet.
 * Runs from the cron every few minutes, and from the Admin page's "Check Twitch now".
 */
export async function syncTwitch(env: Env, now = Date.now()) {
  if (!twitchEnabled(env)) return { enabled: false as const };
  const db = env.DB;
  try {
    const channels = (
      await db.prepare(`SELECT DISTINCT lower(u.twitch) AS login FROM users u WHERE ${ELIGIBLE} LIMIT ${MAX_CHANNELS}`).bind(now).all<{ login: string }>()
    ).results.map((r) => r.login);
    const state = await db.prepare("SELECT mode, manual_channel FROM twitch_state WHERE id = 1").first<{ mode: string; manual_channel: string | null }>();
    const manual = state?.mode === "manual" && state.manual_channel ? state.manual_channel.toLowerCase() : null;
    if (manual && !channels.includes(manual)) channels.push(manual);
    // Channels of casts that could be on air now (the Watch page and match pages show them as live).
    for (const ch of await castChannels(db, now)) if (!channels.includes(ch)) channels.push(ch);
    const api = env.TWITCH_API ?? "https://api.twitch.tv";
    let token = await appToken(env, now);
    const live: { login: string; title: string; game: string }[] = [];
    for (let i = 0; i < channels.length; i += 100) {
      const qs = channels.slice(i, i + 100).map((l) => `user_login=${encodeURIComponent(l)}`).join("&");
      const get = (t: string) => fetch(`${api}/helix/streams?type=live&first=100&${qs}`, { headers: { "Client-Id": env.TWITCH_CLIENT_ID!, Authorization: `Bearer ${t}` } });
      let res = await get(token);
      if (res.status === 401) {
        token = await appToken(env, now, true);
        res = await get(token);
      }
      if (!res.ok) throw new Error(`Twitch answered ${res.status} when checking who is live.`);
      const j = (await res.json()) as { data: { user_login: string; title?: string; game_name?: string; type?: string }[] };
      for (const s of j.data ?? []) if (!s.type || s.type === "live") live.push({ login: s.user_login.toLowerCase(), title: s.title ?? "", game: s.game_name ?? "" });
    }
    const stmts = live.map((s) =>
      db.prepare("UPDATE users SET twitch_live_at = ?, twitch_title = ?, twitch_game = ? WHERE lower(twitch) = ?").bind(now, s.title.slice(0, 200) || null, s.game.slice(0, 80) || null, s.login),
    );
    if (live.length) stmts.push(markLiveCasts(db, live.map((s) => s.login), now));
    const m = manual ? live.find((s) => s.login === manual) : undefined;
    if (m)
      stmts.push(db.prepare("UPDATE twitch_state SET manual_live_at = ?, manual_title = ?, manual_game = ? WHERE id = 1").bind(now, m.title.slice(0, 200) || null, m.game.slice(0, 80) || null));
    stmts.push(db.prepare("UPDATE twitch_state SET checked_at = ?, live_count = ?, last_error = NULL WHERE id = 1").bind(now, live.length));
    await db.batch(stmts);
    await sendLiveCastAlerts(db, live.map((s) => s.login), now);
    await pickFeatured(env, now);
    return { enabled: true as const, checked: channels.length, live: live.length };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).slice(0, 300);
    await db.prepare("UPDATE twitch_state SET last_error = ? WHERE id = 1").bind(msg).run();
    throw e;
  }
}

interface ManualState {
  mode: string;
  manual_channel: string | null;
  manual_user_id: number | null;
  manual_live_at: number | null;
  manual_title: string | null;
  manual_game: string | null;
}

/**
 * What the home page shows. Random mode: this week's pick if live, else another live player, else nothing.
 * Hand-picked mode: the admin's channel if live (or always, when the site
 * can't tell who is live: no Twitch keys), else another live player, else nothing.
 */
export async function homeStream(env: Env, now = Date.now()) {
  const db = env.DB;
  const enabled = twitchEnabled(env);
  const st = await db
    .prepare("SELECT mode, manual_channel, manual_user_id, manual_live_at, manual_title, manual_game FROM twitch_state WHERE id = 1")
    .first<ManualState>();
  const out = (s: StreamRow, isFeatured: boolean, live: boolean | null = true) => ({
    user_id: s.id,
    username: s.username,
    ign: s.ign,
    avatar_at: s.avatar_at,
    channel: s.twitch,
    title: s.twitch_title,
    game: s.twitch_game,
    featured: isFeatured,
    handpicked: false,
    live,
  });

  let featured: { name: string; channel: string; handpicked: boolean } | null = null;
  if (st?.mode === "manual" && st.manual_channel) {
    // A hand-picked player who has since been banned or switched featuring off isn't shown.
    const player = st.manual_user_id
      ? await db.prepare(`SELECT ${STREAM_COLS} FROM users u WHERE u.id = ?2 AND (u.banned_until IS NULL OR u.banned_until <= ?1)`).bind(now, st.manual_user_id).first<StreamRow>()
      : null;
    if (!st.manual_user_id || player) {
      const live = isLive(env, st.manual_live_at, now);
      if (live !== false) {
        return {
          stream: {
            user_id: player?.id ?? null,
            username: player?.username ?? null,
            ign: player?.ign ?? null,
            avatar_at: player?.avatar_at ?? null,
            channel: st.manual_channel,
            title: live ? st.manual_title : null,
            game: live ? st.manual_game : null,
            featured: true,
            handpicked: true,
            live,
          },
          featured: null,
        };
      }
      featured = { name: player?.username ?? st.manual_channel, channel: st.manual_channel, handpicked: true };
    }
  } else if (enabled) {
    const pick = await db
      .prepare(`SELECT ${STREAM_COLS} FROM featured_streams f JOIN users u ON u.id = f.user_id WHERE f.week_start = ?3 AND ${ELIGIBLE}`)
      .bind(now, null, weekStart(now))
      .first<StreamRow>();
    if (pick && isLive(env, pick.twitch_live_at, now)) return { stream: out(pick, true), featured: null };
    if (pick) featured = { name: pick.username, channel: pick.twitch, handpicked: false };
  }
  if (!enabled) return null;
  // Fill in with someone live now, keeping the same one for the hour so the page doesn't jump around.
  const live = (await db.prepare(`SELECT ${STREAM_COLS} FROM users u WHERE ${LIVE} ORDER BY u.id`).bind(now, now - LIVE_WINDOW).all<StreamRow>()).results
    .filter((s) => s.twitch.toLowerCase() !== featured?.channel.toLowerCase());
  if (!live.length) return null;
  const hour = Math.floor(now / HOUR);
  return { stream: out(live[hour % live.length], false), featured };
}

// ---- Public: the home page's stream ----
export const twitch = new Hono<AppEnv>();

twitch.get("/featured-stream", async (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ enabled: twitchEnabled(c.env), ...((await homeStream(c.env)) ?? { stream: null, featured: null }) });
});

// ---- Admin page: Twitch status, this week's pick, pick again ----
export const adminTwitch = new Hono<AppEnv>();

async function adminState(env: Env) {
  const db = env.DB;
  const now = Date.now();
  const week = weekStart(now);
  const [state, pick, counts] = await Promise.all([
    db
      .prepare(
        `SELECT t.checked_at, t.live_count, t.last_error, t.mode, t.manual_channel, t.manual_live_at, t.manual_set_at,
                mu.username AS manual_username, sb.username AS manual_set_by
           FROM twitch_state t LEFT JOIN users mu ON mu.id = t.manual_user_id LEFT JOIN users sb ON sb.id = t.manual_set_by
          WHERE t.id = 1`,
      )
      .first<Record<string, unknown> & { manual_live_at: number | null }>(),
    db
      .prepare(
        `SELECT f.week_start, f.picked_at, u.username, u.twitch, u.twitch_live_at, b.username AS picked_by
           FROM featured_streams f LEFT JOIN users u ON u.id = f.user_id LEFT JOIN users b ON b.id = f.picked_by
          WHERE f.week_start = ?`,
      )
      .bind(week)
      .first<{ week_start: number; picked_at: number; username: string | null; twitch: string | null; twitch_live_at: number | null; picked_by: string | null }>(),
    db
      .prepare(`SELECT COUNT(*) AS channels, SUM(CASE WHEN u.twitch_live_at >= ?2 THEN 1 ELSE 0 END) AS live FROM users u WHERE ${ELIGIBLE}`)
      .bind(now, now - LIVE_WINDOW)
      .first<{ channels: number; live: number | null }>(),
  ]);
  return {
    enabled: twitchEnabled(env),
    week_start: week,
    next_week: week + 7 * DAY,
    state: state ? { ...state, manual_live: isLive(env, state.manual_live_at, now) } : null,
    pick: pick ? { ...pick, live: isLive(env, pick.twitch_live_at, now) } : null,
    channels: counts?.channels ?? 0,
    live_now: counts?.live ?? 0,
  };
}

adminTwitch.get("/twitch", async (c) => c.json(await adminState(c.env)));

/** Ask Twitch now instead of waiting for the next 5-minute check. */
adminTwitch.post("/twitch/check", async (c) => {
  if (!twitchEnabled(c.env)) return fail(c, 400, "Add the Twitch app keys first (see the steps on this card).");
  try {
    await syncTwitch(c.env);
  } catch (e) {
    return fail(c, 502, String((e as Error)?.message ?? e));
  }
  return c.json(await adminState(c.env));
});

/** Pick this week's featured stream again, at random from who is live now. */
adminTwitch.post("/twitch/repick", async (c) => {
  if (!twitchEnabled(c.env)) return fail(c, 400, "Add the Twitch app keys first (see the steps on this card).");
  await readJson(c);
  const id = await pickFeatured(c.env, Date.now(), { force: true, by: c.get("user")!.id });
  if (!id) return fail(c, 400, "Nobody is live on Twitch right now, so there's no one to pick. Try again later.");
  return c.json(await adminState(c.env));
});

const CHANNEL_RE = /^[A-Za-z0-9_]{3,25}$/;

/**
 * Choose the mode: { mode: "random" } or { mode: "manual", pick }. `pick` is a player's username
 * (their Twitch name is used) or a Twitch channel name or link.
 */
adminTwitch.put("/twitch/mode", async (c) => {
  const db = c.env.DB;
  const me = c.get("user")!;
  const body = await readJson(c);
  if (body.mode === "random") {
    await db.prepare("UPDATE twitch_state SET mode = 'random' WHERE id = 1").run();
    if (twitchEnabled(c.env)) await pickFeatured(c.env).catch(() => null);
    return c.json(await adminState(c.env));
  }
  if (body.mode !== "manual") return fail(c, 400, "Choose Random or Hand-picked.");
  const raw = String(body.pick ?? "").trim().replace(/^https?:\/\/(www\.)?twitch\.tv\//i, "").replace(/^@/, "").replace(/[/?#].*$/, "");
  if (!raw) return fail(c, 400, "Type a player's username or a Twitch channel name.");
  const now = Date.now();
  type P = { id: number; username: string; twitch: string | null; twitch_embed: number; banned_until: number | null; twitch_live_at: number | null; twitch_title: string | null; twitch_game: string | null };
  const cols = "id, username, twitch, twitch_embed, banned_until, twitch_live_at, twitch_title, twitch_game";
  // A player by username first, then a player whose Twitch name it is.
  let player = await db.prepare(`SELECT ${cols} FROM users WHERE username = ? COLLATE NOCASE`).bind(raw).first<P>();
  if (player && !player.twitch) {
    const byChannel = await db.prepare(`SELECT ${cols} FROM users WHERE lower(twitch) = lower(?)`).bind(raw).first<P>();
    if (!byChannel) return fail(c, 400, `${player.username} hasn't added a Twitch name to their profile.`);
    player = byChannel;
  }
  if (!player) player = await db.prepare(`SELECT ${cols} FROM users WHERE lower(twitch) = lower(?)`).bind(raw).first<P>();
  const channel = player?.twitch ?? raw;
  if (!CHANNEL_RE.test(channel)) return fail(c, 400, "Twitch names are 3 to 25 letters, numbers or underscores.");
  if (player && isBanned(player.banned_until)) return fail(c, 400, `${player.username} is banned, so their stream can't be featured.`);
  if (player && !player.twitch_embed) return fail(c, 400, `${player.username} has switched off being featured in their settings.`);
  await db
    .prepare(
      `UPDATE twitch_state SET mode = 'manual', manual_channel = ?, manual_user_id = ?,
         manual_live_at = ?, manual_title = ?, manual_game = ?, manual_set_at = ?, manual_set_by = ? WHERE id = 1`,
    )
    .bind(channel, player?.id ?? null, player?.twitch_live_at ?? null, player?.twitch_title ?? null,
      player?.twitch_game ?? null, now, me.id)
    .run();
  // Find out straight away whether a non-player channel is live.
  if (twitchEnabled(c.env)) await syncTwitch(c.env).catch(() => null);
  return c.json(await adminState(c.env));
});
