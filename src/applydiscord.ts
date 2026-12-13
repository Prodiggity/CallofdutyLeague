import { Hono } from "hono";
import {
  BRAND, COLOR, alertSummary, api, botChannel, botChannelValue, guildChannels, parseRoutes, pickChannel,
  post, resolveRoute, saveRoute, setRoute, siteOrigin, typeLabel,
} from "./discord";
import type { Sent } from "./discord";
import type { ApplyKind } from "./apply";
import type { AppEnv, Env } from "./types";

// Discord posts for new applications on the Apply page (set by the site owner on its Edit tab).
// Each type (Staff, Host, Partner, Caster, Sponsor) can post in its own channel: a main channel in
// app_state 'apply_discord', each type's own channel (or "off") in 'apply_discord_routes', the same
// routes as team/event/site alerts. Posts are queued in discord_outbox (kind 'apply', alert_type =
// the type, message = JSON of what to show) and sent by flushDiscord, which calls sendApplyPost.
// What's posted is copied in when the application is sent, so it still posts if it's answered first.

export type ApplyPost = {
  /** Who applied (site username), or the sponsor's name. */
  who: string;
  /** Site username to link a profile, when they have an account. */
  username: string | null;
  /** "Moderator", "Leagues and tournaments", ... */
  detail: string;
  about: string;
  links: string;
  discord: string;
  website?: string;
};

const TITLES: Record<ApplyKind, string> = {
  staff: "New staff application",
  host: "New host application",
  partner: "New partner application",
  caster: "New caster application",
  sponsor: "New sponsor application",
};
const DETAIL_NAMES: Partial<Record<ApplyKind, string>> = { staff: "Role", host: "Wants to host" };

