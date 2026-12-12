import { Hono } from "hono";
import type { Context } from "hono";
import { REQUIRE_ACTIVISION_ID, bannedMessage, isBanned, verificationProblem } from "./auth";
import { alertSummary, parentType, parseWebhook, pickChannel, saveRoute, sendWebhook, webhookSummary } from "./discord";
import type { RankedAlertType } from "./discord";
import { CONFIRM_MS, COOLDOWNS_MS, NOSHOW_AFTER_MS, NOSHOW_VOTES, STALE_MS, checkMaps } from "./eights";
import { can, notifyStaff } from "./perms";
import { PER_PAGE } from "./profiles";
import { MODES, MODE_NAMES, SIDES, parseRules, type Mode } from "./veto";
import type { AppEnv, Env, User } from "./types";
import { fail, readJson } from "./util";

// Ranked: a 4v4 queue you join alone or as a party of 2, 3 or 4, without making a team.
//
// Built from the same parts as 8s (src/eights.ts: ready check, random host, score report and confirm,
// no-show votes, penalties, Elo), but it's its own mode with its own rating, record, leaderboard and
// penalties, so 8s carries on unchanged.
//
// 1. Every player in the queue is in a party (a solo player is a party of 1). The party leader invites
//    players by username, and joins or leaves the queue for the whole party. Every member must be able
//    to queue: logged in, Activision ID, not banned, no Ranked cooldown, not in another Ranked match.
// 2. The queue pops when 8 players in waiting parties can be split into two teams of 4 without
//    splitting a party, all within one rank of each other (findMatch). The longest-waiting party goes
//    first. Parties too: everyone in a party must be within one rank of each other (Richard, 2026-12-12).
// 3. Everyone has READY_MS to ready up. Who misses it (or declines) gets a dodge penalty and is taken
//    out of their party; everyone else's party goes back to the front of the queue.
// 4. Once all 8 are ready: parties are kept together and the teams are balanced by Ranked rating
//    (splitTeams), a random player hosts, and 3 random map + mode options are drawn from the CDL map
//    pools (Hardpoint, Search and Destroy, Hijack; stored in the CDL rules, Admin page).
// 5. All 8 players vote. The vote ends when everyone has voted or after VOTE_MS. Most votes wins; a
//    tie is a coin flip between the tied options (no votes at all = a coin flip between all 3).
// 6. One map is played. Any player reports the score, anyone on the other team confirms (or it counts
//    by itself after CONFIRM_MS). Different scores are a dispute for staff who run 8s and Ranked.
// 7. Ranked ratings (Elo by team average) move when the result is final.
//
// The site has no live updates, so pages poll /api/ranked/state and the match page, and each poll
// (plus the one-minute cron) moves things along via sweepRanked().

export const ranked = new Hono<AppEnv>();

export const MATCH_SIZE = 8;
export const TEAM_SIZE = 4;
export const MAX_PARTY = 4;
export const QUEUE_MS = 60 * 60_000;
export const READY_MS = 3 * 60_000;
/** How long the map vote lasts (it ends sooner once all 8 have voted). */
export const VOTE_MS = 2 * 60_000;
export const MAP_OPTIONS = 3;
/** Party invites run out after this long. */
export const INVITE_MS = 30 * 60_000;
const PENALTY_WINDOW_MS = 7 * 24 * 60 * 60_000;
const MAX_CHAT = 500;
/** The matchmaker looks at this many parties at the front of the queue. */
const LOOK_AHEAD = 40;

// ---- SR (Skill Rating) and ranks ----
//
// Everyone starts at 0 SR (Bronze I). A win gives SR and a loss takes it away; SR never drops below 0.
// Beating a team with more SR gives more, losing to a team with less SR costs more (srChange). Ranks
// go by SR, with three divisions each (I, II, III) up to Crimson. Iridescent is 10,000 SR and up, and
// the 250 Iridescent players with the most SR are Top 250 (shown with their place, e.g. "Top 250 #12").

export const START_SR = 0;
/** SR lost for leaving a match or being voted a no-show. */
export const ABANDON_SR = 100;
export const TOP_COUNT = 250;
export const RANKS = [
  { key: "bronze", name: "Bronze", min: 0 },
  { key: "silver", name: "Silver", min: 900 },
  { key: "gold", name: "Gold", min: 2100 },
  { key: "platinum", name: "Platinum", min: 3600 },
  { key: "diamond", name: "Diamond", min: 5400 },
  { key: "crimson", name: "Crimson", min: 7500 },
  { key: "iridescent", name: "Iridescent", min: 10000 },
] as const;
export const TOP_RANK = { key: "top250", name: "Top 250" } as const;
const DIVISIONS = ["I", "II", "III"];
/** SR gained for a win and lost for a loss against an even team; the gap between teams moves it up to SR_SWING either way. */
export const WIN_SR = 60;
export const LOSS_SR = 45;
export const SR_SWING = 25;
/** How much an SR gap counts: at this many SR apart, the higher team is expected to win 10 times out of 11. */
const SR_SCALE = 2000;

/** A player's rank from their SR and (for Top 250) their place on the SR leaderboard. */
export function rankOf(sr: number, place: number | null = null) {
  let i = RANKS.length - 1;
  while (i > 0 && sr < RANKS[i].min) i--;
  const r = RANKS[i];
  if (r.key === "iridescent") {
    if (place !== null && place <= TOP_COUNT) return { key: TOP_RANK.key, name: `${TOP_RANK.name} #${place}`, tier: TOP_RANK.name, division: null, next: null };
    return { key: r.key, name: r.name, tier: r.name, division: null, next: null };
  }
  const top = RANKS[i + 1].min;
  const step = (top - r.min) / DIVISIONS.length;
  const d = Math.min(DIVISIONS.length - 1, Math.floor((sr - r.min) / step));
  const nextMin = d < DIVISIONS.length - 1 ? Math.round(r.min + step * (d + 1)) : top;
  return { key: r.key, name: `${r.name} ${DIVISIONS[d]}`, tier: r.name, division: DIVISIONS[d], next: nextMin };
}

/** How far apart ranks can be: players are only matched with, and can only party with, players within this many ranks. */
export const RANK_RANGE = 1;
/** A rank as a number for the rank limit: Bronze 0, Silver 1 ... Iridescent 6, Top 250 7. Divisions don't count. */
export function rankLevel(sr: number, place: number | null = null) {
  const r = rankOf(sr, place);
  return r.key === TOP_RANK.key ? RANKS.length : RANKS.findIndex((x) => x.key === r.key);
}
const levelName = (level: number) => (level >= RANKS.length ? TOP_RANK.name : RANKS[level].name);

/** SR change for one player: + for a win, - for a loss, scaled by the two teams' average SR. */
export function srChange(myAvg: number, theirAvg: number, won: boolean) {
  const expected = 1 / (1 + 10 ** ((theirAvg - myAvg) / SR_SCALE));
  // An even match: +60 / -45. Beating a stronger team gives up to +85, losing to a weaker one costs up to -70.
  return won ? Math.round(WIN_SR + SR_SWING * (1 - 2 * expected)) : -Math.round(LOSS_SR + SR_SWING * (2 * expected - 1));
}

type Side = "A" | "B";
interface Settings { open: boolean }
interface MapOption { mode: Mode; map: string }
interface MatchRow {
  id: number;
  status: "ready_check" | "playing" | "completed" | "cancelled";
  best_of: number;
  created_at: number;
  ready_deadline: number;
  started_at: number | null;
  finished_at: number | null;
  host_id: number | null;
  map_options: string | null;
  vote_deadline: number | null;
  vote_closed_at: number | null;
  map_choice: number | null;
  vote_tied: number;
  score_a: number | null;
  score_b: number | null;
  winner: Side | null;
  map_scores: string | null;
  report_side: Side | null;
  report_by: number | null;
  report_at: number | null;
  report_maps: string | null;
  counter_maps: string | null;
  disputed: number;
  cancel_reason: string | null;
  settled_by: number | null;
}
interface PlayerRow {
  user_id: number;
  party_id: number | null;
  party_size: number;
  queue_joined_at: number;
  ready_at: number | null;
  side: Side | null;
  sr_before: number | null;
  sr_change: number | null;
  vote: number | null;
}

const link = (id: number) => `/ranked-match?id=${id}`;
const canRun = (user: User | null) => can(user, "eights");

export async function getSettings(db: D1Database): Promise<Settings> {
  const row = await db.prepare("SELECT value FROM app_state WHERE key = 'ranked_settings'").first<{ value: string }>();
  let s: Partial<Settings> = {};
  try { s = JSON.parse(row?.value ?? "{}"); } catch { /* defaults */ }
  return { open: s.open !== false };
}

function notifyMany(db: D1Database, userIds: number[], message: string, href: string, now: number) {
  return userIds.map((id) => db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)").bind(id, message, href, now));
}

/** Post in the Ranked Discord channel (picked on the Ranked page's Manage tab). mention = @ the match's linked players. */
function channelPost(db: D1Database, type: RankedAlertType, matchId: number, message: string, mention: boolean) {
  return db
    .prepare(
      `INSERT INTO discord_outbox (kind, target_id, event_id, message, link, mention, alert_type, created_at)
       SELECT 'ranked', 0, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM app_state WHERE key = 'ranked_webhook')
          AND COALESCE((SELECT json_extract(value, '$.' || ?) FROM app_state WHERE key = 'ranked_routes'), '') != 'off'
          AND COALESCE((SELECT json_extract(value, '$.' || ?) FROM app_state WHERE key = 'ranked_routes'), '') != 'off'`,
    )
    .bind(matchId, message, link(matchId), mention ? 1 : 0, type, Date.now(), parentType(type), type);
}

async function matchPlayers(db: D1Database, matchId: number) {
  return (await db.prepare("SELECT user_id, party_id, party_size, queue_joined_at, ready_at, side, sr_before, sr_change, vote FROM ranked_match_players WHERE match_id = ?")
    .bind(matchId).all<PlayerRow>()).results;
}

