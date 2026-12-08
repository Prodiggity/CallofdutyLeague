// Playoff brackets for leagues: single or double elimination, built as a list of matches whose
// slots either hold a seeded team, a bye, or "the winner/loser of match X". Teams move through the
// bracket by resolving those references as results come in (see resolvePlayoffs).

export type Src = { team: number | null } | { winner: string } | { loser: string } | { reset: string };

export interface PlanMatch {
  pkey: string;
  bracket: "W" | "L" | "GF";
  bround: number;
  slot: number;
  label: string;
  a: Src;
  b: Src;
}

/** Standard bracket order so top seeds meet as late as possible: [1, 8, 4, 5, 2, 7, 3, 6] for 8. */
export function bracketOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const n = order.length * 2;
    order = order.flatMap((s) => [s, n + 1 - s]);
  }
  return order;
}

function nextPow2(n: number) {
  let s = 1;
  while (s < n) s *= 2;
  return s;
}

function wbLabel(r: number, k: number, double: boolean) {
  const prefix = double ? "Winners " : "";
  if (r === k) return double ? "Winners Final" : "Final";
  if (!double && r === k - 1) return "Semifinals";
  if (!double && r === k - 2) return "Quarterfinals";
  return `${prefix}Round ${r}`;
}

/** Where a playoff team finished in league play: its group, and its place in it (0 = group winner). */
export interface SeedInfo {
  group: number;
  tier: number;
}

/**
 * Keeps teams from the same group apart in their first playoff match, where it can. slots is a
 * first-round line-up (pairs 0-1, 2-3, ... play each other, winners of neighbouring pairs meet,
 * and so on); it is changed in place. Only seeded teams move, and only by swapping with a team
 * that finished in the same place in its group, so byes and bracket halves stay with the same
 * kind of team. Lower seeds move first, to the nearest seed that fixes a clash. groupsOf says
 * which groups a slot's team can come from (a team dropping from the winners bracket can be
 * either team of its match). levels: how many rounds deep to look past byes for an opponent.
 */
function avoidSameGroup(
  slots: Src[],
  info: Map<number, SeedInfo>,
  seedRank: (team: number) => number,
  groupsOf: (s: Src) => number[],
  levels: number,
) {
  const teamAt = (p: number) => {
    const s = slots[p];
    return "team" in s && s.team != null && info.has(s.team) ? s.team : null;
  };
  // The groups p's first real opponent can come from: its partner, or, past a bye, the nearest
  // block of slots that isn't empty.
  const opponentGroups = (p: number) => {
    for (let lvl = 0; lvl < levels; lvl++) {
      const size = 2 ** lvl;
      const start = ((p >> lvl) ^ 1) * size;
      const block = slots.slice(start, start + size);
      if (block.some((s) => !("team" in s) || s.team != null)) return block.flatMap(groupsOf);
    }
    return [];
  };
  const clashes = () => {
    let n = 0;
    for (let p = 0; p < slots.length; p++) {
      const t = teamAt(p);
      if (t != null && opponentGroups(p).includes(info.get(t)!.group)) n++;
    }
    return n;
  };
  const seeded = slots.map((_, p) => p).filter((p) => teamAt(p) != null);
  const rankAt = (p: number) => seedRank(teamAt(p)!);
  let best = clashes();
  for (let pass = 0; best > 0 && pass < 20; pass++) {
    let improved = false;
    for (const p of [...seeded].sort((a, b) => rankAt(b) - rankAt(a))) {
      const t = teamAt(p)!;
      if (!opponentGroups(p).includes(info.get(t)!.group)) continue;
      const tier = info.get(t)!.tier;
      const options = seeded
        .filter((q) => q !== p && info.get(teamAt(q)!)!.tier === tier)
        .sort((a, b) => Math.abs(rankAt(a) - rankAt(p)) - Math.abs(rankAt(b) - rankAt(p)));
      for (const q of options) {
        [slots[p], slots[q]] = [slots[q], slots[p]];
        const n = clashes();
        if (n < best) {
          best = n;
          improved = true;
          break;
        }
        [slots[p], slots[q]] = [slots[q], slots[p]];
      }
    }
    if (!improved) break;
  }
}

function groupOf(info: Map<number, SeedInfo>, s: Src): number[] {
  return "team" in s && s.team != null && info.has(s.team) ? [info.get(s.team)!.group] : [];
}

