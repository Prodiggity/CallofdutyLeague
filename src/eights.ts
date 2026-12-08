import { Hono } from "hono";
import type { Context } from "hono";
import { REQUIRE_ACTIVISION_ID, bannedMessage, isBanned, verificationProblem } from "./auth";
import { alertSummary, parentType, parseWebhook, pickChannel, saveRoute, sendWebhook, webhookSummary } from "./discord";
import type { EightsAlertType } from "./discord";
import { can, notifyStaff } from "./perms";
import { PER_PAGE } from "./profiles";
import { checkMany } from "./achievements";
import { MODE_NAMES, SIDES, applyVeto, buildVeto, vetoState, type Veto } from "./veto";
import type { AppEnv, Env, User } from "./types";
import { fail, readJson } from "./util";

// 8s: pickup games, kept apart from leagues, tournaments, the main profile record and Rankings.
//
// 1. Players join one site-wide queue (logged in, Activision ID, not banned, no 8s cooldown).
// 2. When 8 are in, it "pops": a match is made and all 8 get a site notification (and so a Discord
//    DM from the bot, for linked players), plus a post in the 8s Discord channel if staff added one.
// 3. Everyone has READY_MS to ready up. Anyone who misses it (or declines) gets a dodge penalty; the
//    others go back to the front of the queue.
// 4. Once all 8 are ready, the site splits them into the two 4-player teams whose average 8s rating
//    is closest (auto-balanced; no captain draft), draws Team A and B at random, and picks a random
//    player to host the private match. Teams do the CDL map veto (any player on the team can make
//    their team's choice), then play.
// 5. Any player reports the map scores; anyone on the other team confirms them. A different score is
//    a dispute for staff who run 8s. An unanswered report is confirmed by itself after CONFIRM_MS.
// 6. Ratings (Elo by team average) move when the result is final, and feed the 8s leaderboard. A sweep
//    moves ratings 25% more and a series that goes the distance 25% less (marginFactor).
//
// Penalties: missing/declining a ready check (dodge), leaving a match, or being voted a no-show by 3
// other players in the match. Each gives a queue cooldown that grows with repeats in 7 days; leaving
// and no-shows also cost rating. Staff with the "eights" permission can clear a penalty.
//
// The site has no live updates, so pages poll /api/8s/state and the match page every few seconds,
// and each poll (plus the one-minute cron) moves things along via sweepEights().

export const eights = new Hono<AppEnv>();

export const QUEUE_SIZE = 8;
const TEAM_SIZE = 4;
/** How long a queue spot lasts before the player has to press "Stay in queue". */
export const QUEUE_MS = 60 * 60_000;
/** Time to ready up after the queue pops. */
export const READY_MS = 5 * 60_000;
/** An unanswered score report is confirmed by itself after this long. */
export const CONFIRM_MS = 30 * 60_000;
/** A no-show vote can be cast this long after the teams were set (time to get into the lobby). */
export const NOSHOW_AFTER_MS = 10 * 60_000;
export const NOSHOW_VOTES = 3;
/** A match with no score reported this long after the teams were set is cancelled (no rating change). */
export const STALE_MS = 4 * 60 * 60_000;
export const START_RATING = 1000;
/** Rating lost for leaving a match or being voted a no-show. */
export const ABANDON_RATING_LOSS = 25;
/** Queue cooldowns for the 1st, 2nd, 3rd and 4th+ penalty in 7 days. */
export const COOLDOWNS_MS = [10 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 24 * 60 * 60_000];
const PENALTY_WINDOW_MS = 7 * 24 * 60 * 60_000;
export const BEST_OFS = [3, 5];
const MAX_CHAT = 500;

type Side = "A" | "B";
interface Settings {
  open: boolean;
  best_of: number;
}
interface MatchRow {
  id: number;
  status: "ready_check" | "playing" | "completed" | "cancelled";
  best_of: number;
  created_at: number;
  ready_deadline: number;
  started_at: number | null;
  finished_at: number | null;
  host_id: number | null;
  veto: string | null;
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
  queue_joined_at: number;
  ready_at: number | null;
  side: Side | null;
  rating_before: number | null;
  rating_change: number | null;
}

const link = (id: number) => `/8s-match?id=${id}`;
const toWin = (bestOf: number) => Math.floor(bestOf / 2) + 1;

// ---- Settings ----

export async function getSettings(db: D1Database): Promise<Settings> {
  const row = await db.prepare("SELECT value FROM app_state WHERE key = 'eights_settings'").first<{ value: string }>();
  let s: Partial<Settings> = {};
  try { s = JSON.parse(row?.value ?? "{}"); } catch { /* bad value: defaults */ }
  return { open: s.open !== false, best_of: BEST_OFS.includes(Number(s.best_of)) ? Number(s.best_of) : 3 };
}

const canRun = (user: User | null) => can(user, "eights");

// ---- Small helpers ----

function notifyMany(db: D1Database, userIds: number[], message: string, href: string, now: number) {
  return userIds.map((id) => db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)").bind(id, message, href, now));
}

/** Post in the 8s Discord channel, if staff added one. mention = @ the match's linked players. */
function channelPost(db: D1Database, type: EightsAlertType, matchId: number, message: string, mention: boolean) {
  return db
    .prepare(
      `INSERT INTO discord_outbox (kind, target_id, event_id, message, link, mention, alert_type, created_at)
       SELECT 'eights', 0, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM app_state WHERE key = 'eights_webhook')
          AND COALESCE((SELECT json_extract(value, '$.' || ?) FROM app_state WHERE key = 'eights_routes'), '') != 'off'
          AND COALESCE((SELECT json_extract(value, '$.' || ?) FROM app_state WHERE key = 'eights_routes'), '') != 'off'`,
    )
    .bind(matchId, message, link(matchId), mention ? 1 : 0, type, Date.now(), parentType(type), type);
}

async function matchPlayers(db: D1Database, matchId: number) {
  return (await db.prepare("SELECT user_id, queue_joined_at, ready_at, side, rating_before, rating_change FROM eights_match_players WHERE match_id = ?")
    .bind(matchId).all<PlayerRow>()).results;
}

