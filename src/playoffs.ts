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

/** Winners bracket (or a whole single-elimination bracket). seeds: best first. */
function winnersBracket(seeds: number[], double: boolean): { matches: PlanMatch[]; k: number; size: number } {
  const size = Math.max(2, nextPow2(seeds.length));
  const k = Math.log2(size);
  const order = bracketOrder(size);
  const matches: PlanMatch[] = [];
  for (let r = 1; r <= k; r++) {
    const count = size / 2 ** r;
    for (let i = 0; i < count; i++) {
      const a: Src = r === 1 ? { team: seeds[order[2 * i] - 1] ?? null } : { winner: `W${r - 1}-${2 * i}` };
      const b: Src = r === 1 ? { team: seeds[order[2 * i + 1] - 1] ?? null } : { winner: `W${r - 1}-${2 * i + 1}` };
      matches.push({ pkey: `W${r}-${i}`, bracket: "W", bround: r, slot: i, label: wbLabel(r, k, double), a, b });
    }
  }
  return { matches, k, size };
}

export function singleElimination(seeds: number[]): PlanMatch[] {
  return winnersBracket(seeds, false).matches;
}

/**
 * Double elimination. wbSeeds start in the winners bracket; lbSeeds start in the losers bracket,
 * where their first opponents are teams that lost in the first winners round.
 */
export function doubleElimination(wbSeeds: number[], lbSeeds: number[], reset: boolean): PlanMatch[] {
  const { matches, k, size } = winnersBracket(wbSeeds, true);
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