async function names(db: D1Database, ids: number[]) {
  if (!ids.length) return new Map<number, string>();
  const r = await db.prepare("SELECT id, username FROM users WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<{ id: number; username: string }>();
  return new Map(r.results.map((x) => [x.id, x.username]));
}

async function activeMatchOf(db: D1Database, userId: number) {
  return db
    .prepare(
      `SELECT m.id, m.status FROM ranked_matches m JOIN ranked_match_players p ON p.match_id = m.id
        WHERE p.user_id = ? AND m.status IN ('ready_check', 'playing') ORDER BY m.id DESC LIMIT 1`,
    )
    .bind(userId)
    .first<{ id: number; status: string }>();
}

// ---- Parties ----

interface Party { id: number; leader_id: number; members: { id: number; username: string; avatar_at: number | null; rating: number }[] }

async function partyOf(db: D1Database, userId: number): Promise<Party | null> {
  const row = await db.prepare("SELECT p.id, p.leader_id FROM ranked_party_members m JOIN ranked_parties p ON p.id = m.party_id WHERE m.user_id = ?")
    .bind(userId).first<{ id: number; leader_id: number }>();
  if (!row) return null;
  const members = (await db
    .prepare(
      `SELECT u.id, u.username, u.avatar_at, COALESCE(r.sr, ?) AS rating FROM ranked_party_members m JOIN users u ON u.id = m.user_id
         LEFT JOIN ranked_players r ON r.user_id = m.user_id WHERE m.party_id = ? ORDER BY m.joined_at, u.id`,
    )
    .bind(START_SR, row.id).all<{ id: number; username: string; avatar_at: number | null; rating: number }>()).results;
  return { ...row, members };
}

/** The player's party, making a party of 1 if they have none. */
async function ensureParty(db: D1Database, userId: number, now: number): Promise<Party> {
  const have = await partyOf(db, userId);
  if (have) return have;
  const p = await db.prepare("INSERT INTO ranked_parties (leader_id, created_at) VALUES (?, ?) RETURNING id").bind(userId, now).first<{ id: number }>();
  await db.prepare("INSERT OR IGNORE INTO ranked_party_members (user_id, party_id, joined_at) VALUES (?, ?, ?)").bind(userId, p!.id, now).run();
  return (await partyOf(db, userId))!;
}

/**
 * Takes a player out of their party. The next member who joined becomes leader; an empty party is
 * deleted. Any change to a party takes it out of the queue. Returns the statements to run.
 */
async function removeFromParty(db: D1Database, userId: number): Promise<D1PreparedStatement[]> {
  const row = await db.prepare("SELECT party_id FROM ranked_party_members WHERE user_id = ?").bind(userId).first<{ party_id: number }>();
  if (!row) return [];
  const pid = row.party_id;
  return [
    db.prepare("DELETE FROM ranked_queue WHERE party_id = ?").bind(pid),
    db.prepare("DELETE FROM ranked_party_members WHERE user_id = ?").bind(userId),
    db.prepare(
      `UPDATE ranked_parties SET leader_id = (SELECT user_id FROM ranked_party_members WHERE party_id = ?1 ORDER BY joined_at, user_id LIMIT 1)
        WHERE id = ?1 AND leader_id = ?2 AND EXISTS (SELECT 1 FROM ranked_party_members WHERE party_id = ?1)`,
    ).bind(pid, userId),
    db.prepare("DELETE FROM ranked_parties WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM ranked_party_members WHERE party_id = ?1)").bind(pid),
  ];
}

/** Why this player can't queue right now, or null. you = the message is for the player themself. */
async function playerProblem(c: Context<AppEnv>, userId: number, you: boolean): Promise<string | null> {
  const db = c.env.DB;
  const u = await db.prepare("SELECT id, username, banned_until, ban_reason, activision_id, email_verified_at FROM users WHERE id = ?").bind(userId)
    .first<{ id: number; username: string; banned_until: number | null; ban_reason: string | null; activision_id: string | null; email_verified_at: number | null }>();
  if (!u) return "That player no longer exists.";
  const who = you ? "You" : u.username;
  if (isBanned(u.banned_until)) return you ? bannedMessage(u).replace("leagues and tournaments", "Ranked, leagues and tournaments") : `${u.username} is banned, so your party can't queue.`;
  if (REQUIRE_ACTIVISION_ID && !u.activision_id) return you ? "Add your Activision ID in Settings (Game IDs) before you queue for Ranked." : `${u.username} needs to add their Activision ID in Settings before your party can queue.`;
  const unverified = verificationProblem(c.env, { ...c.get("user")!, email_verified: !!u.email_verified_at });
  if (unverified) return you ? unverified : `${u.username} needs to confirm their email address first.`;
  const p = await db.prepare("SELECT cooldown_until, cooldown_reason FROM ranked_players WHERE user_id = ?").bind(userId)
    .first<{ cooldown_until: number | null; cooldown_reason: string | null }>();
  if (p?.cooldown_until && p.cooldown_until > Date.now())
    return you ? `You're on a Ranked queue cooldown: ${(p.cooldown_reason || "Ranked penalty").replace(/^./, (x) => x.toLowerCase())}.` : `${u.username} is on a Ranked queue cooldown.`;
  if (await activeMatchOf(db, userId)) return `${who} ${you ? "are" : "is"} already in a Ranked match.`;
  return null;
}

/** Each player's rank level (see rankLevel). Places are only looked up for Iridescent SR, where Top 250 matters. */
async function levelsOf(db: D1Database, ids: number[]) {
  const out = new Map<number, number>();
  if (!ids.length) return out;
  const rows = (await db.prepare("SELECT u.id, COALESCE(r.sr, 0) AS sr FROM users u LEFT JOIN ranked_players r ON r.user_id = u.id WHERE u.id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids)).all<{ id: number; sr: number }>()).results;
  for (const r of rows) out.set(r.id, rankLevel(r.sr, r.sr >= RANKS[RANKS.length - 1].min ? await placeOf(db, r.id) : null));
  return out;
}

/** Why these players can't be in one party (their ranks are more than RANK_RANGE apart), or null. */
async function rankGapProblem(db: D1Database, ids: number[], you: number | null) {
  const levels = await levelsOf(db, ids);
  const vals = [...levels.values()];
  if (vals.length < 2 || Math.max(...vals) - Math.min(...vals) <= RANK_RANGE) return null;
  const hi = [...levels].find(([, l]) => l === Math.max(...vals))!;
  const lo = [...levels].find(([, l]) => l === Math.min(...vals))!;
  const n = await names(db, [hi[0], lo[0]]);
  const who = (id: number) => (id === you ? "you" : n.get(id) ?? "a player");
  return `Party members must be within one rank of each other: ${who(hi[0])} (${levelName(hi[1])}) and ${who(lo[0])} (${levelName(lo[1])}) are too far apart.`;
}

/** Why this party can't queue right now (the first problem found, checking the viewer first), or null. */
async function partyProblem(c: Context<AppEnv>, party: Party | null, viewerId: number, settings: Settings): Promise<string | null> {
  if (!settings.open) return "The Ranked queue is closed right now.";
  const ids = party ? party.members.map((m) => m.id) : [viewerId];
  for (const id of [viewerId, ...ids.filter((x) => x !== viewerId)]) {
    const p = await playerProblem(c, id, id === viewerId);
    if (p) return p;
  }
  // Ranks can drift apart after matches, so check again before queueing.
  return rankGapProblem(c.env.DB, ids, viewerId);
}

// ---- Matchmaking ----

export interface QueuedParty { id: number; joined_at: number; members: { id: number; rating: number; level?: number }[] }

/**
 * Splits groups (parties) into two teams of TEAM_SIZE players without splitting a group, with the
 * closest total rating. Ties are broken at random, and which team is A is random too. Null if the
 * groups can't make two even teams.
 */
export function splitTeams(groups: { id: number; rating: number }[][], rand = Math.random): { A: number[]; B: number[] } | null {
  const n = groups.length;
  const sizes = groups.map((g) => g.length);
  const sums = groups.map((g) => g.reduce((s, p) => s + p.rating, 0));
  const total = sums.reduce((a, b) => a + b, 0);
  const players = sizes.reduce((a, b) => a + b, 0);
  if (players !== TEAM_SIZE * 2) return null;
  let best: number[] = [];
  let bestDiff = Infinity;
  for (let mask = 0; mask < 1 << n; mask++) {
    if (!(mask & 1)) continue; // group 0 is always on the first team, so each split is counted once
    let size = 0;
    let sum = 0;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) { size += sizes[i]; sum += sums[i]; }
    if (size !== TEAM_SIZE) continue;
    const diff = Math.abs(total - 2 * sum);
    if (diff < bestDiff) { bestDiff = diff; best = [mask]; }
    else if (diff === bestDiff) best.push(mask);
  }
  if (!best.length) return null;
  const mask = best[Math.floor(rand() * best.length)];
  const one = groups.filter((_, i) => mask & (1 << i)).flat().map((p) => p.id);
  const two = groups.filter((_, i) => !(mask & (1 << i))).flat().map((p) => p.id);
  return rand() < 0.5 ? { A: one, B: two } : { A: two, B: one };
}

/** Can these party sizes make two teams of 4? (subset sum to 4) */
function splittable(sizes: number[]) {
  let can = 1; // bit k set = some subset sums to k
  for (const s of sizes) can |= can << s;
  return sizes.reduce((a, b) => a + b, 0) === TEAM_SIZE * 2 && !!(can & (1 << TEAM_SIZE));
}

/**
 * Picks the parties for the next match: the longest-waiting party that can be matched, plus the
 * earliest-queued parties that together make 8 players who fit into two teams of 4 (e.g. a 3 needs a
 * 1 on its team), with every player within `range` ranks of every other (Gold can play Silver, Gold
 * and Platinum, but a match can't have both Silver and Platinum). Returns their ids in queue order, or null.
 */
export function findMatch(queue: QueuedParty[], range = RANK_RANGE): number[] | null {
  const q = queue.slice(0, LOOK_AHEAD);
  // Each party's lowest and highest rank level: all 8 players must be within `range` ranks of each other.
  const lo = q.map((p) => Math.min(...p.members.map((m) => m.level ?? 0)));
  const hi = q.map((p) => Math.max(...p.members.map((m) => m.level ?? 0)));
  let budget = 50_000;
  const pick: number[] = [];
  const dfs = (from: number, total: number, min: number, max: number): boolean => {
    if (total === TEAM_SIZE * 2) return splittable(pick.map((i) => q[i].members.length));
    for (let i = from; i < q.length; i++) {
      if (--budget < 0) return false;
      const s = q[i].members.length;
      if (!s || total + s > TEAM_SIZE * 2) continue;
      const nMin = Math.min(min, lo[i]);
      const nMax = Math.max(max, hi[i]);
      if (nMax - nMin > range) continue;
      pick.push(i);
      if (dfs(i + 1, total + s, nMin, nMax)) return true;
      pick.pop();
    }
    return false;
  };
  for (let anchor = 0; anchor < q.length && budget > 0; anchor++) {
    const s = q[anchor].members.length;
    if (!s || s > MAX_PARTY || hi[anchor] - lo[anchor] > range) continue;
    pick.length = 0;
    pick.push(anchor);
    if (dfs(anchor + 1, s, lo[anchor], hi[anchor])) return pick.map((i) => q[i].id);
  }
  return null;
}

/**
 * Draws the map vote options: each one is a random mode (Hardpoint, Search and Destroy or Hijack),
 * then a random map from that mode's CDL pool, never the same map + mode twice. Modes with an empty
 * pool are skipped.
 */
export function pickMapOptions(pools: Partial<Record<Mode, string[]>>, rand = Math.random, count = MAP_OPTIONS): MapOption[] {
  const all: MapOption[] = [];
  for (const mode of MODES) for (const map of pools[mode] ?? []) all.push({ mode, map });
  const out: MapOption[] = [];
  while (out.length < count) {
    const left = all.filter((o) => !out.some((x) => x.mode === o.mode && x.map === o.map));
    if (!left.length) break;
    const modes = MODES.filter((m) => left.some((o) => o.mode === m));
    const mode = modes[Math.floor(rand() * modes.length)];
    const maps = left.filter((o) => o.mode === mode);
    out.push(maps[Math.floor(rand() * maps.length)]);
  }
  return out;
}

/** The vote winner: most votes; a tie (or no votes) is a coin flip between the tied options. */
export function tallyVotes(votes: (number | null)[], options: number, rand = Math.random) {
  const counts = Array(options).fill(0);
  for (const v of votes) if (v !== null && v >= 0 && v < options) counts[v]++;
  const top = Math.max(...counts);
  const tied = counts.map((n, i) => (n === top ? i : -1)).filter((i) => i >= 0);
  return { choice: tied[Math.floor(rand() * tied.length)], tied: tied.length > 1, counts };
}

// ---- Penalties ----

async function penalize(db: D1Database, userId: number, kind: "dodge" | "left" | "noshow", matchId: number, now: number, declined = false) {
  const recent = await db
    .prepare("SELECT COUNT(*) AS n FROM ranked_penalties WHERE user_id = ? AND created_at > ? AND cleared_at IS NULL")
    .bind(userId, now - PENALTY_WINDOW_MS)
    .first<{ n: number }>();
  const nth = (recent?.n ?? 0) + 1;
  const length = COOLDOWNS_MS[Math.min(nth, COOLDOWNS_MS.length) - 1];
  const until = now + length;
  const have = await db.prepare("SELECT sr FROM ranked_players WHERE user_id = ?").bind(userId).first<{ sr: number }>();
  const loss = kind === "dodge" ? 0 : Math.min(ABANDON_SR, have?.sr ?? 0);
  const what = kind === "dodge" ? (declined ? "declined a Ranked ready check" : "missed a Ranked ready check") : kind === "left" ? "left a Ranked match" : "voted a no-show in a Ranked match";
  const mins = length >= 3_600_000 ? `${length / 3_600_000} hour${length === 3_600_000 ? "" : "s"}` : `${length / 60_000} minutes`;
  return [
    db.prepare("INSERT OR IGNORE INTO ranked_players (user_id) VALUES (?)").bind(userId),
    db.prepare("INSERT INTO ranked_penalties (user_id, kind, match_id, cooldown_until, sr_loss, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(userId, kind, matchId, until, loss, now),
    db.prepare(
      `UPDATE ranked_players SET cooldown_until = MAX(COALESCE(cooldown_until, 0), ?), cooldown_reason = ?, sr = MAX(0, sr - ?),
              dodges = dodges + ?, abandons = abandons + ? WHERE user_id = ?`,
    ).bind(until, `${what[0].toUpperCase()}${what.slice(1)}`, loss, kind === "dodge" ? 1 : 0, kind === "dodge" ? 0 : 1, userId),
    ...notifyMany(db, [userId],
      `Ranked penalty: you ${what} (penalty ${nth} in 7 days). You can't queue for ${mins}${loss ? ` and lost ${loss} SR` : ""}.`, link(matchId), now),
  ];
}

// ---- The queue popping ----

async function queuedParties(db: D1Database, now: number) {
  const rows = (await db
    .prepare(
      `SELECT q.party_id, q.joined_at, q.expires_at, m.user_id, COALESCE(r.sr, ?) AS rating
         FROM ranked_queue q JOIN ranked_party_members m ON m.party_id = q.party_id LEFT JOIN ranked_players r ON r.user_id = m.user_id
        WHERE q.expires_at > ? ORDER BY q.joined_at, q.party_id, m.joined_at`,
    )
    .bind(START_SR, now).all<{ party_id: number; joined_at: number; expires_at: number; user_id: number; rating: number }>()).results;
  const out: (QueuedParty & { expires_at: number })[] = [];
  for (const r of rows) {
    let p = out.find((x) => x.id === r.party_id);
    if (!p) out.push((p = { id: r.party_id, joined_at: r.joined_at, expires_at: r.expires_at, members: [] }));
    p.members.push({ id: r.user_id, rating: r.rating, level: rankLevel(r.rating) });
  }
  // Top 250 needs the player's leaderboard place; only Iridescent SR can be Top 250.
  for (const p of out) for (const m of p.members) if (m.rating >= RANKS[RANKS.length - 1].min) m.level = rankLevel(m.rating, await placeOf(db, m.id));
  return out;
}

/** Makes a match from the queue if parties fit together. Safe to call at any time. */
export async function tryPop(db: D1Database, now = Date.now()) {
  if (!(await getSettings(db)).open) return null;
  const queue = await queuedParties(db, now);
  if (queue.reduce((s, p) => s + p.members.length, 0) < MATCH_SIZE) return null;
  const ids = findMatch(queue);
  if (!ids) return null;
  // Claim them: only one request gets all the rows. If another request took some, put ours back.
  const taken = await db.prepare("DELETE FROM ranked_queue WHERE party_id IN (SELECT value FROM json_each(?)) RETURNING party_id, joined_at, expires_at")
    .bind(JSON.stringify(ids)).all<{ party_id: number; joined_at: number; expires_at: number }>();
  if (taken.results.length < ids.length) {
    if (taken.results.length)
      await db.batch(taken.results.map((r) => db.prepare("INSERT OR IGNORE INTO ranked_queue (party_id, joined_at, expires_at) VALUES (?, ?, ?)").bind(r.party_id, r.joined_at, r.expires_at)));
    return null;
  }
  const parties = ids.map((id) => queue.find((p) => p.id === id)!);
  const match = await db.prepare("INSERT INTO ranked_matches (best_of, created_at, ready_deadline) VALUES (1, ?, ?) RETURNING id").bind(now, now + READY_MS).first<{ id: number }>();
  const id = match!.id;
  const userIds = parties.flatMap((p) => p.members.map((m) => m.id));
  await db.batch([
    ...parties.flatMap((p) => p.members.map((m) => db.prepare("INSERT INTO ranked_match_players (match_id, user_id, party_id, party_size, queue_joined_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, m.id, p.id, p.members.length, p.joined_at))),
    ...notifyMany(db, userIds, `Your Ranked queue popped! Ready up within ${READY_MS / 60_000} minutes or you'll get a dodge penalty.`, link(id), now),
    channelPost(db, "pops", id, `**Ranked queue popped** (match #${id}). Ready up on the site within ${READY_MS / 60_000} minutes!`, true),
  ]);
  return id;
}

/** A ready check that failed: penalize who didn't ready (or who declined), send everyone else's party back to the front of the queue. */
async function failReadyCheck(db: D1Database, matchId: number, now: number, declinedBy: number | null) {
  const claim = await db.prepare("UPDATE ranked_matches SET status = 'cancelled', finished_at = ?, cancel_reason = ? WHERE id = ? AND status = 'ready_check'")
    .bind(now, declinedBy ? "A player declined the ready check." : "Not everyone readied up in time.", matchId).run();
  if (!claim.meta.changes) return;
  const players = await matchPlayers(db, matchId);
  const out = declinedBy ? players.filter((p) => p.user_id === declinedBy) : players.filter((p) => !p.ready_at);
  const back = players.filter((p) => !out.some((o) => o.user_id === p.user_id));
  const who = await names(db, out.map((p) => p.user_id));
  const list = [...who.values()].join(", ");
  const stmts: D1PreparedStatement[] = [];
  // Dodgers leave their party, so their party mates can queue again without them.
  for (const p of out) {
    stmts.push(...(await penalize(db, p.user_id, "dodge", matchId, now, !!declinedBy)));
    stmts.push(...(await removeFromParty(db, p.user_id)));
  }
  await db.batch(stmts);
  const partyIds = [...new Set(back.map((p) => p.party_id).filter((x): x is number => x !== null))];
  const requeue: D1PreparedStatement[] = [];
  for (const pid of partyIds) {
    const joined = back.find((p) => p.party_id === pid)!.queue_joined_at;
    requeue.push(db.prepare("INSERT OR IGNORE INTO ranked_queue (party_id, joined_at, expires_at) SELECT id, ?, ? FROM ranked_parties WHERE id = ?").bind(joined, now + QUEUE_MS, pid));
  }
  requeue.push(...notifyMany(db, back.map((p) => p.user_id),
    `Ranked match cancelled: ${list} ${declinedBy ? "declined" : "didn't ready up"}. You're back at the front of the queue.`, "/ranked", now));
  await db.batch(requeue);
}

/** All 8 are ready: make the teams (parties together), pick the host and draw the map vote options. */
async function startMatch(db: D1Database, matchId: number, now: number) {
  const claim = await db
    .prepare(
      `UPDATE ranked_matches SET status = 'playing', started_at = ?1, vote_deadline = ?4 WHERE id = ?2 AND status = 'ready_check'
          AND (SELECT COUNT(*) FROM ranked_match_players WHERE match_id = ?2 AND ready_at IS NOT NULL) = ?3`,
    )
    .bind(now, matchId, MATCH_SIZE, now + VOTE_MS).run();
  if (!claim.meta.changes) return;
  const rows = (await db
    .prepare(
      `SELECT p.user_id AS id, p.party_id, COALESCE(r.sr, ?) AS rating, u.username FROM ranked_match_players p
         JOIN users u ON u.id = p.user_id LEFT JOIN ranked_players r ON r.user_id = p.user_id WHERE p.match_id = ?`,
    )
    .bind(START_SR, matchId).all<{ id: number; party_id: number | null; rating: number; username: string }>()).results;
  const groups = new Map<string, { id: number; rating: number }[]>();
  for (const r of rows) {
    const key = r.party_id === null ? `u${r.id}` : `p${r.party_id}`;
    groups.set(key, [...(groups.get(key) ?? []), { id: r.id, rating: r.rating }]);
  }
  // Parties always fit (findMatch checked); if something odd happened, fall back to splitting solo.
  const teams = splitTeams([...groups.values()]) ?? splitTeams(rows.map((r) => [{ id: r.id, rating: r.rating }]))!;
  const host = rows[Math.floor(Math.random() * rows.length)].id;
  const rules = await db.prepare("SELECT content FROM site_rules WHERE id = 1").first<{ content: string }>();
  const options = pickMapOptions(parseRules(rules?.content ?? "").pools);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const avg = (ids: number[]) => Math.round(ids.reduce((s, id) => s + byId.get(id)!.rating, 0) / ids.length);
  const roster = (ids: number[]) => ids.map((id) => byId.get(id)!.username).join(", ");
  const sideOf = (id: number): Side => (teams.A.includes(id) ? "A" : "B");
  const optText = options.map((o, i) => `${i + 1}. ${MODE_NAMES[o.mode]} on ${o.map}`).join("\n");
  await db.batch([
    db.prepare("UPDATE ranked_matches SET host_id = ?, map_options = ?, vote_closed_at = ? WHERE id = ?")
      .bind(host, options.length ? JSON.stringify(options) : null, options.length ? null : now, matchId),
    ...rows.map((r) => db.prepare("UPDATE ranked_match_players SET side = ?, sr_before = ? WHERE match_id = ? AND user_id = ?").bind(sideOf(r.id), r.rating, matchId, r.id)),
    ...rows.map((r) => db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
      .bind(r.id, `Ranked teams are set: you're on Team ${sideOf(r.id)}. ${r.id === host ? "You're hosting the private match." : `${byId.get(host)!.username} is hosting.`} ${options.length ? `Vote for the map within ${VOTE_MS / 60_000} minutes.` : "Agree on the map in the match chat."}`, link(matchId), now)),
    channelPost(db, "matches_teams", matchId,
      `**Ranked match #${matchId}** is on.\n**Team A** (avg ${avg(teams.A)}): ${roster(teams.A)}\n**Team B** (avg ${avg(teams.B)}): ${roster(teams.B)}\nHost: ${byId.get(host)!.username}${options.length ? `\nMap vote:\n${optText}` : ""}`, false),
  ]);
}

/** Ends the map vote (everyone voted, or time ran out) and announces the map. */
async function closeVote(db: D1Database, matchId: number, now: number) {
  const m = await db.prepare("SELECT map_options FROM ranked_matches WHERE id = ? AND status = 'playing' AND vote_closed_at IS NULL").bind(matchId).first<{ map_options: string | null }>();
  if (!m?.map_options) return;
  const options = JSON.parse(m.map_options) as MapOption[];
  const players = await matchPlayers(db, matchId);
  const t = tallyVotes(players.map((p) => p.vote), options.length);
  const claim = await db.prepare("UPDATE ranked_matches SET vote_closed_at = ?, map_choice = ?, vote_tied = ? WHERE id = ? AND vote_closed_at IS NULL")
    .bind(now, t.choice, t.tied ? 1 : 0, matchId).run();
  if (!claim.meta.changes) return;
  const o = options[t.choice];
  const how = t.counts[t.choice] === 0 ? " (nobody voted, so it was drawn at random)" : t.tied ? ` (${t.counts[t.choice]} votes, tie settled by a coin flip)` : ` (${t.counts[t.choice]} of ${MATCH_SIZE} votes)`;
  await db.batch([
    ...notifyMany(db, players.map((p) => p.user_id), `Ranked match #${matchId} map: ${MODE_NAMES[o.mode]} on ${o.map}${how}. Get in the host's lobby.`, link(matchId), now),
    channelPost(db, "matches_map", matchId, `**Ranked match #${matchId}** map: ${MODE_NAMES[o.mode]} on ${o.map}${how}.`, false),
  ]);
}

/** Makes a result final and moves everyone's Ranked rating. settledBy = staff who settled it, or null. */
async function finalize(db: D1Database, matchId: number, maps: [number, number][], now: number, settledBy: number | null) {
  const a = maps.filter(([x, y]) => x > y).length;
  const b = maps.length - a;
  const winner: Side = a > b ? "A" : "B";
  const claim = await db
    .prepare(
      `UPDATE ranked_matches SET status = 'completed', finished_at = ?, score_a = ?, score_b = ?, winner = ?, map_scores = ?, disputed = 0, settled_by = ?,
              vote_closed_at = COALESCE(vote_closed_at, ?) WHERE id = ? AND status = 'playing'`,
    )
    .bind(now, a, b, winner, JSON.stringify(maps), settledBy, now, matchId).run();
  if (!claim.meta.changes) return;
  const players = (await db
    .prepare(
      `SELECT p.user_id, p.side, COALESCE(p.sr_before, ?) AS sr_before, COALESCE(r.sr, 0) AS sr
         FROM ranked_match_players p LEFT JOIN ranked_players r ON r.user_id = p.user_id WHERE p.match_id = ?`,
    )
    .bind(START_SR, matchId).all<{ user_id: number; side: Side; sr_before: number; sr: number }>()).results;
  const avg = (s: Side) => {
    const t = players.filter((p) => p.side === s);
    return t.reduce((sum, p) => sum + p.sr_before, 0) / Math.max(1, t.length);
  };
  const [sa, sb] = maps[maps.length - 1];
  const stmts: D1PreparedStatement[] = [];
  for (const p of players) {
    const won = p.side === winner;
    const mapsWon = maps.filter(([x, y]) => (p.side === "A" ? x > y : y > x)).length;
    // SR never goes below 0, so a loss takes at most what the player has.
    const d = Math.max(-p.sr, srChange(avg(p.side), avg(p.side === "A" ? "B" : "A"), won));
    const mine = p.side === "A" ? sa : sb;
    const theirs = p.side === "A" ? sb : sa;
    stmts.push(
      db.prepare("INSERT OR IGNORE INTO ranked_players (user_id) VALUES (?)").bind(p.user_id),
      db.prepare(
        `UPDATE ranked_players SET sr = sr + ?, wins = wins + ?, losses = losses + ?, maps_won = maps_won + ?, maps_lost = maps_lost + ?, last_played_at = ?
          WHERE user_id = ?`,
      ).bind(d, won ? 1 : 0, won ? 0 : 1, mapsWon, maps.length - mapsWon, now, p.user_id),
      db.prepare("UPDATE ranked_match_players SET sr_change = ? WHERE match_id = ? AND user_id = ?").bind(d, matchId, p.user_id),
      db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
        .bind(p.user_id, `Ranked match #${matchId} final: ${won ? "you won" : "you lost"} ${mine}-${theirs}. ${d > 0 ? "+" : ""}${d} SR.`, link(matchId), now),
    );
  }
  stmts.push(channelPost(db, "results_finals", matchId, `**Ranked match #${matchId}** final: Team ${winner} wins ${Math.max(sa, sb)}-${Math.min(sa, sb)}.`, false));
  await db.batch(stmts);
}

async function cancelMatch(db: D1Database, matchId: number, reason: string, now: number, by: number | null, notifyIds: number[]) {
  const claim = await db
    .prepare("UPDATE ranked_matches SET status = 'cancelled', finished_at = ?, cancel_reason = ?, settled_by = ? WHERE id = ? AND status IN ('ready_check', 'playing')")
    .bind(now, reason, by, matchId).run();
  if (!claim.meta.changes) return false;
  if (notifyIds.length) await db.batch(notifyMany(db, notifyIds, `Ranked match #${matchId} was cancelled: ${reason} No SR change. Join the queue again when you're ready.`, link(matchId), now));
  return true;
}

/**
 * Moves everything along: drops expired queue spots and parties with someone who can't queue, ends
 * failed ready checks and finished map votes, confirms reports nobody answered, cancels matches nobody
 * reported, and pops the queue. Called by page polls and the cron.
 */
export async function sweepRanked(db: D1Database, now = Date.now()) {
  await db.batch([
    db.prepare(
      `DELETE FROM ranked_queue WHERE expires_at <= ?1 OR party_id IN (
         SELECT m.party_id FROM ranked_party_members m JOIN users u ON u.id = m.user_id WHERE u.banned_until > ?1
         UNION SELECT m.party_id FROM ranked_party_members m JOIN ranked_players r ON r.user_id = m.user_id WHERE r.cooldown_until > ?1
         UNION SELECT m.party_id FROM ranked_party_members m JOIN ranked_match_players p ON p.user_id = m.user_id
                 JOIN ranked_matches x ON x.id = p.match_id WHERE x.status IN ('ready_check', 'playing'))`,
    ).bind(now),
    db.prepare("DELETE FROM ranked_party_invites WHERE created_at <= ?").bind(now - INVITE_MS),
  ]);
  const due = (await db
    .prepare(
      `SELECT id, status, report_maps, vote_closed_at, vote_deadline, started_at, report_at, disputed,
              (SELECT COUNT(*) FROM ranked_match_players p WHERE p.match_id = m.id AND p.ready_at IS NOT NULL) AS ready
         FROM ranked_matches m
        WHERE (status = 'ready_check' AND ready_deadline <= ?1)
           OR (status = 'playing' AND vote_closed_at IS NULL AND vote_deadline <= ?1)
           OR (status = 'playing' AND report_at IS NOT NULL AND disputed = 0 AND report_at <= ?2)
           OR (status = 'playing' AND report_at IS NULL AND started_at <= ?3)
        LIMIT 20`,
    )
    .bind(now, now - CONFIRM_MS, now - STALE_MS)
    .all<{ id: number; status: string; report_maps: string | null; vote_closed_at: number | null; vote_deadline: number | null; started_at: number; report_at: number | null; disputed: number; ready: number }>()).results;
  for (const m of due) {
    if (m.status === "ready_check") {
      if (m.ready >= MATCH_SIZE) await startMatch(db, m.id, now);
      else await failReadyCheck(db, m.id, now, null);
      continue;
    }
    if (m.vote_closed_at === null && (m.vote_deadline ?? 0) <= now) await closeVote(db, m.id, now);
    if (m.report_at !== null && !m.disputed && m.report_at <= now - CONFIRM_MS && m.report_maps) await finalize(db, m.id, JSON.parse(m.report_maps), now, null);
    else if (m.report_at === null && m.started_at <= now - STALE_MS) {
      const ids = (await matchPlayers(db, m.id)).map((p) => p.user_id);
      await cancelMatch(db, m.id, `no score was reported within ${STALE_MS / 3_600_000} hours.`, now, null, ids);
    }
  }
  await tryPop(db, now);
}

export async function rankedTick(env: Env) {
  await sweepRanked(env.DB);
}

/** A player's place on the SR leaderboard (players with a finished match, not banned), or null if they haven't played. */
async function placeOf(db: D1Database, userId: number) {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) + 1 FROM ranked_players x JOIN users u ON u.id = x.user_id
                WHERE x.wins + x.losses > 0 AND (u.banned_until IS NULL OR u.banned_until <= ?2) AND (x.sr > r.sr OR (x.sr = r.sr AND x.wins > r.wins))) AS place
         FROM ranked_players r WHERE r.user_id = ?1 AND r.wins + r.losses > 0`,
    )
    .bind(userId, Date.now()).first<{ place: number }>();
  return row?.place ?? null;
}

// ---- Routes: queue and parties ----

ranked.get("/ranked/state", async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  await sweepRanked(db, now);
  const user = c.get("user");
  const settings = await getSettings(db);
  const queue = await queuedParties(db, now);
  const people = await db
    .prepare("SELECT id, username, avatar_at FROM users WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(queue.flatMap((p) => p.members.map((m) => m.id)))).all<{ id: number; username: string; avatar_at: number | null }>();
  const info = new Map(people.results.map((u) => [u.id, u]));
  const live = (await db
    .prepare(
      `SELECT m.id, m.status, m.created_at, m.started_at, m.report_at, m.disputed, m.map_options, m.map_choice,
              (SELECT ROUND(AVG(COALESCE(p.sr_before, ?))) FROM ranked_match_players p WHERE p.match_id = m.id) AS avg_rating
         FROM ranked_matches m WHERE m.status IN ('ready_check', 'playing') ORDER BY m.id DESC LIMIT 20`,
    )
    .bind(START_SR).all<Record<string, unknown> & { map_options: string | null; map_choice: number | null }>()).results;
  const recent = (await db
    .prepare(
      `SELECT id, status, score_a, score_b, winner, map_scores, finished_at, cancel_reason, map_options, map_choice FROM ranked_matches
        WHERE status IN ('completed', 'cancelled') ORDER BY finished_at DESC, id DESC LIMIT 20`,
    ).all<Record<string, unknown> & { map_options: string | null; map_choice: number | null; map_scores: string | null }>()).results;
  const mapOf = (m: { map_options: string | null; map_choice: number | null }) =>
    m.map_options && m.map_choice !== null ? (JSON.parse(m.map_options) as MapOption[])[m.map_choice] ?? null : null;
  let me = null;
  if (user) {
    const party = await partyOf(db, user.id);
    const queued = party ? queue.find((q) => q.id === party.id) : undefined;
    const stats = await db.prepare("SELECT sr AS rating, wins, losses, cooldown_until, cooldown_reason FROM ranked_players WHERE user_id = ?").bind(user.id)
      .first<{ rating: number; wins: number; losses: number; cooldown_until: number | null; cooldown_reason: string | null }>();
    const active = await activeMatchOf(db, user.id);
    const sent = party ? (await db
      .prepare("SELECT u.id, u.username, i.created_at FROM ranked_party_invites i JOIN users u ON u.id = i.user_id WHERE i.party_id = ? ORDER BY i.created_at")
      .bind(party.id).all()).results : [];
    const invites = (await db
      .prepare(
        `SELECT i.party_id, i.created_at, u.username AS from_username, u.id AS from_id, u.avatar_at AS from_avatar_at,
                (SELECT COUNT(*) FROM ranked_party_members m WHERE m.party_id = i.party_id) AS size
           FROM ranked_party_invites i JOIN users u ON u.id = i.invited_by WHERE i.user_id = ? ORDER BY i.created_at DESC`,
      )
      .bind(user.id).all()).results;
    me = {
      party: party ? { id: party.id, leader_id: party.leader_id, members: party.members, invites: sent } : null,
      is_leader: !party || party.leader_id === user.id,
      in_queue: !!queued,
      position: queued ? queue.indexOf(queued) + 1 : null,
      expires_at: queued?.expires_at ?? null,
      queued_at: queued?.joined_at ?? null,
      invites,
      rating: stats?.rating ?? START_SR,
      rank: rankOf(stats?.rating ?? START_SR, await placeOf(db, user.id)),
      wins: stats?.wins ?? 0,
      losses: stats?.losses ?? 0,
      cooldown_until: stats?.cooldown_until && stats.cooldown_until > now ? stats.cooldown_until : null,
      cooldown_reason: stats?.cooldown_reason ?? null,
      problem: active ? null : await partyProblem(c, party, user.id, settings),
      active_match: active,
    };
  }
  return c.json({
    settings,
    queue: queue.map((p) => ({
      id: p.id, joined_at: p.joined_at,
      members: p.members.map((m) => ({ id: m.id, rating: m.rating, username: info.get(m.id)?.username ?? "?", avatar_at: info.get(m.id)?.avatar_at ?? null })),
    })),
    in_queue: queue.reduce((s, p) => s + p.members.length, 0),
    size: MATCH_SIZE,
    max_party: MAX_PARTY,
    me,
    live: live.map(({ map_options, map_choice, ...m }) => ({ ...m, map: mapOf({ map_options, map_choice }) })),
    recent: recent.map(({ map_options, map_choice, map_scores, ...m }) => ({ ...m, map: mapOf({ map_options, map_choice }), map_scores: map_scores ? JSON.parse(map_scores) : null })),
    mode_names: MODE_NAMES,
    can_manage: canRun(user),
    server_time: now,
    rules: {
      queue_ms: QUEUE_MS, ready_ms: READY_MS, vote_ms: VOTE_MS, options: MAP_OPTIONS, invite_ms: INVITE_MS, confirm_ms: CONFIRM_MS, noshow_after_ms: NOSHOW_AFTER_MS,
      noshow_votes: NOSHOW_VOTES, stale_ms: STALE_MS, abandon_loss: ABANDON_SR, cooldowns_ms: COOLDOWNS_MS, start_rating: START_SR,
      win_sr: WIN_SR, loss_sr: LOSS_SR, sr_swing: SR_SWING, top_count: TOP_COUNT, rank_range: RANK_RANGE,
    },
    ranks: RANKS.map((r, i) => ({ ...r, max: i < RANKS.length - 1 ? RANKS[i + 1].min - 1 : null })),
  });
});

function needUser(c: Context<AppEnv>) {
  return c.get("user") ?? null;
}

/** Party changes aren't allowed while a member is in a Ranked match. */
async function partyLocked(db: D1Database, party: Party | null) {
  if (!party) return false;
  for (const m of party.members) if (await activeMatchOf(db, m.id)) return true;
  return false;
}

ranked.post("/ranked/party/invite", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const db = c.env.DB;
  const now = Date.now();
  if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user).replace("leagues and tournaments", "Ranked, leagues and tournaments"));
  const username = String((await readJson(c)).username ?? "").trim().replace(/^@/, "");
  if (!username) return fail(c, 400, "Type the username of the player to invite.");
  const other = await db.prepare("SELECT id, username FROM users WHERE username = ? COLLATE NOCASE").bind(username).first<{ id: number; username: string }>();
  if (!other) return fail(c, 404, `No player called ${username}.`);
  if (other.id === user.id) return fail(c, 400, "You're already in your party.");
  const blocked = await db.prepare("SELECT 1 FROM user_blocks WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1)").bind(user.id, other.id).first();
  if (blocked) return fail(c, 403, `You can't invite ${other.username}.`);
  let party = await partyOf(db, user.id);
  if (party && party.leader_id !== user.id) return fail(c, 403, "Only the party leader can invite players.");
  if (await partyLocked(db, party)) return fail(c, 409, "Your party is in a Ranked match. Invite players after it.");
  party ??= await ensureParty(db, user.id, now);
  if (party.members.some((m) => m.id === other.id)) return fail(c, 400, `${other.username} is already in your party.`);
  const gap = await rankGapProblem(db, [...party.members.map((m) => m.id), other.id], user.id);
  if (gap) return fail(c, 409, `You can't invite ${other.username}. ${gap}`);
  const pending = await db.prepare("SELECT COUNT(*) AS n FROM ranked_party_invites WHERE party_id = ?").bind(party.id).first<{ n: number }>();
  if (party.members.length + (pending?.n ?? 0) >= MAX_PARTY) return fail(c, 409, `A party can have at most ${MAX_PARTY} players (invites waiting count too).`);
  await db.batch([
    db.prepare("INSERT INTO ranked_party_invites (party_id, user_id, invited_by, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (party_id, user_id) DO UPDATE SET created_at = ?4")
      .bind(party.id, other.id, user.id, now),
    ...notifyMany(db, [other.id], `${user.username} invited you to their Ranked party. Accept on the Ranked page within ${INVITE_MS / 60_000} minutes.`, "/ranked", now),
  ]);
  return c.json({ ok: true });
});

// Search players to invite while typing (Play tab). Each result says whether they can be invited and why not.
ranked.get("/ranked/invite-search", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const db = c.env.DB;
  const q = String(c.req.query("q") ?? "").trim().replace(/^@/, "").slice(0, 30);
  if (!q) return c.json({ players: [] });
  const esc = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const rows = (await db
    .prepare(
      `SELECT u.id, u.username, u.ign, u.avatar_at, u.banned_until, COALESCE(r.sr, 0) AS sr FROM users u LEFT JOIN ranked_players r ON r.user_id = u.id
        WHERE u.id != ?3 AND (u.username LIKE ?1 ESCAPE '\\' OR u.ign LIKE ?1 ESCAPE '\\')
        ORDER BY (u.username LIKE ?2 ESCAPE '\\') DESC, u.username COLLATE NOCASE LIMIT 8`,
    )
    .bind(`%${esc}%`, `${esc}%`, user.id).all<{ id: number; username: string; ign: string | null; avatar_at: number | null; banned_until: number | null; sr: number }>()).results;
  const party = await partyOf(db, user.id);
  const memberIds = party ? party.members.map((m) => m.id) : [user.id];
  const levels = await levelsOf(db, memberIds);
  const lo = Math.min(...levels.values());
  const hi = Math.max(...levels.values());
  const pending = party ? (await db.prepare("SELECT user_id FROM ranked_party_invites WHERE party_id = ?").bind(party.id).all<{ user_id: number }>()).results.map((x) => x.user_id) : [];
  const blocked = new Set((await db.prepare("SELECT blocker_id, blocked_id FROM user_blocks WHERE blocker_id = ?1 OR blocked_id = ?1").bind(user.id)
    .all<{ blocker_id: number; blocked_id: number }>()).results.map((b) => (b.blocker_id === user.id ? b.blocked_id : b.blocker_id)));
  const players = [];
  for (const r of rows) {
    const place = r.sr >= RANKS[RANKS.length - 1].min ? await placeOf(db, r.id) : null;
    const level = rankLevel(r.sr, place);
    let why: string | null = null;
    if (memberIds.includes(r.id)) why = "In your party";
    else if (pending.includes(r.id)) why = "Invited";
    else if (blocked.has(r.id)) why = "Can't invite";
    else if (isBanned(r.banned_until)) why = "Banned";
    else if (Math.max(hi, level) - Math.min(lo, level) > RANK_RANGE) why = "More than one rank apart";
    players.push({ id: r.id, username: r.username, ign: r.ign, avatar_at: r.avatar_at, sr: r.sr, rank: rankOf(r.sr, place), can_invite: !why, why });
  }
  return c.json({ players });
});

ranked.delete("/ranked/party/invites/:userId{[0-9]+}", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const party = await partyOf(c.env.DB, user.id);
  if (!party || party.leader_id !== user.id) return fail(c, 403, "Only the party leader can cancel invites.");
  await c.env.DB.prepare("DELETE FROM ranked_party_invites WHERE party_id = ? AND user_id = ?").bind(party.id, Number(c.req.param("userId"))).run();
  return c.json({ ok: true });
});

ranked.post("/ranked/invites/:partyId{[0-9]+}/accept", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const db = c.env.DB;
  const now = Date.now();
  const pid = Number(c.req.param("partyId"));
  const inv = await db.prepare("SELECT invited_by FROM ranked_party_invites WHERE party_id = ? AND user_id = ? AND created_at > ?").bind(pid, user.id, now - INVITE_MS).first<{ invited_by: number }>();
  if (!inv) return fail(c, 404, "That invite has run out or was cancelled.");
  if (isBanned(user.banned_until)) return fail(c, 403, bannedMessage(user).replace("leagues and tournaments", "Ranked, leagues and tournaments"));
  if (await activeMatchOf(db, user.id)) return fail(c, 409, "Finish your Ranked match first.");
  const target = await db.prepare("SELECT p.id, p.leader_id, (SELECT COUNT(*) FROM ranked_party_members m WHERE m.party_id = p.id) AS size FROM ranked_parties p WHERE p.id = ?")
    .bind(pid).first<{ id: number; leader_id: number; size: number }>();
  if (!target) return fail(c, 404, "That party doesn't exist any more.");
  if (target.size >= MAX_PARTY) return fail(c, 409, "That party is full.");
  const targetParty = await partyOf(db, target.leader_id);
  if (await partyLocked(db, targetParty)) return fail(c, 409, "That party is in a Ranked match right now. Try again after it.");
  const mine = await partyOf(db, user.id);
  if (mine?.id === pid) return fail(c, 400, "You're already in that party.");
  const gap = await rankGapProblem(db, [...(targetParty?.members ?? []).map((m) => m.id), user.id], user.id);
  if (gap) return fail(c, 409, `You can't join this party. ${gap}`);
  await db.batch([
    ...(mine ? await removeFromParty(db, user.id) : []),
    // Joining changes the party, so it leaves the queue (the leader queues again with everyone).
    db.prepare("DELETE FROM ranked_queue WHERE party_id = ?").bind(pid),
    db.prepare("INSERT INTO ranked_party_members (user_id, party_id, joined_at) VALUES (?, ?, ?)").bind(user.id, pid, now),
    db.prepare("DELETE FROM ranked_party_invites WHERE user_id = ? AND party_id = ?").bind(user.id, pid),
    ...notifyMany(db, (targetParty?.members ?? []).map((m) => m.id), `${user.username} joined your Ranked party.`, "/ranked", now),
  ]);
  return c.json({ ok: true });
});