async function names(db: D1Database, ids: number[]) {
  if (!ids.length) return new Map<number, string>();
  const r = await db.prepare("SELECT id, username FROM users WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all<{ id: number; username: string }>();
  return new Map(r.results.map((x) => [x.id, x.username]));
}

/** Why this player can't join the queue right now, or null. */
async function queueProblem(c: Context<AppEnv>, user: User, settings: Settings): Promise<string | null> {
  if (!settings.open) return "The 8s queue is closed right now.";
  if (isBanned(user.banned_until)) return bannedMessage(user).replace("leagues and tournaments", "8s, leagues and tournaments");
  if (REQUIRE_ACTIVISION_ID && !user.activision_id) return "Add your Activision ID in Settings (Game IDs) before you queue for 8s.";
  const unverified = verificationProblem(c.env, user);
  if (unverified) return unverified;
  const p = await c.env.DB.prepare("SELECT cooldown_until, cooldown_reason FROM eights_players WHERE user_id = ?").bind(user.id)
    .first<{ cooldown_until: number | null; cooldown_reason: string | null }>();
  if (p?.cooldown_until && p.cooldown_until > Date.now())
    return `You're on an 8s queue cooldown: ${(p.cooldown_reason || "8s penalty").replace(/^./, (x) => x.toLowerCase())}.`;
  return null;
}

async function activeMatchOf(db: D1Database, userId: number) {
  return db
    .prepare(
      `SELECT m.id, m.status FROM eights_matches m JOIN eights_match_players p ON p.match_id = m.id
        WHERE p.user_id = ? AND m.status IN ('ready_check', 'playing') ORDER BY m.id DESC LIMIT 1`,
    )
    .bind(userId)
    .first<{ id: number; status: string }>();
}

// ---- Team balancing ----

/**
 * Splits 8 players into two teams of 4 with the closest total rating (all 35 splits are tried).
 * Ties are broken at random, and which team is A is random too.
 */
export function balanceTeams(players: { id: number; rating: number }[], rand = Math.random): { A: number[]; B: number[] } {
  const n = players.length;
  let best: number[] = [];
  let bestDiff = Infinity;
  const total = players.reduce((s, p) => s + p.rating, 0);
  for (let mask = 0; mask < 1 << n; mask++) {
    if (!(mask & 1)) continue; // player 0 is always on the first team, so each split is counted once
    let bits = 0;
    let sum = 0;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) { bits++; sum += players[i].rating; }
    if (bits !== n / 2) continue;
    const diff = Math.abs(total - 2 * sum);
    if (diff < bestDiff) { bestDiff = diff; best = [mask]; }
    else if (diff === bestDiff) best.push(mask);
  }
  const mask = best[Math.floor(rand() * best.length)];
  const one = players.filter((_, i) => mask & (1 << i)).map((p) => p.id);
  const two = players.filter((_, i) => !(mask & (1 << i))).map((p) => p.id);
  return rand() < 0.5 ? { A: one, B: two } : { A: two, B: one };
}

// ---- Ratings ----

/** How much the map count scales a rating change: a sweep (2-0, 3-0) moves it more, a series that goes the distance (2-1, 3-2) less. */
export const SWEEP_FACTOR = 1.25;
export const CLOSE_FACTOR = 0.75;
export function marginFactor(mapsWinner: number, mapsLoser: number, bestOf: number) {
  if (mapsLoser === 0) return SWEEP_FACTOR;
  if (mapsWinner + mapsLoser === bestOf) return CLOSE_FACTOR;
  return 1; // e.g. 3-1 in a best of 5
}

/**
 * Elo change for one player: K is bigger for a player's first 10 games so new players settle faster,
 * and the map count scales it (see marginFactor).
 */
export function ratingChange(myAvg: number, theirAvg: number, won: boolean, gamesPlayed: number, factor = 1) {
  const expected = 1 / (1 + 10 ** ((theirAvg - myAvg) / 400));
  const k = gamesPlayed < 10 ? 40 : 24;
  const d = Math.round(k * factor * ((won ? 1 : 0) - expected));
  return won ? Math.max(1, d) : Math.min(-1, d);
}

/** Checks map scores ([[A, B], ...]) for a best-of series. Returns the scores or an error message. */
export function checkMaps(raw: unknown, bestOf: number): [number, number][] | string {
  if (!Array.isArray(raw) || !raw.length) return "Enter the score for each map played.";
  const need = toWin(bestOf);
  const maps: [number, number][] = [];
  let a = 0;
  let b = 0;
  for (const pair of raw) {
    if (a === need || b === need) return "Only enter maps up to the one that decided the series.";
    if (!Array.isArray(pair) || pair.length !== 2) return "Enter both teams' score for each map.";
    const [x, y] = pair.map(Number);
    if (![x, y].every((v) => Number.isInteger(v) && v >= 0 && v <= 9999)) return "Map scores must be whole numbers from 0 to 9999.";
    if (x === y) return "A map can't end in a tie.";
    if (x > y) a++; else b++;
    maps.push([x, y]);
  }
  if (a !== need && b !== need) return `A best of ${bestOf} ends when a team wins ${need} maps. Enter every map played.`;
  return maps;
}

// ---- Penalties ----

