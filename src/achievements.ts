import { Hono } from "hono";
import type { Context } from "hono";
import { playerHistory, playerStints } from "./profiles";
import type { AppEnv } from "./types";
import { fail } from "./util";

// Achievements: badges players unlock for milestones (no XP or levels, Richard's choice).
// They're worked out from what the site already records (league and tournament matches and
// trophies by the profile rules, 8s matches, teams, friends, hosted events), so older results count
// too. Once unlocked an achievement stays, even if a result is changed later. Shown on the
// Achievements tab of public profiles; unlocking one sends a site notification.

export const achievements = new Hono<AppEnv>();

type Metric =
  | "played" | "wins" | "streak" | "sweeps"
  | "podiums" | "titles" | "tournament_titles" | "league_titles" | "solo_titles"
  | "e8_played" | "e8_wins" | "e8_streak" | "e8_peak"
  | "teams" | "friends" | "profile" | "hosted";

export interface Achievement {
  key: string;
  name: string;
  description: string;
  icon: string;
  group: "Matches" | "Titles" | "8s" | "Community";
  metric: Metric;
  target: number;
}

const A = (key: string, icon: string, name: string, description: string, group: Achievement["group"], metric: Metric, target: number): Achievement =>
  ({ key, icon, name, description, group, metric, target });

/** Every achievement, in the order they're shown. Keys are stored in the database: never rename one. */
export const ACHIEVEMENTS: Achievement[] = [
  // League and tournament matches (the same matches as the profile's match record).
  A("first_win", "🩸", "First Blood", "Win your first league or tournament match.", "Matches", "wins", 1),
  A("played_10", "🎮", "Getting Started", "Play 10 league or tournament matches.", "Matches", "played", 10),
  A("played_50", "🕹️", "Regular", "Play 50 league or tournament matches.", "Matches", "played", 50),
  A("played_100", "💯", "Veteran", "Play 100 league or tournament matches.", "Matches", "played", 100),
  A("wins_10", "✅", "Winner", "Win 10 league or tournament matches.", "Matches", "wins", 10),
  A("wins_25", "⚔️", "Contender", "Win 25 league or tournament matches.", "Matches", "wins", 25),
  A("wins_50", "🔥", "Dominant", "Win 50 league or tournament matches.", "Matches", "wins", 50),
  A("wins_100", "👑", "Legend", "Win 100 league or tournament matches.", "Matches", "wins", 100),
  A("streak_3", "🌡️", "Heating Up", "Win 3 league or tournament matches in a row.", "Matches", "streak", 3),
  A("streak_5", "☄️", "On Fire", "Win 5 league or tournament matches in a row.", "Matches", "streak", 5),
  A("streak_10", "🚀", "Unstoppable", "Win 10 league or tournament matches in a row.", "Matches", "streak", 10),
  A("sweep_1", "🧹", "Clean Sweep", "Win a best of 5 or best of 7 without dropping a map.", "Matches", "sweeps", 1),
  A("sweep_10", "🧼", "Spotless", "Win 10 best of 5s or best of 7s without dropping a map.", "Matches", "sweeps", 10),
  // Trophies (same as the profile's trophy case).
  A("podium", "🥉", "On the Podium", "Finish top 3 in a league or tournament.", "Titles", "podiums", 1),
  A("tournament_win", "🏆", "Tournament Champion", "Win a tournament.", "Titles", "tournament_titles", 1),
  A("league_win", "🛡️", "League Champion", "Win a league.", "Titles", "league_titles", 1),
  A("solo_win", "🎯", "One-Man Army", "Win a 1v1 tournament.", "Titles", "solo_titles", 1),
  A("titles_3", "🏅", "Serial Winner", "Win 3 leagues or tournaments.", "Titles", "titles", 3),
  A("titles_10", "💎", "Dynasty", "Win 10 leagues or tournaments.", "Titles", "titles", 10),
  // 8s pickup games (kept apart from the main record, but they still earn achievements).
  A("e8_first_win", "8️⃣", "8s Debut", "Win your first 8s match.", "8s", "e8_wins", 1),
  A("e8_played_10", "⏱️", "Queue Up", "Play 10 8s matches.", "8s", "e8_played", 10),
  A("e8_played_50", "⚙️", "Grinder", "Play 50 8s matches.", "8s", "e8_played", 50),
  A("e8_played_100", "🔁", "8s Centurion", "Play 100 8s matches.", "8s", "e8_played", 100),
  A("e8_wins_25", "💪", "Carry", "Win 25 8s matches.", "8s", "e8_wins", 25),
  A("e8_wins_100", "🦾", "Hard Carry", "Win 100 8s matches.", "8s", "e8_wins", 100),
  A("e8_streak_5", "⚡", "8s Hot Streak", "Win 5 8s matches in a row.", "8s", "e8_streak", 5),
  A("e8_rating_1200", "📈", "Rising Star", "Reach an 8s rating of 1200.", "8s", "e8_peak", 1200),
  A("e8_rating_1500", "🌟", "8s Elite", "Reach an 8s rating of 1500.", "8s", "e8_peak", 1500),
  // Around the site.
  A("join_team", "🤝", "Squad Up", "Join a team.", "Community", "teams", 1),
  A("profile_done", "🪪", "Looking Sharp", "Add a profile picture, a bio and your Activision ID.", "Community", "profile", 1),
  A("friends_5", "👥", "Squad Goals", "Have 5 friends on the site.", "Community", "friends", 5),
  A("host_event", "📋", "Organizer", "Host a league or tournament that finishes.", "Community", "hosted", 1),
];