ranked.delete("/ranked/invites/:partyId{[0-9]+}", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  await c.env.DB.prepare("DELETE FROM ranked_party_invites WHERE party_id = ? AND user_id = ?").bind(Number(c.req.param("partyId")), user.id).run();
  return c.json({ ok: true });
});

ranked.post("/ranked/party/leave", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const db = c.env.DB;
  const party = await partyOf(db, user.id);
  if (!party) return c.json({ ok: true });
  if (await activeMatchOf(db, user.id)) return fail(c, 409, "Finish your Ranked match first.");
  const others = party.members.filter((m) => m.id !== user.id).map((m) => m.id);
  await db.batch([
    ...(await removeFromParty(db, user.id)),
    ...notifyMany(db, others, `${user.username} left your Ranked party. Your party was taken out of the queue.`, "/ranked", Date.now()),
  ]);
  return c.json({ ok: true });
});

ranked.post("/ranked/party/kick/:userId{[0-9]+}", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const db = c.env.DB;
  const party = await partyOf(db, user.id);
  const target = Number(c.req.param("userId"));
  if (!party || party.leader_id !== user.id) return fail(c, 403, "Only the party leader can remove players.");
  if (!party.members.some((m) => m.id === target) || target === user.id) return fail(c, 400, "That player isn't in your party.");
  if (await partyLocked(db, party)) return fail(c, 409, "Your party is in a Ranked match.");
  await db.batch([...(await removeFromParty(db, target)), ...notifyMany(db, [target], `${user.username} removed you from their Ranked party.`, "/ranked", Date.now())]);
  return c.json({ ok: true });
});