async function penalize(db: D1Database, userId: number, kind: "dodge" | "left" | "noshow", matchId: number, now: number, declined = false) {
  const recent = await db
    .prepare("SELECT COUNT(*) AS n FROM eights_penalties WHERE user_id = ? AND created_at > ? AND cleared_at IS NULL")
    .bind(userId, now - PENALTY_WINDOW_MS)
    .first<{ n: number }>();
  const nth = (recent?.n ?? 0) + 1;
  const length = COOLDOWNS_MS[Math.min(nth, COOLDOWNS_MS.length) - 1];
  const until = now + length;
  const loss = kind === "dodge" ? 0 : ABANDON_RATING_LOSS;
  const what = kind === "dodge" ? (declined ? "declined an 8s ready check" : "missed an 8s ready check") : kind === "left" ? "left an 8s match" : "voted a no-show in an 8s match";
  const mins = length >= 3_600_000 ? `${length / 3_600_000} hour${length === 3_600_000 ? "" : "s"}` : `${length / 60_000} minutes`;
  return [
    db.prepare("INSERT OR IGNORE INTO eights_players (user_id) VALUES (?)").bind(userId),
    db.prepare("INSERT INTO eights_penalties (user_id, kind, match_id, cooldown_until, rating_loss, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(userId, kind, matchId, until, loss, now),
    db.prepare(
      `UPDATE eights_players SET cooldown_until = MAX(COALESCE(cooldown_until, 0), ?), cooldown_reason = ?, rating = rating - ?,
              dodges = dodges + ?, abandons = abandons + ? WHERE user_id = ?`,
    ).bind(until, `${what[0].toUpperCase()}${what.slice(1)}`, loss, kind === "dodge" ? 1 : 0, kind === "dodge" ? 0 : 1, userId),
    db.prepare("DELETE FROM eights_queue WHERE user_id = ?").bind(userId),
    ...notifyMany(db, [userId],
      `8s penalty: you ${what} (penalty ${nth} in 7 days). You can't queue for ${mins}${loss ? ` and lost ${loss} 8s rating` : ""}.`, link(matchId), now),
  ];
}

// ---- The queue popping ----

/** Makes a match from the first 8 in the queue, if there are 8. Safe to call at any time. */
export async function tryPop(db: D1Database, now = Date.now()) {
  const settings = await getSettings(db);
  if (!settings.open) return null;
  const first = await db.prepare("SELECT user_id, joined_at, expires_at FROM eights_queue WHERE expires_at > ? ORDER BY joined_at, user_id LIMIT ?")
    .bind(now, QUEUE_SIZE).all<{ user_id: number; joined_at: number; expires_at: number }>();
  if (first.results.length < QUEUE_SIZE) return null;
  // Claim them: only one request gets all 8 rows. If another request took some, put ours back.
  const taken = await db.prepare("DELETE FROM eights_queue WHERE user_id IN (SELECT value FROM json_each(?)) RETURNING user_id, joined_at, expires_at")
    .bind(JSON.stringify(first.results.map((r) => r.user_id))).all<{ user_id: number; joined_at: number; expires_at: number }>();
  if (taken.results.length < QUEUE_SIZE) {
    if (taken.results.length)
      await db.batch(taken.results.map((r) => db.prepare("INSERT OR IGNORE INTO eights_queue (user_id, joined_at, expires_at) VALUES (?, ?, ?)").bind(r.user_id, r.joined_at, r.expires_at)));
    return null;
  }
  const match = await db.prepare("INSERT INTO eights_matches (best_of, created_at, ready_deadline) VALUES (?, ?, ?) RETURNING id")
    .bind(settings.best_of, now, now + READY_MS).first<{ id: number }>();
  const id = match!.id;
  const ids = taken.results.map((r) => r.user_id);
  await db.batch([
    ...taken.results.map((r) => db.prepare("INSERT INTO eights_match_players (match_id, user_id, queue_joined_at) VALUES (?, ?, ?)").bind(id, r.user_id, r.joined_at)),
    ...notifyMany(db, ids, `Your 8s queue popped! Ready up within ${READY_MS / 60_000} minutes or you'll get a dodge penalty.`, link(id), now),
    channelPost(db, "pops", id, `**8s queue popped** (match #${id}, best of ${settings.best_of}). Ready up on the site within ${READY_MS / 60_000} minutes!`, true),
  ]);
  return id;
}

/** A ready check that failed: penalize who didn't ready (or who declined), send the rest back to the front of the queue. */
async function failReadyCheck(db: D1Database, matchId: number, now: number, declinedBy: number | null) {
  const claim = await db.prepare("UPDATE eights_matches SET status = 'cancelled', finished_at = ?, cancel_reason = ? WHERE id = ? AND status = 'ready_check'")
    .bind(now, declinedBy ? "A player declined the ready check." : "Not everyone readied up in time.", matchId).run();
  if (!claim.meta.changes) return;
  const players = await matchPlayers(db, matchId);
  const out = declinedBy ? players.filter((p) => p.user_id === declinedBy) : players.filter((p) => !p.ready_at);
  const back = players.filter((p) => !out.some((o) => o.user_id === p.user_id));
  const who = await names(db, out.map((p) => p.user_id));
  const list = [...who.values()].join(", ");
  const stmts: D1PreparedStatement[] = [];
  for (const p of out) stmts.push(...(await penalize(db, p.user_id, "dodge", matchId, now, !!declinedBy)));
  stmts.push(
    ...back.map((p) => db.prepare("INSERT OR IGNORE INTO eights_queue (user_id, joined_at, expires_at) VALUES (?, ?, ?)").bind(p.user_id, p.queue_joined_at, now + QUEUE_MS)),
    ...notifyMany(db, back.map((p) => p.user_id),
      `8s match cancelled: ${list} ${declinedBy ? "declined" : `didn't ready up`}. You're back at the front of the queue.`, "/8s", now),
  );
  await db.batch(stmts);
}

/** All 8 are ready: make the teams, pick the host and set up the veto. */
async function startMatch(db: D1Database, matchId: number, now: number) {
  const claim = await db
    .prepare(
      `UPDATE eights_matches SET status = 'playing', started_at = ?1 WHERE id = ?2 AND status = 'ready_check'
          AND (SELECT COUNT(*) FROM eights_match_players WHERE match_id = ?2 AND ready_at IS NOT NULL) = ?3`,
    )
    .bind(now, matchId, QUEUE_SIZE).run();
  if (!claim.meta.changes) return;
  const m = (await db.prepare("SELECT best_of FROM eights_matches WHERE id = ?").bind(matchId).first<{ best_of: number }>())!;
  const ratings = (await db
    .prepare(
      `SELECT p.user_id AS id, COALESCE(e.rating, ?) AS rating, u.username FROM eights_match_players p
         JOIN users u ON u.id = p.user_id LEFT JOIN eights_players e ON e.user_id = p.user_id WHERE p.match_id = ?`,
    )
    .bind(START_RATING, matchId).all<{ id: number; rating: number; username: string }>()).results;
  const teams = balanceTeams(ratings);
  const host = ratings[Math.floor(Math.random() * ratings.length)].id;
  const rules = await db.prepare("SELECT content FROM site_rules WHERE id = 1").first<{ content: string }>();
  const veto = buildVeto(rules?.content ?? "", m.best_of, "all");
  const byId = new Map(ratings.map((r) => [r.id, r]));
  const avg = (ids: number[]) => Math.round(ids.reduce((s, id) => s + byId.get(id)!.rating, 0) / ids.length);
  const roster = (ids: number[]) => ids.map((id) => byId.get(id)!.username).join(", ");
  const sideOf = (id: number): Side => (teams.A.includes(id) ? "A" : "B");
  await db.batch([
    db.prepare("UPDATE eights_matches SET host_id = ?, veto = ? WHERE id = ?").bind(host, veto ? JSON.stringify(veto) : null, matchId),
    ...ratings.map((r) => db.prepare("UPDATE eights_match_players SET side = ?, rating_before = ? WHERE match_id = ? AND user_id = ?").bind(sideOf(r.id), r.rating, matchId, r.id)),
    ...ratings.map((r) => db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
      .bind(r.id, `8s teams are set: you're on Team ${sideOf(r.id)}. ${r.id === host ? "You're hosting the private match." : `${byId.get(host)!.username} is hosting.`} Do the map veto on the match page.`, link(matchId), now)),
    channelPost(db, "matches", matchId, `**8s match #${matchId}** is on.\n**Team A** (avg ${avg(teams.A)}): ${roster(teams.A)}\n**Team B** (avg ${avg(teams.B)}): ${roster(teams.B)}\nHost: ${byId.get(host)!.username}`, false),
  ]);
}

/** Makes a result final and moves everyone's 8s rating. by = who settled it (staff), or null. */
async function finalize(db: D1Database, matchId: number, maps: [number, number][], now: number, settledBy: number | null) {
  const a = maps.filter(([x, y]) => x > y).length;
  const b = maps.length - a;
  const winner: Side = a > b ? "A" : "B";
  const claim = await db
    .prepare(
      `UPDATE eights_matches SET status = 'completed', finished_at = ?, score_a = ?, score_b = ?, winner = ?, map_scores = ?, disputed = 0, settled_by = ?
        WHERE id = ? AND status = 'playing'`,
    )
    .bind(now, a, b, winner, JSON.stringify(maps), settledBy, matchId).run();
  if (!claim.meta.changes) return;
  const players = (await db
    .prepare(
      `SELECT p.user_id, p.side, COALESCE(p.rating_before, ?) AS rating_before, COALESCE(e.wins + e.losses, 0) AS games
         FROM eights_match_players p LEFT JOIN eights_players e ON e.user_id = p.user_id WHERE p.match_id = ?`,
    )
    .bind(START_RATING, matchId).all<{ user_id: number; side: Side; rating_before: number; games: number }>()).results;
  const avg = (s: Side) => {
    const t = players.filter((p) => p.side === s);
    return t.reduce((sum, p) => sum + p.rating_before, 0) / Math.max(1, t.length);
  };
  const bestOf = (await db.prepare("SELECT best_of FROM eights_matches WHERE id = ?").bind(matchId).first<{ best_of: number }>())?.best_of ?? 3;
  const margin = marginFactor(Math.max(a, b), Math.min(a, b), bestOf);
  const stmts: D1PreparedStatement[] = [];
  for (const p of players) {
    const won = p.side === winner;
    const mine = p.side === "A" ? a : b;
    const theirs = p.side === "A" ? b : a;
    const mapsWon = maps.filter(([x, y]) => (p.side === "A" ? x > y : y > x)).length;
    const d = ratingChange(avg(p.side), avg(p.side === "A" ? "B" : "A"), won, p.games, margin);
    stmts.push(
      db.prepare("INSERT OR IGNORE INTO eights_players (user_id) VALUES (?)").bind(p.user_id),
      db.prepare(
        `UPDATE eights_players SET rating = rating + ?, wins = wins + ?, losses = losses + ?, maps_won = maps_won + ?, maps_lost = maps_lost + ?, last_played_at = ?
          WHERE user_id = ?`,
      ).bind(d, won ? 1 : 0, won ? 0 : 1, mapsWon, maps.length - mapsWon, now, p.user_id),
      db.prepare("UPDATE eights_match_players SET rating_change = ? WHERE match_id = ? AND user_id = ?").bind(d, matchId, p.user_id),
      db.prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
        .bind(p.user_id, `8s match #${matchId} final: ${won ? "you won" : "you lost"} ${mine}-${theirs}. 8s rating ${d > 0 ? "+" : ""}${d}.`, link(matchId), now),
    );
  }
  stmts.push(channelPost(db, "results_finals", matchId, `**8s match #${matchId}** final: Team ${winner} wins ${Math.max(a, b)}-${Math.min(a, b)}.`, false));
  await db.batch(stmts);
  // 8s achievements (wins, streaks, rating).
  await checkMany(db, players.map((p) => p.user_id));
}

async function cancelMatch(db: D1Database, matchId: number, reason: string, now: number, by: number | null, notifyIds: number[]) {
  const claim = await db
    .prepare("UPDATE eights_matches SET status = 'cancelled', finished_at = ?, cancel_reason = ?, settled_by = ? WHERE id = ? AND status IN ('ready_check', 'playing')")
    .bind(now, reason, by, matchId).run();
  if (!claim.meta.changes) return false;
  if (notifyIds.length) await db.batch(notifyMany(db, notifyIds, `8s match #${matchId} was cancelled: ${reason} No rating change. Join the queue again when you're ready.`, link(matchId), now));
  return true;
}

/**
 * Moves everything along: drops expired queue spots, ends failed ready checks, confirms reports
 * nobody answered, cancels matches nobody reported, and pops the queue. Called by page polls and the cron.
 */
export async function sweepEights(db: D1Database, now = Date.now()) {
  await db.prepare(
    `DELETE FROM eights_queue WHERE expires_at <= ?1 OR user_id IN (
       SELECT id FROM users WHERE banned_until > ?1 UNION SELECT user_id FROM eights_players WHERE cooldown_until > ?1)`,
  ).bind(now).run();
  const due = (await db
    .prepare(
      `SELECT id, status, report_maps, best_of, (SELECT COUNT(*) FROM eights_match_players p WHERE p.match_id = m.id AND p.ready_at IS NOT NULL) AS ready
         FROM eights_matches m
        WHERE (status = 'ready_check' AND ready_deadline <= ?1)
           OR (status = 'playing' AND report_at IS NOT NULL AND disputed = 0 AND report_at <= ?2)
           OR (status = 'playing' AND report_at IS NULL AND started_at <= ?3)
        LIMIT 20`,
    )
    .bind(now, now - CONFIRM_MS, now - STALE_MS)
    .all<{ id: number; status: string; report_maps: string | null; best_of: number; ready: number }>()).results;
  for (const m of due) {
    if (m.status === "ready_check") {
      if (m.ready >= QUEUE_SIZE) await startMatch(db, m.id, now);
      else await failReadyCheck(db, m.id, now, null);
    } else if (m.report_maps) await finalize(db, m.id, JSON.parse(m.report_maps), now, null);
    else {
      const ids = (await matchPlayers(db, m.id)).map((p) => p.user_id);
      await cancelMatch(db, m.id, `no score was reported within ${STALE_MS / 3_600_000} hours.`, now, null, ids);
    }
  }
  await tryPop(db, now);
}

/** For the cron in index.ts. */
export async function eightsTick(env: Env) {
  await sweepEights(env.DB);
}

// ---- Routes: queue ----

function needUser(c: Context<AppEnv>) {
  const user = c.get("user");
  return user ?? null;
}

eights.get("/8s/state", async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  await sweepEights(db, now);
  const user = c.get("user");
  const settings = await getSettings(db);
  const queue = (await db
    .prepare(
      `SELECT q.user_id AS id, u.username, u.avatar_at, COALESCE(e.rating, ?) AS rating, q.joined_at, q.expires_at
         FROM eights_queue q JOIN users u ON u.id = q.user_id LEFT JOIN eights_players e ON e.user_id = q.user_id
        WHERE q.expires_at > ? ORDER BY q.joined_at, q.user_id`,
    )
    .bind(START_RATING, now).all<{ id: number; username: string; avatar_at: number | null; rating: number; joined_at: number; expires_at: number }>()).results;
  const live = (await db
    .prepare(
      `SELECT m.id, m.status, m.best_of, m.created_at, m.started_at, m.report_at, m.disputed,
              (SELECT ROUND(AVG(COALESCE(p.rating_before, ?))) FROM eights_match_players p WHERE p.match_id = m.id) AS avg_rating
         FROM eights_matches m WHERE m.status IN ('ready_check', 'playing') ORDER BY m.id DESC LIMIT 20`,
    )
    .bind(START_RATING).all()).results;
  const recent = (await db
    .prepare(
      `SELECT id, status, best_of, score_a, score_b, winner, finished_at, cancel_reason FROM eights_matches
        WHERE status IN ('completed', 'cancelled') ORDER BY finished_at DESC, id DESC LIMIT 20`,
    ).all()).results;
  let me = null;
  if (user) {
    const mine = queue.find((q) => q.id === user.id);
    const stats = await db.prepare("SELECT rating, wins, losses, cooldown_until, cooldown_reason FROM eights_players WHERE user_id = ?").bind(user.id)
      .first<{ rating: number; wins: number; losses: number; cooldown_until: number | null; cooldown_reason: string | null }>();
    const active = await activeMatchOf(db, user.id);
    me = {
      in_queue: !!mine,
      position: mine ? queue.indexOf(mine) + 1 : null,
      expires_at: mine?.expires_at ?? null,
      rating: stats?.rating ?? START_RATING,
      wins: stats?.wins ?? 0,
      losses: stats?.losses ?? 0,
      cooldown_until: stats?.cooldown_until && stats.cooldown_until > now ? stats.cooldown_until : null,
      cooldown_reason: stats?.cooldown_reason ?? null,
      problem: active ? null : await queueProblem(c, user, settings),
      active_match: active,
    };
  }
  return c.json({
    settings,
    queue,
    size: QUEUE_SIZE,
    me,
    live,
    recent,
    can_manage: canRun(user),
    server_time: now,
    rules: { queue_ms: QUEUE_MS, ready_ms: READY_MS, confirm_ms: CONFIRM_MS, noshow_after_ms: NOSHOW_AFTER_MS, noshow_votes: NOSHOW_VOTES,
      stale_ms: STALE_MS, abandon_loss: ABANDON_RATING_LOSS, cooldowns_ms: COOLDOWNS_MS, start_rating: START_RATING, sweep_factor: SWEEP_FACTOR, close_factor: CLOSE_FACTOR },
  });
});

