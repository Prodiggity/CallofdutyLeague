import { Hono } from "hono";
import type { Context } from "hono";
import { ACHIEVEMENTS } from "./achievements";
import { isBanned, requireUser } from "./auth";
import { randomToken } from "./crypto";
import { api, botChannel, BRAND, COLOR, cantPostMessage, dmChannel, guildChannels, siteOrigin } from "./discord";
import { bestOfFor, matchWhere } from "./events";
import type { EventRow, MatchRow } from "./events";
import { playerHistory, playerStints } from "./profiles";
import type { CreditedMatch } from "./profiles";
import { playedMaps } from "./stats";
import type { AppEnv, Env } from "./types";
import { fail, readJson } from "./util";
import { buildVeto, DEFAULT_ORDER, MODE_NAMES, MODES } from "./veto";
import type { Mode, Veto } from "./veto";

// Shareable cards: picture cards for a finished match, a trophy, or a player's season recap.
//
// The site sends the numbers (GET /api/cards/...) and the browser draws the card (public/share-card.js),
// so players can download it straight away. Posting it to Discord or copying a share link uploads the
// finished picture (share_cards table) so Discord, X and other sites can show it: /c/<token> is a small
// page with the card as its preview image, and the bot posts the card in a DM or a channel.
//
// "Season" for a player: there are no site-wide seasons, so a recap covers a calendar year (default:
// this year), the last 90 days, all time, or one season of a host series (that league or tournament
// season plus its minors).

export const shareCards = new Hono<AppEnv>();

const PLACE_NAMES: Record<number, string> = { 1: "Champion", 2: "Runner-up", 3: "3rd place", 4: "Top 4", 8: "Top 8" };
const KEEP_PER_PLAYER = 30;
const MAX_PNG = 1_500_000;
const DAY = 86_400_000;

type Logo = { kind: "event" | "series" | "team" | "user"; id: number; at: number } | null;

const parse = <T>(json: string | null): T | null => (json ? (JSON.parse(json) as T) : null);

function eventLogo(e: { id: number; logo_at: number | null; series_id: number | null }, seriesLogoAt: number | null): Logo {
  if (e.logo_at) return { kind: "event", id: e.id, at: e.logo_at };
  if (e.series_id && seriesLogoAt) return { kind: "series", id: e.series_id, at: seriesLogoAt };
  return null;
}

class CardError extends Error {
  constructor(public status: 400 | 404, message: string) {
    super(message);
  }
}

async function seriesLogoAt(db: D1Database, seriesId: number | null) {
  if (!seriesId) return null;
  return (await db.prepare("SELECT logo_at FROM series WHERE id = ?").bind(seriesId).first<{ logo_at: number | null }>())?.logo_at ?? null;
}

// ---- Match result ----