// The party leader (or a solo player) joins the queue for the whole party. Joining again refreshes
// the time limit and keeps the party's place in line.
ranked.post("/ranked/queue", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const db = c.env.DB;
  const now = Date.now();
  let party = await partyOf(db, user.id);
  if (party && party.leader_id !== user.id) return fail(c, 403, "Only your party leader can join the queue.");
  const problem = await partyProblem(c, party, user.id, await getSettings(db));
  if (problem) return fail(c, 403, problem);
  party ??= await ensureParty(db, user.id, now);
  await db.batch([
    ...party.members.map((m) => db.prepare("INSERT OR IGNORE INTO ranked_players (user_id) VALUES (?)").bind(m.id)),
    db.prepare("INSERT INTO ranked_queue (party_id, joined_at, expires_at) VALUES (?1, ?2, ?3) ON CONFLICT (party_id) DO UPDATE SET expires_at = ?3").bind(party.id, now, now + QUEUE_MS),
    // Invites still waiting are dropped: the party is set once it queues.
    db.prepare("DELETE FROM ranked_party_invites WHERE party_id = ?").bind(party.id),
    ...notifyMany(db, party.members.filter((m) => m.id !== user.id).map((m) => m.id), `${user.username} put your Ranked party in the queue.`, "/ranked", now),
  ]);
  const popped = await tryPop(db, now);
  const mineNow = popped ? await activeMatchOf(db, user.id) : null;
  return c.json({ ok: true, match_id: mineNow?.id ?? null });
});