eights.post("/8s/queue", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const db = c.env.DB;
  const now = Date.now();
  const active = await activeMatchOf(db, user.id);
  if (active) return fail(c, 409, "You're already in an 8s match. Finish it first.");
  const problem = await queueProblem(c, user, await getSettings(db));
  if (problem) return fail(c, 403, problem);
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO eights_players (user_id) VALUES (?)").bind(user.id),
    // Joining again only refreshes the time limit; your place in line stays.
    db.prepare("INSERT INTO eights_queue (user_id, joined_at, expires_at) VALUES (?1, ?2, ?3) ON CONFLICT (user_id) DO UPDATE SET expires_at = ?3")
      .bind(user.id, now, now + QUEUE_MS),
  ]);
  const popped = await tryPop(db, now);
  const mineNow = popped ? await activeMatchOf(db, user.id) : null;
  return c.json({ ok: true, match_id: mineNow?.id ?? null });
});

eights.delete("/8s/queue", async (c) => {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  await c.env.DB.prepare("DELETE FROM eights_queue WHERE user_id = ?").bind(user.id).run();
  return c.json({ ok: true });
});

// ---- Routes: leaderboard and profiles ----

eights.get("/8s/leaderboard", async (c) => {
  const db = c.env.DB;
  const rows = (await db
    .prepare(
      `SELECT u.id, u.username, u.avatar_at, e.rating, e.wins, e.losses, e.maps_won, e.maps_lost, e.last_played_at
         FROM eights_players e JOIN users u ON u.id = e.user_id
        WHERE e.wins + e.losses > 0 AND (u.banned_until IS NULL OR u.banned_until <= ?)
        ORDER BY e.rating DESC, e.wins DESC, u.username LIMIT 100`,
    )
    .bind(Date.now()).all()).results;
  return c.json({ players: rows });
});