export async function matchCard(db: D1Database, matchId: number) {
  const match = await db.prepare("SELECT * FROM matches WHERE id = ?").bind(matchId).first<MatchRow & { updated_at: number; stats_status: string | null }>();
  if (!match) throw new CardError(404, "Match not found.");
  if (match.status !== "completed" || match.is_bye || !match.team1_id || !match.team2_id) throw new CardError(400, "Cards are made once a match is finished.");
  const event = await db.prepare("SELECT * FROM events WHERE id = ?").bind(match.event_id).first<EventRow>();
  if (!event) throw new CardError(404, "Event not found.");
  const teams = (
    await db
      .prepare(
        `SELECT t.id, COALESCE(su.username, t.name) AS name, t.tag, t.logo_at, t.solo_user_id, su.avatar_at
           FROM teams t LEFT JOIN users su ON su.id = t.solo_user_id WHERE t.id IN (?, ?)`,
      )
      .bind(match.team1_id, match.team2_id)
      .all<{ id: number; name: string; tag: string; logo_at: number | null; solo_user_id: number | null; avatar_at: number | null }>()
  ).results;
  const team = (id: number, score: number | null) => {
    const t = teams.find((x) => x.id === id);
    const logo: Logo = t?.solo_user_id ? (t.avatar_at ? { kind: "user", id: t.solo_user_id, at: t.avatar_at } : null) : t?.logo_at ? { kind: "team", id, at: t.logo_at } : null;
    return { id, name: t?.name ?? "Team", tag: t?.solo_user_id ? "" : t?.tag ?? "", logo, score: score ?? 0, won: match.winner_id === id };
  };
  const maps = (await playedMaps(db, event, match)).map((m) => ({ n: m.n, mode: m.mode, mode_name: MODE_NAMES[m.mode], map: m.map, score: m.score }));

  // Top player of the match: most kills across the confirmed scoreboards (only once both teams agreed).
  let top = null;
  if (match.stats_status === "final") {
    top = await db
      .prepare(
        `SELECT u.username, u.ign, s.team_id, SUM(s.kills) AS kills, SUM(s.deaths) AS deaths, SUM(s.damage) AS damage
           FROM player_map_stats s JOIN users u ON u.id = s.user_id WHERE s.match_id = ?
          GROUP BY s.user_id ORDER BY kills DESC, deaths ASC LIMIT 1`,
      )
      .bind(match.id)
      .first<{ username: string; ign: string | null; team_id: number; kills: number; deaths: number; damage: number }>();
  }
  const t1 = team(match.team1_id, match.score1);
  const t2 = team(match.team2_id, match.score2);
  return {
    kind: "match" as const,
    title: `${t1.name} ${t1.score}-${t2.score} ${t2.name}`,
    link: `/match?id=${match.id}`,
    event: { id: event.id, name: event.name, kind: event.kind, team_size: event.team_size, logo: eventLogo(event, await seriesLogoAt(db, event.series_id)) },
    where: matchWhere(event.kind, match),
    best_of: bestOfFor(event, match),
    at: match.updated_at,
    teams: [t1, t2],
    forfeit: match.forfeit_team_id !== null,
    maps,
    top,
  };
}

// ---- Trophy ----

async function playerRow(db: D1Database, username: string) {
  const p = await db.prepare("SELECT id, username, ign, avatar_at FROM users WHERE username = ?").bind(username).first<{ id: number; username: string; ign: string | null; avatar_at: number | null }>();
  if (!p) throw new CardError(404, "Player not found.");
  return p;
}

const playerOut = (p: { id: number; username: string; ign: string | null; avatar_at: number | null }) => ({
  username: p.username,
  ign: p.ign,
  avatar: p.avatar_at ? ({ kind: "user", id: p.id, at: p.avatar_at } as Logo) : null,
});

function sumRecord(list: CreditedMatch[]) {
  const r = { wins: 0, losses: 0, maps_won: 0, maps_lost: 0 };
  for (const c of list) {
    r.wins += c.won ? 1 : 0;
    r.losses += c.won ? 0 : 1;
    r.maps_won += c.us;
    r.maps_lost += c.them;
  }
  return r;
}

export async function trophyCard(db: D1Database, username: string, eventId: number) {
  const p = await playerRow(db, username);
  const { credited, trophies } = await playerHistory(db, p.id, await playerStints(db, p.id));
  const trophy = trophies.find((t) => t.event_id === eventId);
  if (!trophy) throw new CardError(404, "That player has no trophy from that event.");
  const event = await db.prepare("SELECT id, name, kind, team_size, logo_at, series_id, series_season FROM events WHERE id = ?").bind(eventId)
    .first<{ id: number; name: string; kind: string; team_size: number; logo_at: number | null; series_id: number | null; series_season: number | null }>();
  if (!event) throw new CardError(404, "Event not found.");
  const mine = credited.filter((c) => c.m.event_id === eventId);
  const teamId = mine[0]?.mine ?? null;
  const team = teamId
    ? await db.prepare("SELECT id, name, tag, logo_at, solo_user_id FROM teams WHERE id = ?").bind(teamId).first<{ id: number; name: string; tag: string; logo_at: number | null; solo_user_id: number | null }>()
    : null;
  const series = event.series_id
    ? await db.prepare("SELECT name, logo_at FROM series WHERE id = ?").bind(event.series_id).first<{ name: string; logo_at: number | null }>()
    : null;
  const placeName = PLACE_NAMES[trophy.place] ?? `Top ${trophy.place}`;
  return {
    kind: "trophy" as const,
    title: `${p.username}: ${placeName}, ${event.name}`,
    link: `/event?id=${event.id}`,
    player: playerOut(p),
    place: trophy.place,
    place_name: placeName,
    event: {
      id: event.id, name: event.name, kind: event.kind, team_size: event.team_size,
      season: series && event.series_season ? `${series.name} · Season ${event.series_season}` : null,
      logo: eventLogo(event, series?.logo_at ?? null),
    },
    team: team && !team.solo_user_id ? { name: team.name, tag: team.tag, logo: team.logo_at ? ({ kind: "team", id: team.id, at: team.logo_at } as Logo) : null } : null,
    record: sumRecord(mine),
    at: trophy.at,
  };
}