/** A player's number for one metric, and when they first reached a given number (null = unknown, use now). */
interface Value {
  value: number;
  at: (n: number) => number | null;
}

/** For counts: the times each one happened. */
function count(times: number[]): Value {
  const sorted = [...times].sort((a, b) => a - b);
  return { value: sorted.length, at: (n) => sorted[n - 1] ?? null };
}

/** Best run of wins, from results oldest first. */
function streak(results: { won: boolean; at: number }[]): Value {
  const reached = new Map<number, number>();
  let run = 0;
  let best = 0;
  for (const r of [...results].sort((a, b) => a.at - b.at)) {
    run = r.won ? run + 1 : 0;
    if (run > best) {
      best = run;
      reached.set(run, r.at);
    }
  }
  return { value: best, at: (n) => reached.get(n) ?? null };
}

/** Works out every metric for one player. */
async function playerValues(db: D1Database, userId: number): Promise<Record<Metric, Value>> {
  const stints = await playerStints(db, userId);
  const [{ credited, trophies }, e8, me, friends, hosted] = await Promise.all([
    playerHistory(db, userId, stints),
    db
      .prepare(
        `SELECT m.finished_at AS at, p.side = m.winner AS won, COALESCE(p.rating_before, 1000) + COALESCE(p.rating_change, 0) AS rating
           FROM eights_match_players p JOIN eights_matches m ON m.id = p.match_id
          WHERE p.user_id = ? AND m.status = 'completed' AND p.side IS NOT NULL`,
      )
      .bind(userId)
      .all<{ at: number; won: number; rating: number }>(),
    db.prepare("SELECT avatar_at, bio, activision_id FROM users WHERE id = ?").bind(userId).first<{ avatar_at: number | null; bio: string | null; activision_id: string | null }>(),
    db.prepare("SELECT created_at FROM friendships WHERE user_a = ?1 OR user_b = ?1").bind(userId).all<{ created_at: number }>(),
    db
      .prepare(
        `SELECT (SELECT MAX(updated_at) FROM matches m WHERE m.event_id = e.id) AS at FROM events e
          WHERE e.organizer_id = ? AND e.status = 'completed'`,
      )
      .bind(userId)
      .all<{ at: number | null }>(),
  ]);
  const results = credited.map((x) => ({ won: x.won, at: x.m.updated_at }));
  const eights = e8.results.map((r) => ({ won: !!r.won, at: r.at, rating: r.rating }));
  const champs = trophies.filter((t) => t.place === 1);
  // 8s peak rating: the highest rating after any match.
  const peaks = [...eights].sort((a, b) => a.at - b.at);
  const peak: Value = {
    value: Math.max(0, ...peaks.map((r) => r.rating)),
    at: (n) => peaks.find((r) => r.rating >= n)?.at ?? null,
  };
  const profileDone = !!(me?.avatar_at && me.bio && me.activision_id);
  return {
    played: count(results.map((r) => r.at)),
    wins: count(results.filter((r) => r.won).map((r) => r.at)),
    streak: streak(results),
    // Forfeit wins don't count as sweeps: no maps were played.
    sweeps: count(credited.filter((x) => x.won && x.them === 0 && x.us >= 3 && !x.m.forfeit_team_id).map((x) => x.m.updated_at)),
    podiums: count(trophies.filter((t) => t.place <= 3).map((t) => t.at)),
    titles: count(champs.map((t) => t.at)),
    tournament_titles: count(champs.filter((t) => t.kind === "tournament").map((t) => t.at)),
    league_titles: count(champs.filter((t) => t.kind === "league").map((t) => t.at)),
    solo_titles: count(champs.filter((t) => t.kind === "tournament" && t.team_size === 1).map((t) => t.at)),
    e8_played: count(eights.map((r) => r.at)),
    e8_wins: count(eights.filter((r) => r.won).map((r) => r.at)),
    e8_streak: streak(eights),
    e8_peak: peak,
    teams: count(stints.map((s) => s.joined_at)),
    friends: count(friends.results.map((f) => f.created_at)),
    profile: { value: profileDone ? 1 : 0, at: () => null },
    hosted: count(hosted.results.map((h) => h.at ?? Date.now())),
  };
}

/**
 * Unlocks any achievements the player has reached and hasn't got yet, and tells them with one
 * notification. Returns the player's values (for progress bars) and what they've unlocked.
 */