eights.get("/8s/players/:username", async (c) => {
  const db = c.env.DB;
  const u = await db.prepare("SELECT id FROM users WHERE username = ?").bind(c.req.param("username")).first<{ id: number }>();
  if (!u) return fail(c, 404, "Player not found.");
  const p = await db.prepare("SELECT rating, wins, losses, maps_won, maps_lost FROM eights_players WHERE user_id = ? AND wins + losses > 0").bind(u.id)
    .first<{ rating: number; wins: number; losses: number; maps_won: number; maps_lost: number }>();
  if (!p) return c.json({ player: null, recent: [] });
  const rank = await db
    .prepare(
      `SELECT COUNT(*) + 1 AS n FROM eights_players e JOIN users x ON x.id = e.user_id
        WHERE e.wins + e.losses > 0 AND (x.banned_until IS NULL OR x.banned_until <= ?) AND e.rating > ?`,
    )
    .bind(Date.now(), p.rating).first<{ n: number }>();
  // Paged: ?per=5|10|25|50 (default 5) and ?page=1, 2, ...
  const per = PER_PAGE.includes(Number(c.req.query("per"))) ? Number(c.req.query("per")) : PER_PAGE[0];
  const page = Math.max(1, Math.floor(Number(c.req.query("page")) || 1));
  const recent = (await db
    .prepare(
      `SELECT m.id, m.score_a, m.score_b, m.winner, m.finished_at, p.side, p.rating_change FROM eights_match_players p
         JOIN eights_matches m ON m.id = p.match_id WHERE p.user_id = ? AND m.status = 'completed' ORDER BY m.finished_at DESC, m.id DESC LIMIT ? OFFSET ?`,
    )
    .bind(u.id, per, (page - 1) * per).all<{ id: number; score_a: number; score_b: number; winner: Side; finished_at: number; side: Side; rating_change: number | null }>()).results;
  return c.json({
    player: { ...p, rank: rank?.n ?? null },
    total: p.wins + p.losses,
    recent: recent.map((m) => ({
      id: m.id, won: m.side === m.winner, at: m.finished_at, rating_change: m.rating_change,
      score: m.side === "A" ? `${m.score_a}-${m.score_b}` : `${m.score_b}-${m.score_a}`,
    })),
  });
});

// ---- Routes: one match ----

async function loadMatch(c: Context<AppEnv>) {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return null;
  return c.env.DB.prepare("SELECT * FROM eights_matches WHERE id = ?").bind(id).first<MatchRow>();
}