/** Winners bracket (or a whole single-elimination bracket). seeds: best first. */
function winnersBracket(seeds: number[], double: boolean, info?: Map<number, SeedInfo>): { matches: PlanMatch[]; k: number; size: number } {
  const size = Math.max(2, nextPow2(seeds.length));
  const k = Math.log2(size);
  const first: Src[] = bracketOrder(size).map((s) => ({ team: seeds[s - 1] ?? null }));
  if (info) {
    const rank = new Map(seeds.map((t, i) => [t, i] as [number, number]));
    avoidSameGroup(first, info, (t) => rank.get(t) ?? 0, (s) => groupOf(info, s), k);
  }
  const matches: PlanMatch[] = [];
  for (let r = 1; r <= k; r++) {
    const count = size / 2 ** r;
    for (let i = 0; i < count; i++) {
      const a: Src = r === 1 ? first[2 * i] : { winner: `W${r - 1}-${2 * i}` };
      const b: Src = r === 1 ? first[2 * i + 1] : { winner: `W${r - 1}-${2 * i + 1}` };
      matches.push({ pkey: `W${r}-${i}`, bracket: "W", bround: r, slot: i, label: wbLabel(r, k, double), a, b });
    }
  }
  return { matches, k, size };
}

/** info (optional): each team's group and place, to keep same-group teams apart in round 1. */
export function singleElimination(seeds: number[], info?: Map<number, SeedInfo>): PlanMatch[] {
  return winnersBracket(seeds, false, info).matches;
}

/**
 * Double elimination. wbSeeds start in the winners bracket; lbSeeds start in the losers bracket,
 * where their first opponents are teams that lost in the first winners round. info (optional): each
 * team's group and place, to keep same-group teams apart in their first match.
 */
export function doubleElimination(wbSeeds: number[], lbSeeds: number[], reset: boolean, info?: Map<number, SeedInfo>): PlanMatch[] {
  const { matches, k, size } = winnersBracket(wbSeeds, true, info);
  const lb: PlanMatch[] = [];
  let lround = 0;
  const addRound = (pairs: [Src, Src][]) => {
    lround++;
    const keys = pairs.map((_, i) => `L${lround}-${i}`);
    pairs.forEach(([a, b], i) => lb.push({ pkey: keys[i], bracket: "L", bround: lround, slot: i, label: `Losers Round ${lround}`, a, b }));
    return keys.map((key) => ({ winner: key }) as Src);
  };

  // Opening stage: first-round winners-bracket losers plus the teams that start in the losers bracket,
  // played down to the number of teams that will meet the second-round losers.
  const target = k >= 2 ? size / 4 : 1;
  const drops: Src[] = Array.from({ length: size / 2 }, (_, i) => ({ loser: `W1-${size / 2 - 1 - i}` }));
  // Starters are treated as the higher seeds so they face dropped teams first (and get any byes).
  const pool: Src[] = [...lbSeeds.map((team) => ({ team }) as Src), ...drops];
  let survivors: Src[];
  if (pool.length <= target) {
    survivors = pool;
  } else {
    let q = target;
    while (q < pool.length) q *= 2;
    const order = bracketOrder(q);
    let slots: Src[] = order.map((s) => pool[s - 1] ?? { team: null });
    if (info) {
      // A team dropping from winners round 1 can be either team of that match.
      const groupsOf = (s: Src) => {
        if (!("loser" in s)) return groupOf(info, s);
        const m = matches.find((x) => x.pkey === s.loser)!;
        return [...groupOf(info, m.a), ...groupOf(info, m.b)];
      };
      const rank = new Map(lbSeeds.map((t, i) => [t, i] as [number, number]));
      avoidSameGroup(slots, info, (t) => rank.get(t) ?? 0, groupsOf, Math.log2(q / target));
    }
    while (slots.length > target) {
      const pairs: [Src, Src][] = [];
      for (let i = 0; i < slots.length; i += 2) pairs.push([slots[i], slots[i + 1]]);
      slots = addRound(pairs);
    }
    survivors = slots;
  }

  // Then, for each later winners round: losers-bracket survivors play the teams that just dropped,
  // and (except after the winners final) the survivors play each other.
  for (let r = 2; r <= k; r++) {
    const count = size / 2 ** r;
    const dropped: Src[] = Array.from({ length: count }, (_, i) => ({ loser: `W${r}-${r % 2 ? i : count - 1 - i}` }));
    survivors = addRound(survivors.map((s, i) => [s, dropped[i]] as [Src, Src]));
    if (r < k) {
      const pairs: [Src, Src][] = [];
      for (let i = 0; i < survivors.length; i += 2) pairs.push([survivors[i], survivors[i + 1]]);
      survivors = addRound(pairs);
    }
  }
  if (lround > 0) for (const m of lb) if (m.bround === lround) m.label = "Losers Final";

  const lbChampion: Src = survivors[0];
  const gf: PlanMatch[] = [
    { pkey: "GF1", bracket: "GF", bround: 1, slot: 0, label: "Grand Final", a: { winner: `W${k}-0` }, b: lbChampion },
  ];
  if (reset) gf.push({ pkey: "GF2", bracket: "GF", bround: 2, slot: 0, label: "Grand Final (reset)", a: { reset: "GF1" }, b: { reset: "GF1" } });
  return [...matches, ...lb, ...gf];
}

