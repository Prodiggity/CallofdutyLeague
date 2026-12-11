// The CDL map veto, read from the stored CDL rules (site_rules, "# Maps", "# Mode order" and
// "# Map veto" sections) so an admin's edit to the rules changes the veto for matches that
// haven't started theirs yet. A match keeps the plan it started with.
//
// Team A and Team B take turns banning maps, picking maps and picking sides. "Remaining map is
// played" steps happen by themselves. Single-mode tournaments (e.g. a Search and Destroy best of 3)
// and anything the rules don't cover use a simple alternating veto built here instead.

export type Mode = "hardpoint" | "snd" | "hijack";
export const MODES: Mode[] = ["hardpoint", "snd", "hijack"];
export const MODE_NAMES: Record<Mode, string> = { hardpoint: "Hardpoint", snd: "Search and Destroy", hijack: "Hijack" };
/** What a side pick chooses between in each mode. */
export const SIDES: Record<Mode, [string, string]> = {
  hardpoint: ["Side 1", "Side 2"],
  snd: ["Attack first", "Defend first"],
  hijack: ["Side 1", "Side 2"],
};
export const DEFAULT_ORDER: Mode[] = ["hardpoint", "snd", "hijack", "hardpoint", "snd", "hijack", "snd"];

export type AB = "A" | "B";
export interface Step {
  team: AB;
  type: "ban" | "pick" | "side" | "auto";
  mode: Mode;
  game?: number;
}
export interface Choice {
  value: string;
  by: number | null; // user id; null for automatic steps
  at: number;
}
export interface Veto {
  games: { n: number; mode: Mode }[];
  steps: Step[];
  pools: Record<Mode, string[]>;
  choices: Choice[];
}

interface ParsedRules {
  pools: Partial<Record<Mode, string[]>>;
  order: Record<number, Mode[]>;
  veto: Record<number, Step[]>;
}

function modeOf(text: string): Mode | null {
  if (/hard\s*point/i.test(text)) return "hardpoint";
  if (/search|s\s*&\s*d|\bsnd\b/i.test(text)) return "snd";
  if (/hijack/i.test(text)) return "hijack";
  return null;
}

function parseStep(text: string, mode: Mode): Step | null {
  let m = text.match(/^(A|B)\b.*?\b(?:picks|chooses|selects)\s+(?:the\s+)?sides?\b.*?map\s*(\d+)/i);
  if (m) return { team: m[1].toUpperCase() as AB, type: "side", mode, game: Number(m[2]) };
  m = text.match(/^(A|B)\b\s+(?:picks|chooses|selects)\s+map\s*(\d+)/i);
  if (m) return { team: m[1].toUpperCase() as AB, type: "pick", mode, game: Number(m[2]) };
  m = text.match(/^(A|B)\b\s+bans?\b/i);
  if (m) return { team: m[1].toUpperCase() as AB, type: "ban", mode };
  m = text.match(/remaining map\b.*?map\s*(\d+)/i);
  if (m) return { team: "A", type: "auto", mode, game: Number(m[1]) };
  return null;
}