eights.get("/8s/matches/:id{[0-9]+}", async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  await sweepEights(db, now);
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "8s match not found.");
  const user = c.get("user");
  const players = (await db
    .prepare(
      `SELECT p.user_id AS id, u.username, u.ign, u.avatar_at, p.side, p.ready_at, p.rating_change,
              COALESCE(p.rating_before, e.rating, ?) AS rating
         FROM eights_match_players p JOIN users u ON u.id = p.user_id LEFT JOIN eights_players e ON e.user_id = p.user_id
        WHERE p.match_id = ? ORDER BY rating DESC, u.username`,
    )
    .bind(START_RATING, m.id).all<{ id: number; username: string; ign: string | null; avatar_at: number | null; side: Side | null; ready_at: number | null; rating_change: number | null; rating: number }>()).results;
  const votes = (await db.prepare("SELECT accused_id, voter_id FROM eights_noshow_votes WHERE match_id = ?").bind(m.id).all<{ accused_id: number; voter_id: number }>()).results;
  const me = user ? players.find((p) => p.id === user.id) : undefined;
  const veto = m.veto ? (JSON.parse(m.veto) as Veto) : null;
  const staff = canRun(user);
  return c.json({
    match: {
      id: m.id, status: m.status, best_of: m.best_of, to_win: toWin(m.best_of), created_at: m.created_at, ready_deadline: m.ready_deadline,
      started_at: m.started_at, finished_at: m.finished_at, host_id: m.host_id, score_a: m.score_a, score_b: m.score_b, winner: m.winner,
      map_scores: m.map_scores ? JSON.parse(m.map_scores) : null, report_side: m.report_side, report_by: m.report_by, report_at: m.report_at,
      report_maps: m.report_maps ? JSON.parse(m.report_maps) : null, counter_maps: m.counter_maps ? JSON.parse(m.counter_maps) : null,
      disputed: !!m.disputed, cancel_reason: m.cancel_reason,
    },
    players: players.map((p) => ({
      id: p.id, username: p.username, ign: p.ign, avatar_at: p.avatar_at, side: p.side, ready: !!p.ready_at, rating: p.rating,
      rating_change: p.rating_change, noshow_votes: votes.filter((v) => v.accused_id === p.id).length,
    })),
    veto: veto ? { ...veto, state: vetoState(veto) } : null,
    sides: SIDES,
    mode_names: MODE_NAMES,
    viewer: {
      logged_in: !!user,
      id: user?.id ?? null,
      in_match: !!me,
      side: me?.side ?? null,
      ready: !!me?.ready_at,
      banned: !!user && isBanned(user.banned_until),
      can_manage: staff,
      can_chat: !!me || staff,
      my_votes: user ? votes.filter((v) => v.voter_id === user.id).map((v) => v.accused_id) : [],
    },
    rules: { confirm_ms: CONFIRM_MS, noshow_after_ms: NOSHOW_AFTER_MS, noshow_votes: NOSHOW_VOTES, abandon_loss: ABANDON_RATING_LOSS, stale_ms: STALE_MS },
    server_time: now,
  });
});

/** Loads the match and the viewer's place in it. Returns an error Response when they aren't in it. */
async function inMatch(c: Context<AppEnv>, statuses: MatchRow["status"][]) {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "8s match not found.");
  const p = await c.env.DB.prepare("SELECT user_id, queue_joined_at, ready_at, side, rating_before, rating_change FROM eights_match_players WHERE match_id = ? AND user_id = ?")
    .bind(m.id, user.id).first<PlayerRow>();
  if (!p) return fail(c, 403, "Only the 8 players in this match can do that.");
  if (!statuses.includes(m.status)) return fail(c, 409, m.status === "completed" ? "This match is finished." : m.status === "cancelled" ? "This match was cancelled." : "That can't be done at this stage of the match.");
  return { user, m, p };
}

eights.post("/8s/matches/:id{[0-9]+}/ready", async (c) => {
  const r = await inMatch(c, ["ready_check"]);
  if (r instanceof Response) return r;
  const now = Date.now();
  if (r.m.ready_deadline <= now) {
    await sweepEights(c.env.DB, now);
    return fail(c, 409, "The ready check is over.");
  }
  if (isBanned(r.user.banned_until)) return fail(c, 403, bannedMessage(r.user));
  await c.env.DB.prepare("UPDATE eights_match_players SET ready_at = COALESCE(ready_at, ?) WHERE match_id = ? AND user_id = ?").bind(now, r.m.id, r.user.id).run();
  await startMatch(c.env.DB, r.m.id, now);
  return c.json({ ok: true });
});

eights.post("/8s/matches/:id{[0-9]+}/decline", async (c) => {
  const r = await inMatch(c, ["ready_check"]);
  if (r instanceof Response) return r;
  await failReadyCheck(c.env.DB, r.m.id, Date.now(), r.user.id);
  await tryPop(c.env.DB);
  return c.json({ ok: true });
});

// Any player can take over hosting the private match (e.g. the picked host can't).
eights.post("/8s/matches/:id{[0-9]+}/host", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  const db = c.env.DB;
  await db.prepare("UPDATE eights_matches SET host_id = ? WHERE id = ?").bind(r.user.id, r.m.id).run();
  const others = (await matchPlayers(db, r.m.id)).map((p) => p.user_id).filter((id) => id !== r.user.id);
  await db.batch(notifyMany(db, others, `${r.user.username} is hosting 8s match #${r.m.id} now.`, link(r.m.id), Date.now()));
  return c.json({ ok: true });
});

eights.post("/8s/matches/:id{[0-9]+}/veto", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  if (!r.m.veto) return fail(c, 409, "This match has no automatic veto. Agree on maps in the match chat.");
  if (r.m.report_side) return fail(c, 409, "Scores have been reported, so the veto is closed.");
  const veto = JSON.parse(r.m.veto) as Veto;
  const next = vetoState(veto).next;
  if (!next) return fail(c, 409, "The map veto is already finished.");
  if (next.team !== r.p.side) return fail(c, 403, `It's Team ${next.team}'s turn.`);
  const body = await readJson(c);
  const err = applyVeto(veto, typeof body.value === "string" ? body.value : null, r.user.id, Date.now());
  if (err) return fail(c, 400, err);
  // Only save if nobody else made this choice first.
  const saved = await c.env.DB.prepare("UPDATE eights_matches SET veto = ? WHERE id = ? AND veto = ?").bind(JSON.stringify(veto), r.m.id, r.m.veto).run();
  if (!saved.meta.changes) return fail(c, 409, "Someone on your team just made that choice. The page will refresh.");
  return c.json({ ok: true });
});

// Report map scores (Team A's score first in each pair). If the other team already reported, this
// confirms it when the scores match and opens a dispute when they don't.
eights.post("/8s/matches/:id{[0-9]+}/report", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  const db = c.env.DB;
  const now = Date.now();
  const maps = checkMaps((await readJson(c)).maps, r.m.best_of);
  if (typeof maps === "string") return fail(c, 400, maps);
  const json = JSON.stringify(maps);
  const players = await matchPlayers(db, r.m.id);
  const otherSide = players.filter((p) => p.side && p.side !== r.p.side).map((p) => p.user_id);
  if (!r.m.report_side || r.m.report_side === r.p.side) {
    if (r.m.disputed) return fail(c, 409, "This match is disputed. Staff will settle it.");
    const saved = await db
      .prepare("UPDATE eights_matches SET report_side = ?, report_by = ?, report_at = ?, report_maps = ? WHERE id = ? AND status = 'playing' AND (report_side IS NULL OR report_side = ?) AND disputed = 0")
      .bind(r.p.side, r.user.id, now, json, r.m.id, r.p.side).run();
    if (!saved.meta.changes) return fail(c, 409, "The other team just reported. The page will refresh.");
    await db.batch(notifyMany(db, otherSide,
      `${r.user.username} reported the 8s match #${r.m.id} scores. Confirm them or enter yours within ${CONFIRM_MS / 60_000} minutes, or they count as reported.`, link(r.m.id), now));
    return c.json({ ok: true, status: "reported" });
  }
  // The other team reported first.
  if (r.m.report_maps === json) {
    await finalize(db, r.m.id, maps, now, null);
    return c.json({ ok: true, status: "final" });
  }
  if (r.m.disputed) return fail(c, 409, "This match is already disputed. Staff will settle it.");
  await db.batch([
    db.prepare("UPDATE eights_matches SET counter_maps = ?, disputed = 1 WHERE id = ? AND status = 'playing'").bind(json, r.m.id),
    ...notifyMany(db, players.map((p) => p.user_id), `8s match #${r.m.id} scores are disputed: the two teams reported different scores. Staff will settle it.`, link(r.m.id), now),
    notifyStaff(db, "eights", `Disputed 8s match #${r.m.id}: the teams reported different scores. Settle it on the match page.`, link(r.m.id), now),
    channelPost(db, "results_disputes", r.m.id, `**8s match #${r.m.id}** scores are disputed. Staff will settle it.`, false),
  ]);
  return c.json({ ok: true, status: "disputed" });
});

