import type { Mode } from "./veto";

// Impact rating: one number for how much a player did on a map.
//
// Every player is measured against the lobby of that map (everyone with stats on it, both teams),
// so 1.00 is always "the average player in this map". That keeps it fair across 1v1s and 4v4s, long
// and short maps, and stomps: a 30-kill Hardpoint in a slow lobby counts for more than one in a
// lobby where everybody dropped 30.
//
// For each part we take the player's number against the lobby average, with a small cushion added
// to both so tiny numbers (1 kill against an average of 0.5) don't swing it, and capped at 3x so one
// stat can't carry the whole rating. The parts are then blended with the mode's weights below.
// Staying alive is the lobby's average deaths against the player's, so fewer deaths scores higher.
//
// The page's "How it's calculated" pop-up (public/app.js, showImpactHelp) explains the same thing in
// plain words, and migration 0059 works out ratings for stats confirmed before this existed. Keep
// all three in step if the formula changes.

export type ImpactLine = {
  kills: number;
  deaths: number;
  damage: number;
  hill_time?: number | null;
  obj_time?: number | null;
  plants?: number | null;
  defuses?: number | null;
};

/** Weights per mode: kills, staying alive, damage and the objective. Each mode adds up to 1. */
export const IMPACT_WEIGHTS: Record<Mode, { kills: number; alive: number; damage: number; objective: number }> = {
  hardpoint: { kills: 0.3, alive: 0.2, damage: 0.2, objective: 0.3 },
  hijack: { kills: 0.3, alive: 0.2, damage: 0.2, objective: 0.3 },
  snd: { kills: 0.35, alive: 0.3, damage: 0.2, objective: 0.15 },
};

/** The cushion added to both sides of each comparison. */
const CUSHION = { kills: 2, deaths: 2, damage: 200, time: 10, snd: 0.5 };
const CAP = 3;

/** The objective number for a mode: hill time, Hijack objective time, or plants + defuses. */
function objective(mode: Mode, l: ImpactLine) {
  if (mode === "hardpoint") return l.hill_time ?? 0;
  if (mode === "hijack") return l.obj_time ?? 0;
  return (l.plants ?? 0) + (l.defuses ?? 0);
}

const ratio = (mine: number, avg: number, cushion: number) => Math.min(CAP, (mine + cushion) / (avg + cushion));

/** Ratings for every player on one map (user id -> rating, rounded to 3 places). */
export function rateMap(mode: Mode, lines: Record<string, ImpactLine>): Record<string, number> {
  const ids = Object.keys(lines);
  if (!ids.length) return {};
  const avg = (f: (l: ImpactLine) => number) => ids.reduce((s, id) => s + f(lines[id]), 0) / ids.length;
  const ak = avg((l) => l.kills);
  const ad = avg((l) => l.deaths);
  const adm = avg((l) => l.damage);
  const ao = avg((l) => objective(mode, l));
  const w = IMPACT_WEIGHTS[mode];
  const oc = mode === "snd" ? CUSHION.snd : CUSHION.time;
  const out: Record<string, number> = {};
  for (const id of ids) {
    const l = lines[id];
    const r =
      w.kills * ratio(l.kills, ak, CUSHION.kills) +
      w.alive * ratio(ad, l.deaths, CUSHION.deaths) +
      w.damage * ratio(l.damage, adm, CUSHION.damage) +
      w.objective * ratio(objective(mode, l), ao, oc);
    out[id] = Math.round(r * 1000) / 1000;
  }
  return out;
}

/** Ratings for a whole scoreboard sheet: map number -> user id -> rating. */
export function rateSheet(
  sheet: Record<string, Record<string, Partial<ImpactLine>>>,
  maps: { n: number; mode: Mode }[],
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const m of maps) {
    const rows = sheet[String(m.n)];
    if (!rows) continue;
    const lines: Record<string, ImpactLine> = {};
    for (const [uid, l] of Object.entries(rows)) lines[uid] = { kills: l.kills ?? 0, deaths: l.deaths ?? 0, damage: l.damage ?? 0, ...l };
    out[String(m.n)] = rateMap(m.mode, lines);
  }
  return out;
}