// Any party member can take the party out of the queue.
ranked.delete("/ranked/queue", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const db = c.env.DB;
  const party = await partyOf(db, user.id);
  if (!party) return c.json({ ok: true });
  const left = await db.prepare("DELETE FROM ranked_queue WHERE party_id = ?").bind(party.id).run();
  if (left.meta.changes && party.members.length > 1)
    await db.batch(notifyMany(db, party.members.filter((m) => m.id !== user.id).map((m) => m.id), `${user.username} took your Ranked party out of the queue.`, "/ranked", Date.now()));
  return c.json({ ok: true });
});

// ---- Routes: leaderboard and profiles ----

ranked.get("/ranked/leaderboard", async (c) => {
  const rows = (await c.env.DB
    .prepare(
      `SELECT u.id, u.username, u.avatar_at, r.sr AS rating, r.wins, r.losses, r.maps_won, r.maps_lost, r.last_played_at
         FROM ranked_players r JOIN users u ON u.id = r.user_id
        WHERE r.wins + r.losses > 0 AND (u.banned_until IS NULL OR u.banned_until <= ?)
        ORDER BY r.sr DESC, r.wins DESC, u.username LIMIT 500`,
    )
    .bind(Date.now()).all<{ id: number; rating: number }>()).results;
  // The top 500; places count ties by wins, like placeOf.
  return c.json({ players: rows.map((p, i) => ({ ...p, place: i + 1, rank: rankOf(p.rating, i + 1) })) });
});