// ---- Season recap ----

interface Period {
  key: string;
  label: string;
  from: number;
  to: number;
  events?: Set<number>; // a series season: only these events
}

/** The periods a player can make a recap for: years they played in, last 90 days, all time, and series seasons. */
async function periodsFor(db: D1Database, credited: CreditedMatch[], now: number) {
  const years = [...new Set(credited.map((c) => new Date(c.m.updated_at).getUTCFullYear()))];
  const thisYear = new Date(now).getUTCFullYear();
  if (!years.includes(thisYear)) years.push(thisYear);
  const out: Period[] = years.sort((a, b) => b - a).map((y) => ({ key: `year:${y}`, label: `${y} season`, from: Date.UTC(y, 0, 1), to: Date.UTC(y + 1, 0, 1) }));
  out.push({ key: "90d", label: "Last 90 days", from: now - 90 * DAY, to: now + DAY });
  out.push({ key: "all", label: "All time", from: 0, to: now + DAY });
  // Series seasons: the season's own event plus its minors.
  const eventIds = [...new Set(credited.map((c) => c.m.event_id))];
  if (eventIds.length) {
    const rows = (
      await db
        .prepare(
          `SELECT e.id, COALESCE(e.series_id, pe.series_id) AS series_id, COALESCE(e.series_season, pe.series_season) AS season, s.name
             FROM events e LEFT JOIN events pe ON pe.id = e.parent_event_id
             JOIN series s ON s.id = COALESCE(e.series_id, pe.series_id)
            WHERE e.id IN (SELECT value FROM json_each(?)) AND COALESCE(e.series_season, pe.series_season) IS NOT NULL`,
        )
        .bind(JSON.stringify(eventIds))
        .all<{ id: number; series_id: number; season: number; name: string }>()
    ).results;
    const seasons = new Map<string, Period>();
    for (const r of rows) {
      const key = `series:${r.series_id}:${r.season}`;
      const p = seasons.get(key) ?? { key, label: `${r.name} · Season ${r.season}`, from: 0, to: now + DAY, events: new Set<number>() };
      p.events!.add(r.id);
      seasons.set(key, p);
    }
    out.push(...[...seasons.values()].sort((a, b) => a.label.localeCompare(b.label)));
  }
  return out;
}