/** Queues a post for a new application when application posts are set up and that type isn't off. */
export function applyAlert(db: D1Database, kind: ApplyKind, p: ApplyPost) {
  return db
    .prepare(
      `INSERT INTO discord_outbox (kind, target_id, message, link, mention, alert_type, created_at)
       SELECT 'apply', 0, ?1, '', 0, ?2, ?3 WHERE EXISTS (SELECT 1 FROM app_state WHERE key = 'apply_discord')
          AND COALESCE((SELECT json_extract(value, '$.' || ?2) FROM app_state WHERE key = 'apply_discord_routes'), '') != 'off'`,
    )
    .bind(JSON.stringify(p), kind, Date.now());
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function applyEmbed(kind: ApplyKind, p: ApplyPost, origin: string) {
  const review = kind === "sponsor" ? `${origin}/sponsors?tab=manage` : `${origin}/apply?tab=applications`;
  const profile = p.username ? `${origin}/player?u=${encodeURIComponent(p.username)}` : null;
  const fields: { name: string; value: string; inline?: boolean }[] = [
    { name: kind === "sponsor" ? "Name" : "Player", value: profile ? `[${p.who}](${profile})` : p.who, inline: true },
  ];
  if (DETAIL_NAMES[kind] && p.detail) fields.push({ name: DETAIL_NAMES[kind]!, value: p.detail, inline: true });
  if (p.website) fields.push({ name: "Website", value: p.website, inline: true });
  if (p.discord) fields.push({ name: "Discord", value: cut(p.discord, 100), inline: true });
  if (p.links) fields.push({ name: "Links", value: cut(p.links, 1000) });
  return {
    color: COLOR,
    author: { name: "Applications" },
    title: `📝 ${TITLES[kind]}`,
    url: review,
    description: [p.about ? cut(p.about, 1500) : "", `[Review it on the site](${review})`].filter(Boolean).join("\n\n"),
    fields,
    footer: { text: `${kind === "sponsor" ? "Sponsors" : "Apply"} · ${BRAND}` },
    timestamp: new Date().toISOString(),
  };
}

async function settings(db: D1Database) {
  const st = (await db.prepare("SELECT key, value FROM app_state WHERE key IN ('apply_discord', 'apply_discord_routes')").all<{ key: string; value: string }>()).results;
  const get = (k: string) => st.find((x) => x.key === k)?.value ?? null;
  return { main: get("apply_discord"), routes: parseRoutes(get("apply_discord_routes")) };
}

/** Sends one queued application post (called by flushDiscord). */
export async function sendApplyPost(env: Env, row: { message: string; alert_type: string | null }, origin: string): Promise<Sent> {
  if (!env.DISCORD_BOT_TOKEN) return { ok: true };
  const kind = row.alert_type as ApplyKind;
  if (!TITLES[kind]) return { ok: true };
  let p: ApplyPost;
  try { p = JSON.parse(row.message); } catch { return { ok: true }; }
  const db = env.DB;
  const { main, routes } = await settings(db);
  const { target, key } = resolveRoute(main, routes, kind);
  const ch = botChannel(target);
  if (!ch) return { ok: true };
  origin = origin || (await siteOrigin(env));
  const url = `${api(env)}/channels/${ch.channel}/messages`;
  const auth = `Bot ${env.DISCORD_BOT_TOKEN}`;
  let sent = await post(url, { embeds: [applyEmbed(kind, p, origin)], allowed_mentions: { parse: [] } }, auth);
  if (!sent.ok && sent.status === 403) {
    // No Embed Links in that channel: send it as plain text instead.
    const review = kind === "sponsor" ? `${origin}/sponsors?tab=manage` : `${origin}/apply?tab=applications`;
    const text = [`📝 **${TITLES[kind]}** from ${p.who}${p.detail ? ` (${p.detail})` : ""}`, p.about ? cut(p.about, 1200) : "", `<${review}>`].filter(Boolean).join("\n");
    sent = await post(url, { content: cut(text, 2000), allowed_mentions: { parse: [] } }, auth);
  }
  if (!sent.ok && (sent.status === 403 || sent.status === 404)) {
    // The bot lost the channel: switch that type (or the whole thing) off and tell the owner.
    const what = typeLabel("apply", kind);
    if (key) await setRoute(db, "apply", 0, key, "off", target!);
    else await db.prepare("DELETE FROM app_state WHERE key = 'apply_discord' AND value = ?").bind(main).run();
    await db
      .prepare("INSERT INTO notifications (user_id, message, link, created_at) SELECT id, ?, '/apply?tab=edit', ? FROM users WHERE is_owner = 1")
      .bind(key
        ? `Discord posts for ${what.toLowerCase()} are off: the bot can't post in ${ch.label || "that channel"} any more. Pick another channel on the Apply page's Edit tab.`
        : `Discord posts for applications stopped: the bot can't post in ${ch.label || "the main channel"} any more. Pick another channel on the Apply page's Edit tab.`,
      Date.now())
      .run();
    return { ...sent, gone: true };
  }
  return sent;
}

// ---- Apply page > Edit tab (mounted under /api/admin/apply-settings, owner only) ----

export const applyDiscordSettings = new Hono<AppEnv>();

/** Channels picked for each type by name when the main channel is first set, e.g. #staff-applications. */
const DEFAULT_NAMES: Record<ApplyKind, string[]> = {
  staff: ["staff-applications", "staff-apps"],
  host: ["host-applications", "host-apps"],
  partner: ["partner-applications", "partner-apps"],
  caster: ["caster-applications", "caster-apps"],
  sponsor: ["sponsor-applications", "sponsor-apps"],
};

async function summary(env: Env) {
  const { main, routes } = await settings(env.DB);
  return { bot_ready: !!env.DISCORD_BOT_TOKEN, channel: alertSummary("apply", main, JSON.stringify(routes)) };
}

applyDiscordSettings.get("/discord", async (c) => c.json(await summary(c.env)));

// The main channel (the bot posts a welcome message there). Types with no channel yet get the
// server's #staff-applications, #host-applications etc. if it has them.
applyDiscordSettings.put("/discord", async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const value = await pickChannel(c, body,
    `${BRAND} applications will post in this channel: staff, host, partner, caster and sponsor applications, unless a type has its own channel.`, "/apply?tab=edit");
  if (value instanceof Response) return value;
  const db = c.env.DB;
  const { main: old, routes } = await settings(db);
  const ch = botChannel(value)!;
  // Channels for each type come from the main channel's server, so a new server starts fresh (off stays off).
  const keep = botChannel(old)?.guild === ch.guild;
  const fresh: Record<string, string> = {};
  for (const [k, v] of Object.entries(routes)) if (keep || v === "off") fresh[k] = v;
  const server = ch.label.replace(/ #[^#]*$/, "");
  const channels = (await guildChannels(c.env, ch.guild)) ?? [];
  const defaults: string[] = [];
  for (const [type, names] of Object.entries(DEFAULT_NAMES)) {
    if (fresh[type]) continue;
    const found = names.map((n) => channels.find((x) => x.name === n)).find(Boolean);
    if (found && found.id !== ch.channel) {
      fresh[type] = botChannelValue(ch.guild, found.id, `${server} #${found.name}`);
      defaults.push(`#${found.name}`);
    }
  }
  await db.batch([
    db.prepare("INSERT INTO app_state (key, value) VALUES ('apply_discord', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(value),
    db.prepare("INSERT INTO app_state (key, value) VALUES ('apply_discord_routes', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(JSON.stringify(fresh)),
  ]);
  return c.json({ ...(await summary(c.env)), defaults });
});

applyDiscordSettings.delete("/discord", async (c) => {
  await c.env.DB.prepare("DELETE FROM app_state WHERE key IN ('apply_discord', 'apply_discord_routes')").run();
  return c.json(await summary(c.env));
});

// Where each type goes: on/off and its own channel.
applyDiscordSettings.put("/discord/routes", async (c) => {
  const { main } = await settings(c.env.DB);
  const err = await saveRoute(c, "apply", 0, `${BRAND} applications`, main, "/apply?tab=edit");
  if (err) return err;
  return c.json(await summary(c.env));
});