ranked.get("/ranked/players/:username", async (c) => {
  const db = c.env.DB;
  const u = await db.prepare("SELECT id FROM users WHERE username = ?").bind(c.req.param("username")).first<{ id: number }>();
  if (!u) return fail(c, 404, "Player not found.");
  const p = await db.prepare("SELECT sr AS rating, wins, losses, maps_won, maps_lost FROM ranked_players WHERE user_id = ? AND wins + losses > 0").bind(u.id)
    .first<{ rating: number; wins: number; losses: number; maps_won: number; maps_lost: number }>();
  if (!p) return c.json({ player: null, recent: [] });
  const rank = await db
    .prepare(
      `SELECT COUNT(*) + 1 AS n FROM ranked_players r JOIN users x ON x.id = r.user_id
        WHERE r.wins + r.losses > 0 AND (x.banned_until IS NULL OR x.banned_until <= ?) AND r.sr > ?`,
    )
    .bind(Date.now(), p.rating).first<{ n: number }>();
  const per = PER_PAGE.includes(Number(c.req.query("per"))) ? Number(c.req.query("per")) : PER_PAGE[0];
  const page = Math.max(1, Math.floor(Number(c.req.query("page")) || 1));
  const recent = (await db
    .prepare(
      `SELECT m.id, m.map_scores, m.winner, m.finished_at, m.map_options, m.map_choice, p.side, p.sr_change FROM ranked_match_players p
         JOIN ranked_matches m ON m.id = p.match_id WHERE p.user_id = ? AND m.status = 'completed' ORDER BY m.finished_at DESC, m.id DESC LIMIT ? OFFSET ?`,
    )
    .bind(u.id, per, (page - 1) * per).all<{ id: number; map_scores: string; winner: Side; finished_at: number; map_options: string | null; map_choice: number | null; side: Side; sr_change: number | null }>()).results;
  const place = await placeOf(db, u.id);
  return c.json({
    player: { ...p, rank: place ?? rank?.n ?? null, sr_rank: rankOf(p.rating, place) },
    total: p.wins + p.losses,
    recent: recent.map((m) => {
      const [a, b] = (JSON.parse(m.map_scores) as [number, number][]).at(-1) ?? [0, 0];
      const o = m.map_options && m.map_choice !== null ? (JSON.parse(m.map_options) as MapOption[])[m.map_choice] : null;
      return {
        id: m.id, won: m.side === m.winner, at: m.finished_at, rating_change: m.sr_change,
        score: m.side === "A" ? `${a}-${b}` : `${b}-${a}`, map: o ? `${MODE_NAMES[o.mode]} · ${o.map}` : null,
      };
    }),
  });
});

// ---- Routes: one match ----

async function loadMatch(c: Context<AppEnv>) {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return null;
  return c.env.DB.prepare("SELECT * FROM ranked_matches WHERE id = ?").bind(id).first<MatchRow>();
}