/** The mode of each map with a score, for the credited matches (veto modes, else the CDL mode order). */
async function mapModes(db: D1Database, list: CreditedMatch[]) {
  const ids = list.map((c) => c.m.id).slice(0, 500);
  if (!ids.length) return [];
  const rows = (
    await db
      .prepare(
        `SELECT m.id, m.veto, m.map_scores, m.stage, m.bracket, m.label, e.best_of, e.final_best_of, e.game_mode, m.team1_id
           FROM matches m JOIN events e ON e.id = m.event_id WHERE m.id IN (SELECT value FROM json_each(?)) AND m.map_scores IS NOT NULL`,
      )
      .bind(JSON.stringify(ids))
      .all<{ id: number; veto: string | null; map_scores: string; stage: string; bracket: string | null; label: string | null; best_of: number; final_best_of: number | null; game_mode: string | null; team1_id: number }>()
  ).results;
  let rules: string | null = null;
  const mineOf = new Map(list.map((c) => [c.m.id, c.mine]));
  const out: { mode: Mode; won: boolean }[] = [];
  for (const r of rows) {
    const scores = parse<[number, number][]>(r.map_scores) ?? [];
    let modes: Mode[] = parse<Veto>(r.veto)?.games.map((g) => g.mode) ?? [];
    if (!modes.length) {
      rules ??= (await db.prepare("SELECT content FROM site_rules WHERE id = 1").first<{ content: string }>())?.content ?? "";
      const plan = buildVeto(rules, bestOfFor(r, r as unknown as MatchRow), r.game_mode);
      const single = MODES.includes(r.game_mode as Mode) ? (r.game_mode as Mode) : null;
      modes = plan ? plan.games.map((g) => g.mode) : single ? Array<Mode>(7).fill(single) : DEFAULT_ORDER;
    }
    const first = mineOf.get(r.id) === r.team1_id;
    scores.forEach(([a, b], i) => out.push({ mode: modes[i] ?? DEFAULT_ORDER[i] ?? "hardpoint", won: first ? a > b : b > a }));
  }
  return out;
}

