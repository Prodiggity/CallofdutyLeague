import type { Env } from "./types";
import type { Mode } from "./veto";

// Reads a Call of Duty end-of-map scoreboard screenshot with Cloudflare Workers AI (an image-reading
// model that runs on Cloudflare, free up to a daily allowance), so captains don't have to type the
// stats in. The model returns each row it can read; the rows are matched to the match's players by
// in-game name here. Anything it can't read is left empty for the captain to fill in, and the other
// team still confirms the numbers.

export const SCOREBOARD_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";

export interface ReadPlayer {
  id: number;
  ign: string | null;
  username: string;
  team: string;
}
type Line = Record<string, number>;

const MODE_TEXT: Record<Mode, string> = {
  hardpoint: "Hardpoint. Read each player's hill time (time on the hardpoint) as minutes:seconds.",
  snd: "Search and Destroy. Read each player's bomb plants and defuses.",
  hijack: "Hijack. Read each player's objective time as minutes:seconds.",
};

function schema(mode: Mode) {
  const extra: Record<string, unknown> =
    mode === "hardpoint" ? { hill_time: { type: "string" } }
    : mode === "hijack" ? { objective_time: { type: "string" } }
    : { plants: { type: "integer" }, defuses: { type: "integer" } };
  return {
    type: "object",
    properties: {
      players: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string" }, kills: { type: "integer" }, deaths: { type: "integer" }, damage: { type: "integer" }, ...extra },
          required: ["name", "kills", "deaths", "damage", ...Object.keys(extra)],
        },
      },
    },
    required: ["players"],
  };
}

/** "SoMe-Name_1" -> "somename1": scoreboards drop or change symbols, clan tags and case. */
const squash = (s: string) => s.toLowerCase().replace(/\[[^\]]*\]/g, "").replace(/[^a-z0-9]/g, "");

function distance(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Which player a scoreboard row belongs to, or null. Exact name first, then a close match (a misread letter or two). */
export function matchRow(name: string, players: ReadPlayer[], taken: Set<number>) {
  const n = squash(name);
  if (!n) return null;
  const open = players.filter((p) => !taken.has(p.id));
  const names = (p: ReadPlayer) => [p.ign, p.username].filter((x): x is string => !!x).map(squash).filter(Boolean);
  const exact = open.find((p) => names(p).includes(n));
  if (exact) return exact;
  const contains = open.filter((p) => names(p).some((x) => x.length >= 3 && (n.includes(x) || x.includes(n))));
  if (contains.length === 1) return contains[0];
  let best: ReadPlayer | null = null;
  let bestScore = Infinity;
  for (const p of open)
    for (const x of names(p)) {
      const score = distance(n, x) / Math.max(n.length, x.length);
      if (score < bestScore) [best, bestScore] = [p, score];
    }
  return bestScore <= 0.34 ? best : null;
}

function seconds(v: unknown) {
  const t = String(v ?? "").trim();
  const m = t.match(/^(\d{1,3}):([0-5]\d)$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  return /^\d+$/.test(t) ? Number(t) : null;
}
const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : null);

/** The model's answer as rows; tolerant of a JSON string, an object, or JSON wrapped in other text. */
export function rowsFrom(response: unknown): Record<string, unknown>[] {
  let data: unknown = response;
  if (typeof data === "string") {
    const start = data.indexOf("{");
    const end = data.lastIndexOf("}");
    try { data = JSON.parse(start >= 0 && end > start ? data.slice(start, end + 1) : data); } catch { return []; }
  }
  const players = (data as { players?: unknown })?.players;
  return Array.isArray(players) ? players.filter((r): r is Record<string, unknown> => !!r && typeof r === "object") : [];
}

/** Turns the model's rows into stats lines by player id. */
export function linesFrom(rows: Record<string, unknown>[], mode: Mode, players: ReadPlayer[]) {
  const taken = new Set<number>();
  const lines: Record<string, Line> = {};
  const unmatched: string[] = [];
  for (const row of rows) {
    const name = String(row.name ?? "").trim();
    const p = matchRow(name, players, taken);
    if (!p) { if (name) unmatched.push(name); continue; }
    taken.add(p.id);
    const line: Line = {};
    const put = (key: string, v: number | null) => { if (v !== null) line[key] = v; };
    put("kills", count(row.kills));
    put("deaths", count(row.deaths));
    put("damage", count(row.damage));
    if (mode === "hardpoint") put("hill_time", seconds(row.hill_time));
    if (mode === "hijack") put("obj_time", seconds(row.objective_time));
    if (mode === "snd") { put("plants", count(row.plants)); put("defuses", count(row.defuses)); }
    lines[String(p.id)] = line;
  }
  return { lines, unmatched, missing: players.filter((p) => !taken.has(p.id)).map((p) => p.id) };
}

export async function readScoreboard(env: Env, image: { type: string; data: string }, mode: Mode, players: ReadPlayer[]) {
  if (!env.AI) throw new Error("Reading screenshots isn't set up on this site yet.");
  const roster = players.map((p) => `- ${p.ign || p.username} (team ${p.team})`).join("\n");
  const prompt =
    `This is an end-of-map scoreboard from a Call of Duty ${MODE_TEXT[mode]}\n` +
    `The players in this match are:\n${roster}\n\n` +
    "For every player row on the scoreboard, give the name exactly as shown, their kills, deaths and damage, " +
    "and the objective stats asked for above. Only read numbers that are on the screenshot. " +
    "If a number isn't shown or you can't read it, use -1 (or \"\" for a time). Reply with JSON only.";
  const out = (await env.AI.run(SCOREBOARD_MODEL, {
    messages: [
      { role: "system", content: "You read numbers off video game scoreboard screenshots accurately and never guess." },
      { role: "user", content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: `data:${image.type};base64,${image.data}` } },
      ] },
    ],
    response_format: { type: "json_schema", json_schema: schema(mode) },
    max_tokens: 1500,
    temperature: 0,
  } as never)) as { response?: unknown };
  return linesFrom(rowsFrom(out?.response), mode, players);
}