eights.post("/8s/matches/:id{[0-9]+}/confirm", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  if (!r.m.report_side || !r.m.report_maps) return fail(c, 409, "No scores have been reported yet.");
  if (r.m.report_side === r.p.side) return fail(c, 403, "The other team confirms your report.");
  if (r.m.disputed) return fail(c, 409, "This match is disputed. Staff will settle it.");
  await finalize(c.env.DB, r.m.id, JSON.parse(r.m.report_maps), Date.now(), null);
  return c.json({ ok: true });
});

// Leaving a match after the teams are set cancels it and counts as abandoning (penalty + rating loss).
eights.post("/8s/matches/:id{[0-9]+}/leave", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  if (r.m.report_side) return fail(c, 409, "Scores have been reported, so you can't leave this match now.");
  const db = c.env.DB;
  const now = Date.now();
  const others = (await matchPlayers(db, r.m.id)).map((p) => p.user_id).filter((id) => id !== r.user.id);
  if (!(await cancelMatch(db, r.m.id, `${r.user.username} left the match.`, now, null, others))) return fail(c, 409, "This match is already over.");
  await db.batch(await penalize(db, r.user.id, "left", r.m.id, now));
  return c.json({ ok: true });
});

// No-show votes: when NOSHOW_VOTES other players say the same player never showed, the match is
// cancelled and that player gets a no-show penalty.
eights.post("/8s/matches/:id{[0-9]+}/noshow", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  const db = c.env.DB;
  const now = Date.now();
  if (r.m.report_side) return fail(c, 409, "Scores have been reported, so no-shows can't be reported now.");
  if ((r.m.started_at ?? 0) + NOSHOW_AFTER_MS > now)
    return fail(c, 409, `Give everyone ${NOSHOW_AFTER_MS / 60_000} minutes to get into the lobby before reporting a no-show.`);
  const accused = Number((await readJson(c)).user_id);
  const players = await matchPlayers(db, r.m.id);
  if (!players.some((p) => p.user_id === accused)) return fail(c, 400, "That player isn't in this match.");
  if (accused === r.user.id) return fail(c, 400, "You can't report yourself.");
  await db.prepare("INSERT OR IGNORE INTO eights_noshow_votes (match_id, accused_id, voter_id, created_at) VALUES (?, ?, ?, ?)").bind(r.m.id, accused, r.user.id, now).run();
  const n = (await db.prepare("SELECT COUNT(*) AS n FROM eights_noshow_votes WHERE match_id = ? AND accused_id = ?").bind(r.m.id, accused).first<{ n: number }>())!.n;
  const who = (await names(db, [accused])).get(accused) ?? "A player";
  if (n >= NOSHOW_VOTES) {
    const others = players.map((p) => p.user_id).filter((id) => id !== accused);
    if (await cancelMatch(db, r.m.id, `${who} was voted a no-show.`, now, null, others)) await db.batch(await penalize(db, accused, "noshow", r.m.id, now));
    return c.json({ ok: true, cancelled: true });
  }
  if (n === 1)
    await db.batch(notifyMany(db, [accused],
      `A player in 8s match #${r.m.id} says you haven't shown up. Get in the lobby now: ${NOSHOW_VOTES} votes cancel the match and give you a no-show penalty.`, link(r.m.id), now));
  return c.json({ ok: true, votes: n });
});

eights.delete("/8s/matches/:id{[0-9]+}/noshow/:accused{[0-9]+}", async (c) => {
  const r = await inMatch(c, ["playing"]);
  if (r instanceof Response) return r;
  await c.env.DB.prepare("DELETE FROM eights_noshow_votes WHERE match_id = ? AND accused_id = ? AND voter_id = ?").bind(r.m.id, Number(c.req.param("accused")), r.user.id).run();
  return c.json({ ok: true });
});

// ---- Match chat ----

async function chatAccess(c: Context<AppEnv>) {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "8s match not found.");
  const inIt = await c.env.DB.prepare("SELECT 1 FROM eights_match_players WHERE match_id = ? AND user_id = ?").bind(m.id, user.id).first();
  if (!inIt && !canRun(user)) return fail(c, 403, "Only the 8 players can see this chat.");
  return { user, m, inIt: !!inIt };
}

eights.get("/8s/matches/:id{[0-9]+}/chat", async (c) => {
  const a = await chatAccess(c);
  if (a instanceof Response) return a;
  const rows = (await c.env.DB
    .prepare(
      `SELECT x.id, x.body, x.created_at, u.username, u.avatar_at, x.user_id FROM eights_messages x JOIN users u ON u.id = x.user_id
        WHERE x.match_id = ? ORDER BY x.id DESC LIMIT 200`,
    )
    .bind(a.m.id).all()).results.reverse();
  return c.json({ messages: rows, can_send: a.inIt && !isBanned(a.user.banned_until) });
});

eights.post("/8s/matches/:id{[0-9]+}/chat", async (c) => {
  const a = await chatAccess(c);
  if (a instanceof Response) return a;
  if (!a.inIt) return fail(c, 403, "Only the 8 players can send messages here.");
  if (isBanned(a.user.banned_until)) return fail(c, 403, "Banned players can read messages but can't send them.");
  const body = String((await readJson(c)).body ?? "").trim();
  if (!body) return fail(c, 400, "Type a message first.");
  if (body.length > MAX_CHAT) return fail(c, 400, `Messages can be at most ${MAX_CHAT} characters.`);
  await c.env.DB.prepare("INSERT INTO eights_messages (match_id, user_id, body, created_at) VALUES (?, ?, ?, ?)").bind(a.m.id, a.user.id, body, Date.now()).run();
  return c.json({ ok: true });
});

// ---- Staff who run 8s ("eights" permission; full admins and the owner too) ----

function staffOnly(c: Context<AppEnv>) {
  const user = needUser(c);
  if (!user) return fail(c, 401, "Please log in first.");
  if (!canRun(user)) return fail(c, 403, "Only staff who run 8s can do that.");
  return user;
}