export async function seasonCard(db: D1Database, username: string, periodKey: string | undefined) {
  const p = await playerRow(db, username);
  const now = Date.now();
  const { credited, trophies } = await playerHistory(db, p.id, await playerStints(db, p.id));
  const periods = await periodsFor(db, credited, now);
  const period = periods.find((x) => x.key === periodKey) ?? periods[0];
  const inPeriod = (eventId: number, at: number) => (period.events ? period.events.has(eventId) : at >= period.from && at < period.to);
  const list = credited.filter((c) => inPeriod(c.m.event_id, c.m.updated_at));

  // Best mode: best map win rate (at least 3 maps of it), more maps breaking ties.
  const byMode = new Map<Mode, { won: number; lost: number }>();
  for (const m of await mapModes(db, list)) {
    const v = byMode.get(m.mode) ?? { won: 0, lost: 0 };
    if (m.won) v.won++; else v.lost++;
    byMode.set(m.mode, v);
  }
  const modes = MODES.filter((m) => byMode.has(m)).map((m) => ({ mode: m, name: MODE_NAMES[m], ...byMode.get(m)! }));
  const rate = (x: { won: number; lost: number }) => x.won / Math.max(1, x.won + x.lost);
  const best = [...modes].filter((m) => m.won + m.lost >= 3).sort((a, b) => rate(b) - rate(a) || b.won + b.lost - (a.won + a.lost))[0] ?? null;

  // Trophies and achievements in the period (a series season uses its dates for achievements).
  const titles = trophies.filter((t) => inPeriod(t.event_id, t.at)).map((t) => ({ place: t.place, place_name: PLACE_NAMES[t.place] ?? `Top ${t.place}`, event_name: t.event_name, kind: t.kind }));
  let from = period.from, to = period.to;
  if (period.events) {
    const times = list.map((c) => c.m.updated_at);
    from = times.length ? Math.min(...times) - DAY : now;
    to = times.length ? Math.max(...times) + DAY : now;
  }
  const earned = (
    await db.prepare("SELECT achievement, earned_at FROM user_achievements WHERE user_id = ? AND earned_at >= ? AND earned_at < ? ORDER BY earned_at DESC")
      .bind(p.id, from, to).all<{ achievement: string; earned_at: number }>()
  ).results;
  const achievements = earned
    .map((e) => ACHIEVEMENTS.find((a) => a.key === e.achievement))
    .filter((a): a is (typeof ACHIEVEMENTS)[number] => !!a)
    .map((a) => ({ key: a.key, icon: a.icon, name: a.name }));

  // Confirmed scoreboard stats from the same matches.
  const ids = JSON.stringify(list.map((c) => c.m.id));
  const st = list.length
    ? await db.prepare(
        `SELECT COUNT(*) AS maps, COALESCE(SUM(kills), 0) AS kills, COALESCE(SUM(deaths), 0) AS deaths, COALESCE(SUM(damage), 0) AS damage
           FROM player_map_stats WHERE user_id = ? AND match_id IN (SELECT value FROM json_each(?))`,
      ).bind(p.id, ids).first<{ maps: number; kills: number; deaths: number; damage: number }>()
    : null;

  const teamIds = [...new Set(list.map((c) => c.mine))];
  const teams = teamIds.length
    ? (await db.prepare("SELECT id, name, tag, solo_user_id FROM teams WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(teamIds)).all<{ id: number; name: string; tag: string; solo_user_id: number | null }>()).results
        .filter((t) => !t.solo_user_id)
        .map((t) => ({ name: t.name, tag: t.tag }))
    : [];
  const record = sumRecord(list);
  return {
    kind: "season" as const,
    title: `${p.username}'s ${period.label} recap`,
    link: `/player?u=${encodeURIComponent(p.username)}`,
    player: playerOut(p),
    period: { key: period.key, label: period.label },
    periods: periods.map((x) => ({ key: x.key, label: x.label })),
    record,
    events: new Set(list.map((c) => c.m.event_id)).size,
    best_mode: best,
    modes,
    titles,
    achievements,
    stats: st && st.maps ? st : null,
    teams,
  };
}

// ---- Reading the card numbers ----

function cardFail(c: Context<AppEnv>, err: unknown) {
  if (err instanceof CardError) return fail(c, err.status, err.message);
  throw err;
}

shareCards.get("/cards/match/:id{[0-9]+}", async (c) => {
  try { return c.json(await matchCard(c.env.DB, Number(c.req.param("id")))); } catch (e) { return cardFail(c, e); }
});
shareCards.get("/cards/trophy/:username/:event{[0-9]+}", async (c) => {
  try { return c.json(await trophyCard(c.env.DB, c.req.param("username"), Number(c.req.param("event")))); } catch (e) { return cardFail(c, e); }
});
shareCards.get("/cards/season/:username", async (c) => {
  try { return c.json(await seasonCard(c.env.DB, c.req.param("username"), c.req.query("period"))); } catch (e) { return cardFail(c, e); }
});

/** The title and page of a card, worked out here (never taken from the browser). */
async function cardInfo(db: D1Database, kind: string, ref: string) {
  if (kind === "match" && /^\d+$/.test(ref)) return matchCard(db, Number(ref));
  const m = /^([^:]+):(.+)$/.exec(ref);
  if (kind === "trophy" && m && /^\d+$/.test(m[2])) return trophyCard(db, m[1], Number(m[2]));
  if (kind === "season" && m) return seasonCard(db, m[1], m[2]);
  throw new CardError(400, "Unknown card.");
}

// ---- Saving a card (for Discord and share links) ----

const isPng = (b: Uint8Array) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

function toBase64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

shareCards.post("/cards", requireUser, async (c) => {
  const user = c.get("user")!;
  if (isBanned(user.banned_until)) return fail(c, 403, "Banned players can download cards but can't share them on the site.");
  const kind = c.req.query("kind") ?? "";
  const ref = c.req.query("ref") ?? "";
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (!isPng(bytes)) return fail(c, 400, "The card must be a PNG picture.");
  if (bytes.length > MAX_PNG) return fail(c, 400, "That card picture is too large.");
  let info;
  try { info = await cardInfo(c.env.DB, kind, ref); } catch (e) { return cardFail(c, e); }
  const token = randomToken(12);
  const db = c.env.DB;
  await db.batch([
    db.prepare("INSERT INTO share_cards (token, user_id, kind, title, link, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(token, user.id, kind, info.title.slice(0, 200), info.link, toBase64(bytes), Date.now()),
    // Each player keeps their newest cards only.
    db.prepare(`DELETE FROM share_cards WHERE user_id = ?1 AND token NOT IN (SELECT token FROM share_cards WHERE user_id = ?1 ORDER BY created_at DESC LIMIT ${KEEP_PER_PLAYER})`).bind(user.id),
  ]);
  const origin = await siteOrigin(c.env, new URL(c.req.url).origin);
  return c.json({ token, url: `${origin}/c/${token}`, image: `${origin}/api/cards/img/${token}.png` });
});

shareCards.get("/cards/img/:file{[A-Za-z0-9_-]+\\.png}", async (c) => {
  const token = c.req.param("file").replace(/\.png$/, "");
  const row = await c.env.DB.prepare("SELECT data FROM share_cards WHERE token = ?").bind(token).first<{ data: string }>();
  if (!row) return c.body(null, 404);
  return c.body(Uint8Array.from(atob(row.data), (ch) => ch.charCodeAt(0)), 200, {
    "Content-Type": "image/png",
    "Cache-Control": "public, max-age=604800, immutable",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
  });
});

// ---- Posting a saved card to Discord ----

/** Where this player can post a card: a DM to themselves, their alert channel, or a channel in a server they manage. */
shareCards.get("/cards/discord-targets", requireUser, async (c) => {
  const row = await c.env.DB.prepare("SELECT discord_id, discord_alert_channel FROM users WHERE id = ?").bind(c.get("user")!.id)
    .first<{ discord_id: string | null; discord_alert_channel: string | null }>();
  const alert = botChannel(row?.discord_alert_channel ?? null);
  return c.json({ bot: !!c.env.DISCORD_BOT_TOKEN, linked: !!row?.discord_id, alert_channel: alert ? alert.label || "your alert channel" : null });
});

async function postCard(env: Env, channel: string, embed: Record<string, unknown>, fallback: string) {
  const url = `${api(env)}/channels/${channel}/messages`;
  const send = (body: unknown) =>
    fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` }, body: JSON.stringify(body) })
      .then((r) => r.status)
      .catch(() => 0);
  let status = await send({ embeds: [embed], allowed_mentions: { parse: [] } });
  // Without Embed Links the bot can still send the share link, which Discord previews with the card.
  if (status === 403) status = await send({ content: fallback, allowed_mentions: { parse: [] } });
  return status;
}

shareCards.post("/cards/:token{[A-Za-z0-9_-]+}/discord", requireUser, async (c) => {
  const user = c.get("user")!;
  if (isBanned(user.banned_until)) return fail(c, 403, "Banned players can't post cards to Discord.");
  if (!c.env.DISCORD_BOT_TOKEN) return fail(c, 409, "The site's Discord bot isn't set up yet.");
  const db = c.env.DB;
  const card = await db.prepare("SELECT token, title, link FROM share_cards WHERE token = ? AND user_id = ?").bind(c.req.param("token"), user.id)
    .first<{ token: string; title: string; link: string }>();
  if (!card) return fail(c, 404, "Make the card again, then post it.");
  const me = await db.prepare("SELECT id, username, discord_id, discord_channel, discord_alert_channel FROM users WHERE id = ?").bind(user.id)
    .first<{ id: number; username: string; discord_id: string | null; discord_channel: string | null; discord_alert_channel: string | null }>();
  if (!me?.discord_id) return fail(c, 409, "Connect your Discord account in Settings > Discord first.");
  const body = await readJson(c);
  const target = String(body.target ?? "");

  let channel: string;
  let name = "your DMs";
  let guild: string | null = null;
  if (target === "dm") {
    const ch = await dmChannel(c.env, { id: me.id, discord_id: me.discord_id, discord_channel: me.discord_channel });
    if (typeof ch !== "string") return fail(c, 502, "Discord wouldn't open a DM. Make sure you're in the site's Discord server and allow DMs from server members.");
    channel = ch;
  } else if (target === "alert") {
    const ch = botChannel(me.discord_alert_channel);
    if (!ch) return fail(c, 409, "Pick your alert channel in Settings > Discord first.");
    channel = ch.channel;
    guild = ch.guild;
    name = ch.label.split("#").pop() || "your alert channel";
  } else if (target === "channel") {
    const g = String(body.guild_id ?? "");
    const ch = String(body.channel_id ?? "");
    if (!/^\d{15,25}$/.test(g) || !/^\d{15,25}$/.test(ch)) return fail(c, 400, "Pick a server and a channel.");
    const mine = await db.prepare("SELECT 1 FROM discord_user_guilds WHERE user_id = ? AND guild_id = ?").bind(user.id, g).first();
    if (!mine) return fail(c, 403, "You can only post in servers you manage. Reconnect Discord in Settings if you got that permission recently.");
    const found = (await guildChannels(c.env, g))?.find((x) => x.id === ch);
    if (!found) return fail(c, 400, "That channel isn't in that server, or the bot can't see it.");
    channel = ch;
    guild = g;
    name = found.name;
  } else return fail(c, 400, "Pick where to post the card.");

  const origin = await siteOrigin(c.env, new URL(c.req.url).origin);
  const share = `${origin}/c/${card.token}`;
  const embed = {
    color: COLOR,
    title: card.title.slice(0, 250),
    url: `${origin}${card.link}`,
    description: `Shared by **${me.username}**`,
    image: { url: `${origin}/api/cards/img/${card.token}.png` },
    footer: { text: BRAND },
  };
  const status = await postCard(c.env, channel, embed, `${card.title} (shared by ${me.username})\n${share}`);
  if (status >= 200 && status < 300) return c.json({ ok: true, where: target === "dm" ? "your Discord DMs" : `#${name}` });
  if (status === 403 && guild) return fail(c, 400, await cantPostMessage(c.env, guild, channel, name));
  if (status === 403 || status === 400) return fail(c, 502, "Discord wouldn't deliver it. Check you allow DMs from server members.");
  return fail(c, 502, "Discord didn't accept the card. Try again in a minute.");
});

// ---- Share link page: /c/<token> (not under /api) ----

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

export async function sharePage(c: Context<AppEnv>) {
  const token = c.req.param("token") ?? "";
  const row = /^[A-Za-z0-9_-]+$/.test(token)
    ? await c.env.DB.prepare("SELECT s.token, s.title, s.link, s.kind, u.username FROM share_cards s JOIN users u ON u.id = s.user_id WHERE s.token = ?").bind(token)
        .first<{ token: string; title: string; link: string; kind: string; username: string }>()
    : null;
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=3600",
  };
  if (!row) return c.html(`<!doctype html><meta charset="utf-8"><title>Card not found · ${BRAND}</title><p>This card was removed. <a href="/">Go to ${BRAND}</a></p>`, 404, headers);
  const origin = await siteOrigin(c.env, new URL(c.req.url).origin);
  const image = `${origin}/api/cards/img/${row.token}.png`;
  const title = esc(row.title);
  const desc = esc(`Shared by ${row.username} on ${BRAND}.`);
  const page = esc(`${origin}${row.link}`);
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${BRAND}</title>
<meta property="og:site_name" content="${BRAND}"><meta property="og:type" content="website">
<meta property="og:title" content="${title}"><meta property="og:description" content="${desc}">
<meta property="og:image" content="${esc(image)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="675">
<meta property="og:url" content="${esc(`${origin}/c/${row.token}`)}"><meta name="theme-color" content="#f2a900">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${title}"><meta name="twitter:image" content="${esc(image)}">
<link rel="icon" type="image/png" href="/img/favicon-32.png">
<style>body{margin:0;background:#0d0f12;color:#e8e8e8;font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;gap:16px;padding:24px}
img.card{max-width:min(1200px,100%);height:auto;border-radius:12px;box-shadow:0 8px 32px #0008}a{color:#f2a900;font-weight:600}</style></head>
<body><a href="/"><img src="/img/crowned-arena-logo.png" alt="${BRAND}" width="308" height="48"></a>
<img class="card" src="/api/cards/img/${row.token}.png" alt="${title}" width="1200" height="675">
<p>${desc} <a href="${page}">Open on ${BRAND}</a></p></body></html>`,
    200,
    headers,
  );
}