ranked.get("/ranked/matches/:id{[0-9]+}", async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  await sweepRanked(db, now);
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "Ranked match not found.");
  const user = c.get("user");
  const players = (await db
    .prepare(
      `SELECT p.user_id AS id, u.username, u.ign, u.avatar_at, p.side, p.ready_at, p.sr_change, p.party_id, p.party_size, p.vote,
              COALESCE(p.sr_before, r.sr, ?) AS rating
         FROM ranked_match_players p JOIN users u ON u.id = p.user_id LEFT JOIN ranked_players r ON r.user_id = p.user_id
        WHERE p.match_id = ? ORDER BY rating DESC, u.username`,
    )
    .bind(START_SR, m.id).all<{ id: number; username: string; ign: string | null; avatar_at: number | null; side: Side | null; ready_at: number | null; sr_change: number | null; party_id: number | null; party_size: number; vote: number | null; rating: number }>()).results;
  const votes = (await db.prepare("SELECT accused_id, voter_id FROM ranked_noshow_votes WHERE match_id = ?").bind(m.id).all<{ accused_id: number; voter_id: number }>()).results;
  const me = user ? players.find((p) => p.id === user.id) : undefined;
  const options = m.map_options ? (JSON.parse(m.map_options) as MapOption[]) : [];
  const counts = options.map((_, i) => players.filter((p) => p.vote === i).length);
  // Party labels: 1, 2, 3... for parties of 2 or more, so the page can show who queued together.
  const partyIds = [...new Set(players.filter((p) => p.party_size > 1 && p.party_id !== null).map((p) => p.party_id!))];
  const staff = canRun(user);
  return c.json({
    match: {
      id: m.id, status: m.status, best_of: m.best_of, to_win: 1, created_at: m.created_at, ready_deadline: m.ready_deadline,
      started_at: m.started_at, finished_at: m.finished_at, host_id: m.host_id, score_a: m.score_a, score_b: m.score_b, winner: m.winner,
      map_scores: m.map_scores ? JSON.parse(m.map_scores) : null, report_side: m.report_side, report_by: m.report_by, report_at: m.report_at,
      report_maps: m.report_maps ? JSON.parse(m.report_maps) : null, counter_maps: m.counter_maps ? JSON.parse(m.counter_maps) : null,
      disputed: !!m.disputed, cancel_reason: m.cancel_reason,
    },
    vote: {
      options, counts, deadline: m.vote_deadline, closed: m.vote_closed_at !== null, choice: m.map_choice, tied: !!m.vote_tied,
      voted: players.filter((p) => p.vote !== null).length,
    },
    players: players.map((p) => ({
      id: p.id, username: p.username, ign: p.ign, avatar_at: p.avatar_at, side: p.side, ready: !!p.ready_at, rating: p.rating,
      rating_change: p.sr_change, rank: rankOf(p.rating).tier, noshow_votes: votes.filter((v) => v.accused_id === p.id).length,
      party: p.party_size > 1 && p.party_id !== null ? partyIds.indexOf(p.party_id) + 1 : null, voted: p.vote !== null,
    })),
    sides: SIDES,
    mode_names: MODE_NAMES,
    viewer: {
      logged_in: !!user,
      id: user?.id ?? null,
      in_match: !!me,
      side: me?.side ?? null,
      ready: !!me?.ready_at,
      vote: me?.vote ?? null,
      banned: !!user && isBanned(user.banned_until),
      can_manage: staff,
      can_chat: !!me || staff,
      my_votes: user ? votes.filter((v) => v.voter_id === user.id).map((v) => v.accused_id) : [],
    },
    rules: { confirm_ms: CONFIRM_MS, noshow_after_ms: NOSHOW_AFTER_MS, noshow_votes: NOSHOW_VOTES, abandon_loss: ABANDON_SR, stale_ms: STALE_MS, vote_ms: VOTE_MS },
    server_time: now,
  });
});

async function inMatch(c: Context<AppEnv>, statuses: MatchRow["status"][]) {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "Ranked match not found.");
  const p = await c.env.DB.prepare("SELECT user_id, party_id, party_size, queue_joined_at, ready_at, side, sr_before, sr_change, vote FROM ranked_match_players WHERE match_id = ? AND user_id = ?")
    .bind(m.id, user.id).first<PlayerRow>();
  if (!p) return fail(c, 403, "Only the 8 players in this match can do that.");
  if (!statuses.includes(m.status)) return fail(c, 409, m.status === "completed" ? "This match is finished." : m.status === "cancelled" ? "This match was cancelled." : "That can't be done at this stage of the match.");
  return { user, m, p };
}

ranked.post("/ranked/matches/:id{[0-9]+}/ready", async (c) => {
  const r = await inMatch(c, ["ready_check"]);
  if (r instanceof Response) return r;
  const now = Date.now();
  if (r.m.ready_deadline <= now) {
    await sweepRanked(c.env.DB, now);
    return fail(c, 409, "The ready check is over.");
  }
  if (isBanned(r.user.banned_until)) return fail(c, 403, bannedMessage(r.user));
  await c.env.DB.prepare("UPDATE ranked_match_players SET ready_at = COALESCE(ready_at, ?) WHERE match_id = ? AND user_id = ?").bind(now, r.m.id, r.user.id).run();
  await startMatch(c.env.DB, r.m.id, now);
  return c.json({ ok: true });
});

ranked.post("/ranked/matches/:id{[0-9]+}/decline", async (c) => {
  const r = await inMatch(c, ["ready_check"]);
  if (r instanceof Response) return r;
  await failReadyCheck(c.env.DB, r.m.id, Date.now(), r.user.id);
  await tryPop(c.env.DB);
  return c.json({ ok: true });
});

ranked.post("/ranked/matches/:id{[0-9]+}/host", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  const db = c.env.DB;
  await db.prepare("UPDATE ranked_matches SET host_id = ? WHERE id = ?").bind(r.user.id, r.m.id).run();
  const others = (await matchPlayers(db, r.m.id)).map((p) => p.user_id).filter((id) => id !== r.user.id);
  await db.batch(notifyMany(db, others, `${r.user.username} is hosting Ranked match #${r.m.id} now.`, link(r.m.id), Date.now()));
  return c.json({ ok: true });
});

// Vote for one of the map options (change it until the vote ends). The vote ends once all 8 have voted.
ranked.post("/ranked/matches/:id{[0-9]+}/vote", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  const db = c.env.DB;
  const now = Date.now();
  if (r.m.vote_closed_at !== null || !r.m.map_options) return fail(c, 409, "The map vote is over.");
  if ((r.m.vote_deadline ?? 0) <= now) {
    await closeVote(db, r.m.id, now);
    return fail(c, 409, "The map vote is over.");
  }
  const options = JSON.parse(r.m.map_options) as MapOption[];
  const option = Number((await readJson(c)).option);
  if (!Number.isInteger(option) || option < 0 || option >= options.length) return fail(c, 400, "Pick one of the map options.");
  await db.prepare("UPDATE ranked_match_players SET vote = ? WHERE match_id = ? AND user_id = ?").bind(option, r.m.id, r.user.id).run();
  const left = await db.prepare("SELECT COUNT(*) AS n FROM ranked_match_players WHERE match_id = ? AND vote IS NULL").bind(r.m.id).first<{ n: number }>();
  if (!left?.n) await closeVote(db, r.m.id, now);
  return c.json({ ok: true });
});

ranked.post("/ranked/matches/:id{[0-9]+}/report", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  const db = c.env.DB;
  const now = Date.now();
  if (r.m.vote_closed_at === null) return fail(c, 409, "Finish the map vote first.");
  const maps = checkMaps((await readJson(c)).maps, r.m.best_of);
  if (typeof maps === "string") return fail(c, 400, maps);
  const json = JSON.stringify(maps);
  const players = await matchPlayers(db, r.m.id);
  const otherSide = players.filter((p) => p.side && p.side !== r.p.side).map((p) => p.user_id);
  if (!r.m.report_side || r.m.report_side === r.p.side) {
    if (r.m.disputed) return fail(c, 409, "This match is disputed. Staff will settle it.");
    const saved = await db
      .prepare("UPDATE ranked_matches SET report_side = ?, report_by = ?, report_at = ?, report_maps = ? WHERE id = ? AND status = 'playing' AND (report_side IS NULL OR report_side = ?) AND disputed = 0")
      .bind(r.p.side, r.user.id, now, json, r.m.id, r.p.side).run();
    if (!saved.meta.changes) return fail(c, 409, "The other team just reported. The page will refresh.");
    await db.batch(notifyMany(db, otherSide,
      `${r.user.username} reported the Ranked match #${r.m.id} score. Confirm it or enter yours within ${CONFIRM_MS / 60_000} minutes, or it counts as reported.`, link(r.m.id), now));
    return c.json({ ok: true, status: "reported" });
  }
  if (r.m.report_maps === json) {
    await finalize(db, r.m.id, maps, now, null);
    return c.json({ ok: true, status: "final" });
  }
  if (r.m.disputed) return fail(c, 409, "This match is already disputed. Staff will settle it.");
  await db.batch([
    db.prepare("UPDATE ranked_matches SET counter_maps = ?, disputed = 1 WHERE id = ? AND status = 'playing'").bind(json, r.m.id),
    ...notifyMany(db, players.map((p) => p.user_id), `Ranked match #${r.m.id} score is disputed: the two teams reported different scores. Staff will settle it.`, link(r.m.id), now),
    notifyStaff(db, "eights", `Disputed Ranked match #${r.m.id}: the teams reported different scores. Settle it on the match page.`, link(r.m.id), now),
    channelPost(db, "results_disputes", r.m.id, `**Ranked match #${r.m.id}** score is disputed. Staff will settle it.`, false),
  ]);
  return c.json({ ok: true, status: "disputed" });
});

ranked.post("/ranked/matches/:id{[0-9]+}/confirm", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  if (!r.m.report_side || !r.m.report_maps) return fail(c, 409, "No score has been reported yet.");
  if (r.m.report_side === r.p.side) return fail(c, 403, "The other team confirms your report.");
  if (r.m.disputed) return fail(c, 409, "This match is disputed. Staff will settle it.");
  await finalize(c.env.DB, r.m.id, JSON.parse(r.m.report_maps), Date.now(), null);
  return c.json({ ok: true });
});

ranked.post("/ranked/matches/:id{[0-9]+}/leave", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  if (r.m.report_side) return fail(c, 409, "A score has been reported, so you can't leave this match now.");
  const db = c.env.DB;
  const now = Date.now();
  const others = (await matchPlayers(db, r.m.id)).map((p) => p.user_id).filter((id) => id !== r.user.id);
  if (!(await cancelMatch(db, r.m.id, `${r.user.username} left the match.`, now, null, others))) return fail(c, 409, "This match is already over.");
  await db.batch(await penalize(db, r.user.id, "left", r.m.id, now));
  return c.json({ ok: true });
});