// Settle a match with the final map scores (disputes, or a result nobody reported). Staff in the match can't.
eights.post("/8s/matches/:id{[0-9]+}/settle", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "8s match not found.");
  if (m.status !== "playing") return fail(c, 409, "Only a match being played can be settled.");
  const inIt = await c.env.DB.prepare("SELECT 1 FROM eights_match_players WHERE match_id = ? AND user_id = ?").bind(m.id, user.id).first();
  if (inIt) return fail(c, 403, "You played in this match, so another staff member has to settle it.");
  const maps = checkMaps((await readJson(c)).maps, m.best_of);
  if (typeof maps === "string") return fail(c, 400, maps);
  await finalize(c.env.DB, m.id, maps, Date.now(), user.id);
  return c.json({ ok: true });
});

eights.post("/8s/matches/:id{[0-9]+}/cancel", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const m = await loadMatch(c);
  if (!m) return fail(c, 404, "8s match not found.");
  const ids = (await matchPlayers(c.env.DB, m.id)).map((p) => p.user_id);
  if (!(await cancelMatch(c.env.DB, m.id, "staff cancelled it.", Date.now(), user.id, ids))) return fail(c, 409, "Only a match that isn't over can be cancelled.");
  return c.json({ ok: true });
});

eights.get("/8s/manage", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const db = c.env.DB;
  const now = Date.now();
  const st = (await db.prepare("SELECT key, value FROM app_state WHERE key IN ('eights_webhook', 'eights_routes')").all<{ key: string; value: string }>()).results;
  const hook = st.find((x) => x.key === "eights_webhook");
  const routes = st.find((x) => x.key === "eights_routes")?.value;
  const disputes = (await db.prepare("SELECT id, report_at, started_at FROM eights_matches WHERE status = 'playing' AND disputed = 1 ORDER BY id").all()).results;
  const penalties = (await db
    .prepare(
      `SELECT p.id, p.kind, p.match_id, p.cooldown_until, p.rating_loss, p.created_at, u.username
         FROM eights_penalties p JOIN users u ON u.id = p.user_id
        WHERE p.cleared_at IS NULL AND p.created_at > ? ORDER BY p.created_at DESC LIMIT 100`,
    )
    .bind(now - PENALTY_WINDOW_MS).all()).results;
  return c.json({ settings: await getSettings(db), webhook: alertSummary("eights", hook?.value ?? null, routes), disputes, penalties, best_ofs: BEST_OFS, server_time: now });
});

eights.put("/8s/settings", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const body = await readJson(c);
  const db = c.env.DB;
  const old = await getSettings(db);
  const next: Settings = {
    open: body.open === undefined ? old.open : !!body.open,
    best_of: body.best_of === undefined ? old.best_of : Number(body.best_of),
  };
  if (!BEST_OFS.includes(next.best_of)) return fail(c, 400, "8s matches can be best of 3 or best of 5.");
  await db.batch([
    db.prepare("INSERT INTO app_state (key, value) VALUES ('eights_settings', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(JSON.stringify(next)),
    // Closing the queue sends everyone in it home.
    ...(next.open ? [] : [db.prepare("DELETE FROM eights_queue")]),
  ]);
  return c.json({ settings: next });
});

eights.delete("/8s/queue/:userId{[0-9]+}", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  await c.env.DB.prepare("DELETE FROM eights_queue WHERE user_id = ?").bind(Number(c.req.param("userId"))).run();
  return c.json({ ok: true });
});

// Clear a penalty: its cooldown and rating loss are undone.
eights.delete("/8s/penalties/:id{[0-9]+}", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const db = c.env.DB;
  const now = Date.now();
  const p = await db.prepare("UPDATE eights_penalties SET cleared_by = ?, cleared_at = ? WHERE id = ? AND cleared_at IS NULL RETURNING user_id, kind, rating_loss")
    .bind(user.id, now, Number(c.req.param("id"))).first<{ user_id: number; kind: string; rating_loss: number }>();
  if (!p) return fail(c, 404, "Penalty not found or already cleared.");
  await db.batch([
    db.prepare(
      `UPDATE eights_players SET rating = rating + ?1,
              dodges = MAX(0, dodges - ?3), abandons = MAX(0, abandons - ?4),
              cooldown_until = (SELECT MAX(cooldown_until) FROM eights_penalties WHERE user_id = ?2 AND cleared_at IS NULL AND cooldown_until > ?5)
        WHERE user_id = ?2`,
    ).bind(p.rating_loss, p.user_id, p.kind === "dodge" ? 1 : 0, p.kind === "dodge" ? 0 : 1, now),
    ...notifyMany(db, [p.user_id], `Staff cleared your 8s ${p.kind === "dodge" ? "dodge" : p.kind === "left" ? "left-match" : "no-show"} penalty${p.rating_loss ? ` and gave back ${p.rating_loss} rating` : ""}.`, "/8s", now),
  ]);
  return c.json({ ok: true });
});

// The 8s Discord channel (a webhook, like team and event channels): pops @mention the 8 linked players.
eights.put("/8s/webhook", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const body = await readJson(c);
  // A channel picked from the list (the site's bot posts there), or a pasted webhook.
  if (body.channel_id !== undefined) {
    const value = await pickChannel(c, body, "8s alerts are on for this channel. Queue pops (with @mentions for linked players), teams and results will post here.", "/8s");
    if (value instanceof Response) return value;
    await c.env.DB.prepare("INSERT INTO app_state (key, value) VALUES ('eights_webhook', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(value).run();
    return c.json({ webhook: webhookSummary(value) });
  }
  const hook = parseWebhook(body.url);
  if (!hook) return fail(c, 400, "That isn't a Discord webhook link. In Discord: channel settings, Integrations, Webhooks, New Webhook, Copy Webhook URL.");
  const sent = await sendWebhook(c.env, hook, "8s alerts are on for this channel. Queue pops (with @mentions for linked players), teams and results will post here.", "/8s", new URL(c.req.url).origin);
  if (!sent.ok) return fail(c, 400, sent.gone ? "Discord says that webhook doesn't exist. Copy the webhook URL again." : "Discord didn't accept a test message. Check the link and try again.");
  await c.env.DB.prepare("INSERT INTO app_state (key, value) VALUES ('eights_webhook', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(hook).run();
  return c.json({ webhook: webhookSummary(hook) });
});

eights.delete("/8s/webhook", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  await c.env.DB.prepare("DELETE FROM app_state WHERE key IN ('eights_webhook', 'eights_routes')").run();
  return c.json({ webhook: alertSummary("eights", null, null) });
});

// Where each type of 8s alert goes (pops, teams, results).
eights.put("/8s/routes", async (c) => {
  const user = staffOnly(c);
  if (user instanceof Response) return user;
  const hook = await c.env.DB.prepare("SELECT value FROM app_state WHERE key = 'eights_webhook'").first<{ value: string }>();
  const err = await saveRoute(c, "eights", 0, "8s", hook?.value ?? null, "/8s");
  if (err) return err;
  const routes = await c.env.DB.prepare("SELECT value FROM app_state WHERE key = 'eights_routes'").first<{ value: string }>();
  return c.json({ webhook: alertSummary("eights", hook?.value ?? null, routes?.value) });
});