export function parseRules(content: string): ParsedRules {
  const out: ParsedRules = { pools: {}, order: {}, veto: {} };
  let h1 = "";
  let h2 = "";
  let h3 = "";
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    const head = line.match(/^(#{1,3})\s+(.*)$/);
    if (head) {
      const level = head[1].length;
      if (level === 1) [h1, h2, h3] = [head[2].toLowerCase(), "", ""];
      else if (level === 2) [h2, h3] = [head[2], ""];
      else h3 = head[2];
      continue;
    }
    if (!line.startsWith("-")) continue;
    const item = line.replace(/^-\s*/, "").trim();
    const bestOf = Number(h2.match(/best of\s*(\d+)/i)?.[1] ?? 0);
    if (h1 === "maps") {
      const mode = modeOf(h2);
      if (mode && item) (out.pools[mode] ??= []).push(item);
    } else if (h1 === "mode order" && bestOf) {
      const m = item.match(/game\s*(\d+)\s*:\s*(.+)$/i);
      const mode = m && modeOf(m[2]);
      if (m && mode) (out.order[bestOf] ??= [])[Number(m[1]) - 1] = mode;
    } else if (h1 === "map veto" && bestOf) {
      const mode = modeOf(h3);
      const step = mode && parseStep(item, mode);
      if (step) (out.veto[bestOf] ??= []).push(step);
    }
  }
  return out;
}

const other = (t: AB): AB => (t === "A" ? "B" : "A");

/** A simple alternating veto for one mode: ban down, pick the early maps, the last map is what's left. */
function genericSteps(mode: Mode, games: number[], poolSize: number): Step[] | null {
  const spare = poolSize - games.length;
  if (spare < 0 || !games.length) return null;
  const steps: Step[] = [];
  let last: AB | null = null;
  let banner: AB = "A";
  const first = Math.min(2, spare);
  for (let i = 0; i < first; i++) {
    steps.push({ team: banner, type: "ban", mode });
    last = banner;
    banner = other(banner);
  }
  let picker: AB = "A";
  for (const g of games.slice(0, -1)) {
    steps.push({ team: picker, type: "pick", mode, game: g });
    steps.push({ team: other(picker), type: "side", mode, game: g });
    picker = other(picker);
  }
  banner = "A";
  for (let i = first; i < spare; i++) {
    steps.push({ team: banner, type: "ban", mode });
    last = banner;
    banner = other(banner);
  }
  const lastGame = games[games.length - 1];
  steps.push({ team: "A", type: "auto", mode, game: lastGame });
  steps.push({ team: last ? other(last) : "B", type: "side", mode, game: lastGame });
  return steps;
}

/** Plays a plan through with the first available maps, to check every game ends up with a map. */
function workable(games: Veto["games"], steps: Step[], pools: Record<Mode, string[]>) {
  const left: Record<Mode, string[]> = { hardpoint: [...pools.hardpoint], snd: [...pools.snd], hijack: [...pools.hijack] };
  const assigned = new Set<number>();
  for (const s of steps) {
    const game = s.game === undefined ? undefined : games.find((g) => g.n === s.game);
    if (s.type === "side") {
      if (!game) return false;
      continue;
    }
    if (s.type !== "ban" && (!game || game.mode !== s.mode || assigned.has(game.n))) return false;
    if (s.type === "auto" && left[s.mode].length !== 1) return false;
    if (s.type === "ban" && left[s.mode].length < 2) return false;
    if (!left[s.mode].length) return false;
    left[s.mode].shift();
    if (game && s.type !== "ban") assigned.add(game.n);
  }
  return games.every((g) => assigned.has(g.n));
}

/**
 * The veto plan for a series: which mode each game is, and the steps. gameMode is the event's
 * game mode ('hardpoint', 'snd', 'hijack', 'all'; leagues are null = all). Returns null when the
 * map pools are too small to play the series on different maps.
 */
export function buildVeto(rulesText: string, bestOf: number, gameMode: string | null): Veto | null {
  const rules = parseRules(rulesText);
  const pools: Record<Mode, string[]> = {
    hardpoint: rules.pools.hardpoint ?? [],
    snd: rules.pools.snd ?? [],
    hijack: rules.pools.hijack ?? [],
  };
  const single = MODES.includes(gameMode as Mode) ? (gameMode as Mode) : bestOf === 1 ? "hardpoint" : null;
  let modes: Mode[];
  if (single) modes = Array(bestOf).fill(single);
  else {
    const order = rules.order[bestOf];
    modes = order && order.length === bestOf && order.every(Boolean) ? order : DEFAULT_ORDER.slice(0, bestOf);
  }
  const games = modes.map((mode, i) => ({ n: i + 1, mode }));
  if (!single) {
    const steps = rules.veto[bestOf];
    if (steps?.length && workable(games, steps, pools)) return { games, steps, pools, choices: [] };
  }
  // Single-mode series, or the rules don't describe this one: alternate, one mode at a time.
  const steps: Step[] = [];
  for (const mode of MODES) {
    const nums = games.filter((g) => g.mode === mode).map((g) => g.n);
    if (!nums.length) continue;
    const s = genericSteps(mode, nums, pools[mode].length);
    if (!s) return null;
    steps.push(...s);
  }
  return workable(games, steps, pools) ? { games, steps, pools, choices: [] } : null;
}

/** Where a veto stands: maps still open in each mode, each game's map and side, and the next step. */
export function vetoState(v: Veto) {
  const left: Record<Mode, string[]> = { hardpoint: [...v.pools.hardpoint], snd: [...v.pools.snd], hijack: [...v.pools.hijack] };
  const maps: Record<number, string> = {};
  const sides: Record<number, { team: AB; value: string }> = {};
  v.choices.forEach((ch, i) => {
    const s = v.steps[i];
    if (s.type === "side") sides[s.game!] = { team: s.team, value: ch.value };
    else {
      left[s.mode] = left[s.mode].filter((m) => m !== ch.value);
      if (s.type !== "ban") maps[s.game!] = ch.value;
    }
  });
  const next = v.choices.length < v.steps.length ? v.steps[v.choices.length] : null;
  return { left, maps, sides, next, done: !next };
}

/** Applies one choice (and any automatic steps after it). Returns an error message or null. */
export function applyVeto(v: Veto, value: string | null, by: number, now: number): string | null {
  const st = vetoState(v);
  const step = st.next;
  if (!step) return "The map veto is already finished.";
  if (step.type === "side") {
    if (!value || !SIDES[step.mode].includes(value)) return `Choose ${SIDES[step.mode].join(" or ")}.`;
  } else if (!value || !st.left[step.mode].includes(value)) return `Choose one of the ${MODE_NAMES[step.mode]} maps still open.`;
  v.choices.push({ value, by, at: now });
  autoSteps(v, now);
  return null;
}

/** "Remaining map is played" steps fill themselves in. */
export function autoSteps(v: Veto, now: number) {
  for (;;) {
    const st = vetoState(v);
    if (!st.next || st.next.type !== "auto") return;
    v.choices.push({ value: st.left[st.next.mode][0], by: null, at: now });
  }
}

/** For event pages: null (no veto yet), 'in_progress' or 'done'. */
export function vetoSummary(json: string | null) {
  if (!json) return null;
  const v = JSON.parse(json) as Veto;
  return v.choices.length >= v.steps.length ? "done" : "in_progress";
}