export function srcToText(s: Src): string | null {
  if ("winner" in s) return `W:${s.winner}`;
  if ("loser" in s) return `L:${s.loser}`;
  if ("reset" in s) return `R:${s.reset}`;
  return null;
}

/** The state of a playoff match, as stored. */
export interface PMatch {
  id: number;
  pkey: string;
  team1_id: number | null;
  team2_id: number | null;
  team1_src: string | null;
  team2_src: string | null;
  winner_id: number | null;
  is_bye: number;
  status: "pending" | "completed";
  round: number;
}

export interface PUpdate {
  id: number;
  team1_id: number | null;
  team2_id: number | null;
  status: "pending" | "completed";
  winner_id: number | null;
  is_bye: number;
}

const PENDING = Symbol("pending");
type Side = number | null | typeof PENDING; // number = team, null = bye

/**
 * Fills in every playoff slot that can now be known, and finishes matches that are byes.
 * Returns the matches that changed. Matches are mutated in place.
 */
export function resolvePlayoffs(all: PMatch[]): PUpdate[] {
  const byKey = new Map(all.map((m) => [m.pkey, m]));
  const changed = new Set<PMatch>();
  const sideOf = (src: string | null, stored: number | null): Side => {
    if (!src) return stored; // seeded team, or a bye when empty
    const [kind, key] = [src.slice(0, 1), src.slice(2)];
    const from = byKey.get(key);
    if (!from || from.status !== "completed") return PENDING;
    if (kind === "W") return from.winner_id;
    if (kind === "L") return from.is_bye ? null : from.winner_id === from.team1_id ? from.team2_id : from.team1_id;
    return PENDING;
  };

  let progress = true;
  while (progress) {
    progress = false;
    for (const m of [...all].sort((x, y) => x.round - y.round)) {
      if (m.status === "completed") continue;
      // Grand final reset: only played if the losers-bracket team won the first grand final.
      if (m.team1_src?.startsWith("R:")) {
        const gf1 = byKey.get(m.team1_src.slice(2));
        if (!gf1 || gf1.status !== "completed") continue;
        if (m.team1_id !== gf1.team1_id || m.team2_id !== gf1.team2_id) {
          m.team1_id = gf1.team1_id;
          m.team2_id = gf1.team2_id;
          changed.add(m);
        }
        if (gf1.winner_id === gf1.team1_id) {
          // The winners-bracket team won, so no reset match is needed.
          m.status = "completed";
          m.winner_id = gf1.winner_id;
          m.is_bye = 1;
          changed.add(m);
          progress = true;
        }
        continue;
      }
      const a = sideOf(m.team1_src, m.team1_id);
      const b = sideOf(m.team2_src, m.team2_id);
      if (a !== PENDING && a !== m.team1_id) { m.team1_id = a; changed.add(m); }
      if (b !== PENDING && b !== m.team2_id) { m.team2_id = b; changed.add(m); }
      if (a === PENDING || b === PENDING) continue;
      if (a === null || b === null) {
        m.status = "completed";
        m.is_bye = 1;
        m.winner_id = a ?? b;
        changed.add(m);
        progress = true;
      }
    }
  }
  return [...changed].map((m) => ({
    id: m.id, team1_id: m.team1_id, team2_id: m.team2_id, status: m.status, winner_id: m.winner_id, is_bye: m.is_bye,
  }));
}

/** Matches whose teams depend on this one (directly or further down the bracket). */
export function dependents(all: PMatch[], pkey: string): PMatch[] {
  const out: PMatch[] = [];
  const walk = (key: string) => {
    for (const m of all) {
      const refs = [m.team1_src, m.team2_src].filter(Boolean).map((s) => s!.slice(2));
      if (refs.includes(key) && !out.includes(m)) {
        out.push(m);
        walk(m.pkey);
      }
    }
  };
  walk(pkey);
  return out;
}

/** The match whose winner is the champion: the reset final if there is one, otherwise the last match. */
export function finalMatch(all: PMatch[]): PMatch | undefined {
  return [...all].sort((x, y) => y.round - x.round)[0];
}