ranked.post("/ranked/matches/:id{[0-9]+}/noshow", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  const db = c.env.DB;
  const now = Date.now();
  if (r.m.report_side) return fail(c, 409, "A score has been reported, so no-shows can't be reported now.");
  if ((r.m.started_at ?? 0) + NOSHOW_AFTER_MS > now)
    return fail(c, 409, `Give everyone ${NOSHOW_AFTER_MS / 60_000} minutes to get into the lobby before reporting a no-show.`);
  const accused = Number((await readJson(c)).user_id);
  const players = await matchPlayers(db, r.m.id);
  if (!players.some((p) => p.user_id === accused)) return fail(c, 400, "That player isn't in this match.");
  if (accused === r.user.id) return fail(c, 400, "You can't report yourself.");
  await db.prepare("INSERT OR IGNORE INTO ranked_noshow_votes (match_id, accused_id, voter_id, created_at) VALUES (?, ?, ?, ?)").bind(r.m.id, accused, r.user.id, now).run();
  const n = (await db.prepare("SELECT COUNT(*) AS n FROM ranked_noshow_votes WHERE match_id = ? AND accused_id = ?").bind(r.m.id, accused).first<{ n: number }>())!.n;
  const who = (await names(db, [accused])).get(accused) ?? "A player";
  if (n >= NOSHOW_VOTES) {
    const others = players.map((p) => p.user_id).filter((id) => id !== accused);
    if (await cancelMatch(db, r.m.id, `${who} was voted a no-show.`, now, null, others)) await db.batch(await penalize(db, accused, "noshow", r.m.id, now));
    return c.json({ ok: true, cancelled: true });
  }
  if (n === 1)
    await db.batch(notifyMany(db, [accused],
      `A player in Ranked match #${r.m.id} says you haven't shown up. Get in the lobby now: ${NOSHOW_VOTES} votes cancel the match and give you a no-show penalty.`, link(r.m.id), now));
  return c.json({ ok: true, votes: n });
});

ranked.delete("/ranked/matches/:id{[0-9]+}/noshow/:accused{[0-9]+}", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  await c.env.DB.prepare("DELETE FROM ranked_noshow_votes WHERE match_id = ? AND accused_id = ? AND voter_id = ?").bind(r.m.id, Number(c.req.param("accused")), r.user.id).run();
  return c.json({ ok: true });
});

// ---- Match chat ----

async function chatAccess(c: Context<AppEnv>) {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "Ranked match not found.");
  const inIt = await c.env.DB.prepare("SELECT 1 FROM ranked_match_players WHERE match_id = ? AND user_id = ?").bind(m.id, user.id).first();
  if (!inIt && !canRun(user)) return fail(c, 403, "Only the 8 players can see this chat.");
  return { user, m, inIt: !!inIt };
}

ranked.get("/ranked/matches/:id{[0-9]+}/chat", async (c) => {
  const a = await chatAccess(c);
  if (a instanceof Response) return a;
  const rows = (await c.env.DB
    .prepare(
      `SELECT x.id, x.body, x.created_at, u.username, u.avatar_at, x.user_id FROM ranked_messages x JOIN users u ON u.id = x.user_id
        WHERE x.match_id = ? ORDER BY x.id DESC LIMIT 200`,
    )
    .bind(a.m.id).all()).results.reverse();
  return c.json({ messages: rows, can_send: a.inIt && !isBanned(a.user.banned_until) });
});

ranked.post("/ranked/matches/:id{[0-9]+}/chat", async (c) => {
  const a = await chatAccess(c);
  if (a instanceof Response) return a;
  if (!a.inIt) return fail(c, 403, "Only the 8 players can send messages here.");
  if (isBanned(a.user.banned_until)) return fail(c, 403, "Banned players can read messages but can't send them.");
  const body = String((await readJson(c)).body ?? "").trim();
  if (!body) return fail(c, 400, "Type a message first.");
  if (body.length > MAX_CHAT) return fail(c, 400, `Messages can be at most ${MAX_CHAT} characters.`);
  await c.env.DB.prepare("INSERT INTO ranked_messages (match_id, user_id, body, created_at) VALUES (?, ?, ?, ?)").bind(a.m.id, a.user.id, body, Date.now()).run();
  return c.json({ ok: true });
});

// ---- Staff who run 8s and Ranked ("eights" permission; full admins and the owner too) ----

function staffOnly(c: Context<AppEnv>) {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  if (!canRun(user)) return fail(c, 403, "Only staff who run 8s and Ranked can do that.");
  return user;
}

ranked.post("/ranked/matches/:id{[0-9]+}/settle", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "Ranked match not found.");
  if (m.status !== "playing") return fail(c, 409, "Only a match being played can be settled.");
  const inIt = await c.env.DB.prepare("SELECT 1 FROM ranked_match_players WHERE match_id = ? AND user_id = ?").bind(m.id, user.id).first();
  if (inIt) return fail(c, 403, "You played in this match, so another staff member has to settle it.");
  const maps = checkMaps((await readJson(c)).maps, m.best_of);
  if (typeof maps === "string") return fail(c, 400, maps);
  await finalize(c.env.DB, m.id, maps, Date.now(), user.id);
  return c.json({ ok: true });
});

ranked.post("/ranked/matches/:id{[0-9]+}/cancel", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "Ranked match not found.");
  const ids = (await matchPlayers(c.env.DB, m.id)).map((p) => p.user_id);
  if (!(await cancelMatch(c.env.DB, m.id, "staff cancelled it.", Date.now(), user.id, ids))) return fail(c, 409, "Only a match that isn't over can be cancelled.");
  return c.json({ ok: true });
});

ranked.get("/ranked/manage", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const db = c.env.DB;
  const now = Date.now();
  const st = (await db.prepare("SELECT key, value FROM app_state WHERE key IN ('ranked_webhook', 'ranked_routes')").all<{ key: string; value: string }>()).results;
  const hook = st.find((x) => x.key === "ranked_webhook");
  const routes = st.find((x) => x.key === "ranked_routes")?.value;
  const disputes = (await db.prepare("SELECT id, report_at, started_at FROM ranked_matches WHERE status = 'playing' AND disputed = 1 ORDER BY id").all()).results;
  const penalties = (await db
    .prepare(
      `SELECT p.id, p.kind, p.match_id, p.cooldown_until, p.sr_loss, p.created_at, u.username
         FROM ranked_penalties p JOIN users u ON u.id = p.user_id
        WHERE p.cleared_at IS NULL AND p.created_at > ? ORDER BY p.created_at DESC LIMIT 100`,
    )
    .bind(now - PENALTY_WINDOW_MS).all()).results;
  const rules = await db.prepare("SELECT content FROM site_rules WHERE id = 1").first<{ content: string }>();
  const pools = parseRules(rules?.content ?? "").pools;
  return c.json({
    settings: await getSettings(db), webhook: alertSummary("ranked", hook?.value ?? null, routes), disputes, penalties,
    pools: MODES.map((m) => ({ mode: m, name: MODE_NAMES[m], maps: pools[m] ?? [] })), server_time: now,
  });
});

ranked.put("/ranked/settings", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const body = await readJson(c);
  const db = c.env.DB;
  const old = await getSettings(db);
  const next: Settings = { open: body.open === undefined ? old.open : !!body.open };
  await db.batch([
    db.prepare("INSERT INTO app_state (key, value) VALUES ('ranked_settings', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(JSON.stringify(next)),
    ...(next.open ? [] : [db.prepare("DELETE FROM ranked_queue")]),
  ]);
  return c.json({ settings: next });
});

ranked.delete("/ranked/queue/:partyId{[0-9]+}", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  await c.env.DB.prepare("DELETE FROM ranked_queue WHERE party_id = ?").bind(Number(c.req.param("partyId"))).run();
  return c.json({ ok: true });
});

ranked.delete("/ranked/penalties/:id{[0-9]+}", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const db = c.env.DB;
  const now = Date.now();
  const p = await db.prepare("UPDATE ranked_penalties SET cleared_by = ?, cleared_at = ? WHERE id = ? AND cleared_at IS NULL RETURNING user_id, kind, sr_loss")
    .bind(user.id, now, Number(c.req.param("id"))).first<{ user_id: number; kind: string; sr_loss: number }>();
  if (!p) return fail(c, 404, "Penalty not found or already cleared.");
  await db.batch([
    db.prepare(
      `UPDATE ranked_players SET sr = sr + ?1,
              dodges = MAX(0, dodges - ?3), abandons = MAX(0, abandons - ?4),
              cooldown_until = (SELECT MAX(cooldown_until) FROM ranked_penalties WHERE user_id = ?2 AND cleared_at IS NULL AND cooldown_until > ?5)
        WHERE user_id = ?2`,
    ).bind(p.sr_loss, p.user_id, p.kind === "dodge" ? 1 : 0, p.kind === "dodge" ? 0 : 1, now),
    ...notifyMany(db, [p.user_id], `Staff cleared your Ranked ${p.kind === "dodge" ? "dodge" : p.kind === "left" ? "left-match" : "no-show"} penalty${p.sr_loss ? ` and gave back ${p.sr_loss} SR` : ""}.`, "/ranked", now),
  ]);
  return c.json({ ok: true });
});

const WELCOME = "Ranked alerts are on for this channel. Queue pops (with @mentions for linked players), teams, map votes and results will post here.";

ranked.put("/ranked/webhook", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const body = await readJson(c);
  if (body.channel_id !== undefined) {
    const value = await pickChannel(c, body, WELCOME, "/ranked");
    if (value instanceof Response) return value;
    await c.env.DB.prepare("INSERT INTO app_state (key, value) VALUES ('ranked_webhook', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(value).run();
    return c.json({ webhook: webhookSummary(value) });
  }
  const hook = parseWebhook(body.url);
  if (!hook) return fail(c, 400, "That isn't a Discord webhook link. In Discord: channel settings, Integrations, Webhooks, New Webhook, Copy Webhook URL.");
  const sent = await sendWebhook(c.env, hook, WELCOME, "/ranked", new URL(c.req.url).origin);
  if (!sent.ok) return fail(c, 400, sent.gone ? "Discord says that webhook doesn't exist. Copy the webhook URL again." : "Discord didn't accept a test message. Check the link and try again.");
  await c.env.DB.prepare("INSERT INTO app_state (key, value) VALUES ('ranked_webhook', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(hook).run();
  return c.json({ webhook: webhookSummary(hook) });
});

ranked.delete("/ranked/webhook", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  await c.env.DB.prepare("DELETE FROM app_state WHERE key IN ('ranked_webhook', 'ranked_routes')").run();
  return c.json({ ok: true });
});

ranked.put("/ranked/routes", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const hook = await c.env.DB.prepare("SELECT value FROM app_state WHERE key = 'ranked_webhook'").first<{ value: string }>();
  const err = await saveRoute(c, "ranked", 0, "Ranked", hook?.value ?? null, "/ranked");
  if (err) return err;
  const routes = await c.env.DB.prepare("SELECT value FROM app_state WHERE key = 'ranked_routes'").first<{ value: string }>();
  return c.json({ webhook: alertSummary("ranked", hook?.value ?? null, routes?.value) });
});