export async function checkAchievements(db: D1Database, userId: number) {
  const now = Date.now();
  const [values, owned, user] = await Promise.all([
    playerValues(db, userId),
    db.prepare("SELECT achievement, earned_at FROM user_achievements WHERE user_id = ?").bind(userId).all<{ achievement: string; earned_at: number }>(),
    db.prepare("SELECT username FROM users WHERE id = ?").bind(userId).first<{ username: string }>(),
  ]);
  const earned = new Map(owned.results.map((r) => [r.achievement, r.earned_at]));
  const fresh: { a: Achievement; at: number }[] = [];
  for (const a of ACHIEVEMENTS) {
    if (earned.has(a.key)) continue;
    const v = values[a.metric];
    if (v.value < a.target) continue;
    const at = Math.min(v.at(a.target) ?? now, now);
    fresh.push({ a, at });
    earned.set(a.key, at);
  }
  const stmts: D1PreparedStatement[] = [
    db.prepare("UPDATE users SET achievements_checked_at = ? WHERE id = ?").bind(now, userId),
    ...fresh.map((f) => db.prepare("INSERT OR IGNORE INTO user_achievements (user_id, achievement, earned_at) VALUES (?, ?, ?)").bind(userId, f.a.key, f.at)),
  ];
  const done = await db.batch(stmts);
  // Only tell them about the ones this check actually saved (two checks at once can't notify twice).
  const won = fresh.filter((_, i) => done[i + 1].meta.changes);
  if (won.length && user) {
    const names = won.map((f) => f.a.name);
    const message =
      won.length === 1
        ? `${won[0].a.icon} Achievement unlocked: ${won[0].a.name}. ${won[0].a.description}`
        : `🏅 You unlocked ${won.length} achievements: ${names.length > 4 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`}.`;
    await db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) VALUES (?, ?, ?, ?)")
      .bind(userId, message, `/player?u=${encodeURIComponent(user.username)}#achievements`, now)
      .run();
  }
  return { values, earned };
}

/** Checks several players one after another (after a match result), never failing the request. */
export async function checkMany(db: D1Database, userIds: number[]) {
  for (const id of new Set(userIds)) {
    try {
      await checkAchievements(db, id);
    } catch (e) {
      console.error("achievements", id, (e as Error)?.stack ?? e);
    }
  }
}

/** Runs the check after the response is sent when the platform allows it (tests may not). */
export function checkLater(c: Context<AppEnv>, work: Promise<unknown>) {
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    // No execution context: let it finish on its own.
  }
}

/** Everyone who could be credited with a league or tournament match: both teams' players, solo players and saved lineups. */
export async function matchPlayerIds(db: D1Database, matchId: number) {
  const rows = await db
    .prepare(
      `SELECT user_id AS id FROM match_players WHERE match_id = ?1
       UNION SELECT m.user_id FROM team_members m JOIN matches x ON m.team_id IN (x.team1_id, x.team2_id) WHERE x.id = ?1
       UNION SELECT t.solo_user_id FROM teams t JOIN matches x ON t.id IN (x.team1_id, x.team2_id) WHERE x.id = ?1 AND t.solo_user_id IS NOT NULL`,
    )
    .bind(matchId)
    .all<{ id: number }>();
  return rows.results.map((r) => r.id);
}

/**
 * Called on page loads for the logged-in player: checks their achievements at most every 5 minutes,
 * so things like joining a team, adding friends or older results are picked up without extra hooks.
 */
export async function maybeCheckSelf(c: Context<AppEnv>, userId: number) {
  const now = Date.now();
  const claim = await c.env.DB.prepare(
    "UPDATE users SET achievements_checked_at = ? WHERE id = ? AND (achievements_checked_at IS NULL OR achievements_checked_at < ?)",
  )
    .bind(now, userId, now - 5 * 60_000)
    .run();
  if (claim.meta.changes) checkLater(c, checkMany(c.env.DB, [userId]));
}

// ---- A player's achievements (public): every achievement, unlocked or not, with progress ----
achievements.get("/players/:username/achievements", async (c) => {
  const db = c.env.DB;
  const p = await db.prepare("SELECT id FROM users WHERE username = ?").bind(c.req.param("username")).first<{ id: number }>();
  if (!p) return fail(c, 404, "Player not found.");
  const { values, earned } = await checkAchievements(db, p.id);
  // How many players have each one, for "x% of players".
  const [counts, players] = await Promise.all([
    db.prepare("SELECT achievement, COUNT(*) AS n FROM user_achievements GROUP BY achievement").all<{ achievement: string; n: number }>(),
    db.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>(),
  ]);
  const have = new Map(counts.results.map((r) => [r.achievement, r.n]));
  const total = Math.max(1, players?.n ?? 1);
  return c.json({
    unlocked: earned.size,
    total: ACHIEVEMENTS.length,
    achievements: ACHIEVEMENTS.map((a) => ({
      key: a.key,
      name: a.name,
      description: a.description,
      icon: a.icon,
      group: a.group,
      earned_at: earned.get(a.key) ?? null,
      progress: { value: Math.min(values[a.metric].value, a.target), target: a.target },
      // Share of all players who have it (rounded up so a rare one never shows 0%).
      percent: Math.ceil(((have.get(a.key) ?? 0) / total) * 100),
    })),
  });
});
