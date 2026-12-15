import { Hono } from "hono";
import { isBanned } from "./auth";
import {
  BRAND, COLOR, alertSummary, api, botChannel, botChannelValue, guildChannels, parentType, parseRoutes, pickChannel,
  resolveRoute, saveRoute, setRoute, siteOrigin, typeLabel,
} from "./discord";
import type { Sent, SiteAlertType } from "./discord";
import { notifyStaff } from "./perms";
import { PLATFORMS, PLAY_ROLES } from "./profiles";
import { SCRIM_MODES } from "./scrims";
import type { AppEnv, Env } from "./types";
import { fail } from "./util";

// Posts in the site's own Discord server (Admin > Site settings > Discord):
// - Scrim Finder: each new scrim, edited to "taken" or "cancelled" later.
// - Free agents: a player who switches on "Looking for team". Switching it off edits the post; switching
//   it back on within a day edits the same post again instead of posting a new one. Banned players are never posted.
// - Teams recruiting: each new recruiting post, edited when the team changes it, fills it or closes it.
// - Sponsors: each new sponsor with their logo, and one sponsor list message that the bot pins and keeps up to date.
//
// The main channel is in app_state 'site_discord', each type's own channel in 'site_discord_routes'
// (same routes as team/event/8s alerts), the pinned list in 'site_sponsor_pin'. Posts are queued in
// discord_outbox (kind 'site', alert_type = type, target_id = scrim/user/sponsor id, message = what
// happened) and sent by flushDiscord, which calls sendSitePost.

const GREY = 0x6b7280;
/** A free agent who switches "Looking for team" back on within this long gets their old post back, not a new one. */
export const FREE_AGENT_COOLDOWN_MS = 24 * 60 * 60_000;
/** How long a new sponsor's announcement waits for its logo to be uploaded. */
const LOGO_WAIT_MS = 3 * 60_000;
/** The sponsor list shows each sponsor as its own card (with logo) up to this many, then one plain list. */
const LIST_CARDS = 9;

type Action = "new" | "taken" | "cancelled" | "edit" | "on" | "off" | "list";

/**
 * Queues a post (or an edit of an earlier one). New posts only when the site's Discord is set up and
 * that type isn't switched off; edits only when there's an earlier post to edit.
 */
export function siteAlert(db: D1Database, type: SiteAlertType, refId: number, action: Exclude<Action, "list">) {
  const fresh = action === "new" || action === "on";
  return db
    .prepare(
      `INSERT INTO discord_outbox (kind, target_id, message, link, mention, alert_type, created_at)
       SELECT 'site', ?1, ?2, '', 0, ?3, ?4 WHERE
         CASE WHEN ?5 THEN EXISTS (SELECT 1 FROM app_state WHERE key = 'site_discord')
                AND COALESCE((SELECT json_extract(value, '$.' || ?6) FROM app_state WHERE key = 'site_discord_routes'), '') != 'off'
              ELSE EXISTS (SELECT 1 FROM discord_site_posts WHERE kind = ?3 AND ref_id = ?1) END`,
    )
    .bind(refId, action, type, Date.now(), fresh ? 1 : 0, parentType(type));
}

/** Refreshes the pinned sponsor list (if there is one) after any sponsor change. One waiting refresh is enough. */
export function sponsorListRefresh(db: D1Database) {
  return db
    .prepare(
      `INSERT INTO discord_outbox (kind, target_id, message, link, mention, alert_type, created_at)
       SELECT 'site', 0, 'list', '', 0, 'sponsors', ? WHERE EXISTS (SELECT 1 FROM app_state WHERE key = 'site_sponsor_pin')
          AND NOT EXISTS (SELECT 1 FROM discord_outbox WHERE kind = 'site' AND message = 'list' AND claimed_at IS NULL)`,
    )
    .bind(Date.now());
}

// ---- Talking to Discord as the bot ----

type Res = { ok: boolean; status: number; data: Record<string, unknown> | null };
async function bot(env: Env, method: string, path: string, body?: unknown): Promise<Res> {
  try {
    const res = await fetch(`${api(env)}${path}`, {
      method,
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = res.status === 204 ? null : ((await res.json().catch(() => null)) as Record<string, unknown> | null);
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}
const asSent = (r: Res): Sent => r.ok ? { ok: true } : { ok: false, retry: r.status === 0 || r.status === 429 || r.status >= 500, gone: r.status === 403 || r.status === 404, status: r.status };

type Embed = Record<string, unknown>;
const message = (embeds: Embed[]) => ({ embeds, allowed_mentions: { parse: [] } });

// ---- What each post looks like ----

const img = (origin: string, kind: string, id: number, v: number | null) => (v && origin ? `${origin}/api/images/${kind}/${id}?v=${v}` : null);
const footer = (what: string) => ({ text: `${what} · ${BRAND}` });

type ScrimInfo = { id: number; team_id: number; starts_at: number; mode: keyof typeof SCRIM_MODES; status: string; team_name: string; team_tag: string;
  logo_at: number | null; posted_by: string; acc_name: string | null; acc_tag: string | null };
async function loadScrim(db: D1Database, id: number) {
  return db
    .prepare(
      `SELECT s.id, s.team_id, s.starts_at, s.mode, s.status, t.name AS team_name, t.tag AS team_tag, t.logo_at, u.username AS posted_by,
              a.name AS acc_name, a.tag AS acc_tag
         FROM scrims s JOIN teams t ON t.id = s.team_id JOIN users u ON u.id = s.created_by LEFT JOIN teams a ON a.id = s.accepted_team_id
        WHERE s.id = ?`,
    )
    .bind(id)
    .first<ScrimInfo>();
}

export function scrimEmbed(s: ScrimInfo, origin: string): Embed {
  const sec = Math.floor(s.starts_at / 1000);
  const open = s.status === "open";
  const thumb = img(origin, "team", s.team_id, s.logo_at);
  const status = s.status === "accepted"
    ? `✅ **Taken** by ${s.acc_tag ? `[${s.acc_tag}] ` : ""}${s.acc_name ?? "another team"}.`
    : s.status === "cancelled" ? "❌ **Cancelled** by the team." : `Want it? Accept it on the [Scrim Finder](${origin}/scrims).`;
  return {
    color: open ? COLOR : GREY,
    author: { name: "Scrim Finder" },
    title: `${open ? "" : "~~"}[${s.team_tag}] ${s.team_name} is looking for a scrim${open ? "" : "~~"}`,
    url: `${origin}/scrims`,
    description: status,
    fields: [
      { name: "When", value: `<t:${sec}:F>\n<t:${sec}:R>`, inline: true },
      { name: "Mode", value: s.mode === "all" ? "All 3 (Hardpoint, Search and Destroy, Hijacked)" : SCRIM_MODES[s.mode], inline: true },
      { name: "Posted by", value: s.posted_by, inline: true },
    ],
    ...(thumb ? { thumbnail: { url: thumb } } : {}),
    footer: footer("Times show in your own time zone"),
  };
}

type AgentInfo = { id: number; username: string; ign: string | null; platform: string | null; play_role: string | null; bio: string | null;
  avatar_at: number | null; looking_for_team: number; banned_until: number | null };
async function loadAgent(db: D1Database, id: number) {
  return db
    .prepare("SELECT id, username, ign, platform, play_role, bio, avatar_at, looking_for_team, banned_until FROM users WHERE id = ?")
    .bind(id)
    .first<AgentInfo>();
}

export function agentEmbed(u: AgentInfo | null, origin: string, looking: boolean): Embed {
  const profile = u ? `${origin}/player?u=${encodeURIComponent(u.username)}` : `${origin}/free-agents`;
  if (!u || !looking)
    return {
      color: GREY,
      author: { name: "Free agent" },
      title: `~~${u ? u.username : "This player"} is looking for a team~~`,
      url: profile,
      description: "No longer looking for a team.",
      footer: footer("Free Agents"),
    };
  const thumb = img(origin, "user", u.id, u.avatar_at);
  const bio = (u.bio ?? "").replace(/\s+/g, " ").trim();
  return {
    color: COLOR,
    author: { name: "Free agent" },
    title: `${u.username} is looking for a team`,
    url: profile,
    description: [bio ? (bio.length > 200 ? `${bio.slice(0, 199)}…` : bio) : "", `[See their profile](${profile}) · [All free agents](${origin}/free-agents)`].filter(Boolean).join("\n\n"),
    fields: [
      { name: "In-game name", value: u.ign || "–", inline: true },
      { name: "Platform", value: (u.platform && PLATFORMS[u.platform as keyof typeof PLATFORMS]) || "–", inline: true },
      { name: "Role", value: (u.play_role && PLAY_ROLES[u.play_role as keyof typeof PLAY_ROLES]) || "–", inline: true },
    ],
    ...(thumb ? { thumbnail: { url: thumb } } : {}),
    footer: footer("Free Agents"),
  };
}

type RecruitInfo = { id: number; team_id: number; roles: string; platform: string | null; note: string; status: string; created_at: number;
  team_name: string; team_tag: string; logo_at: number | null; posted_by: string; members: number };
async function loadRecruit(db: D1Database, id: number) {
  return db
    .prepare(
      `SELECT p.id, p.team_id, p.roles, p.platform, p.note, p.status, p.created_at, t.name AS team_name, t.tag AS team_tag, t.logo_at,
              u.username AS posted_by, (SELECT COUNT(*) FROM team_members m WHERE m.team_id = t.id) AS members
         FROM recruit_posts p JOIN teams t ON t.id = p.team_id JOIN users u ON u.id = p.created_by WHERE p.id = ?`,
    )
    .bind(id)
    .first<RecruitInfo>();
}

export function recruitEmbed(p: RecruitInfo, origin: string): Embed {
  const open = p.status === "open";
  const thumb = img(origin, "team", p.team_id, p.logo_at);
  const roles = p.roles.split(",").filter((r) => r in PLAY_ROLES).map((r) => PLAY_ROLES[r as keyof typeof PLAY_ROLES]);
  const note = p.note.replace(/\s+/g, " ").trim();
  const status = p.status === "filled" ? "✅ **Filled**: the team found who they needed."
    : p.status === "closed" ? "❌ **Closed** by the team."
    : `Interested? Press **I'm interested** on [Free Agents](${origin}/free-agents?post=${p.id}#teams), or message ${p.posted_by}.`;
  return {
    color: open ? COLOR : GREY,
    author: { name: "Team recruiting" },
    title: `${open ? "" : "~~"}[${p.team_tag}] ${p.team_name} is looking for ${roles.join(" / ") || "players"}${open ? "" : "~~"}`,
    url: `${origin}/team?id=${p.team_id}`,
    description: [open && note ? (note.length > 300 ? `${note.slice(0, 299)}…` : note) : "", status].filter(Boolean).join("\n\n"),
    fields: [
      { name: "Roles", value: roles.join(", ") || "–", inline: true },
      { name: "Platform", value: (p.platform && PLATFORMS[p.platform as keyof typeof PLATFORMS]) || "Any", inline: true },
      { name: "Roster", value: `${p.members} player${p.members === 1 ? "" : "s"}`, inline: true },
    ],
    ...(thumb ? { thumbnail: { url: thumb } } : {}),
    footer: footer(`Posted by ${p.posted_by}`),
  };
}

type SponsorInfo = { id: number; name: string; url: string; blurb: string; logo_at: number | null; created_at: number };
export function sponsorEmbed(s: SponsorInfo, origin: string): Embed {
  const logo = img(origin, "sponsor", s.id, s.logo_at);
  return {
    color: COLOR,
    author: { name: "New sponsor" },
    title: `👑 Welcome our new sponsor: ${s.name}`,
    url: s.url,
    description: [s.blurb, `[Visit ${s.name}](${s.url}) · [All our sponsors](${origin}/sponsors)`].filter(Boolean).join("\n\n"),
    ...(logo ? { image: { url: logo } } : {}),
    footer: footer("Sponsors"),
  };
}

/** The pinned sponsor list: a header card, then one card per sponsor with its logo (or one plain list when there are many). */
export function sponsorListEmbeds(list: SponsorInfo[], origin: string): Embed[] {
  const head: Embed = {
    color: COLOR,
    title: `👑 ${BRAND} sponsors`,
    url: `${origin}/sponsors`,
    footer: { text: `Updated by itself when sponsors change · ${BRAND}` },
    timestamp: new Date().toISOString(),
  };
  const apply = `Want to sponsor ${BRAND}? [Become a sponsor](${origin}/sponsors?apply=1).`;
  if (!list.length) return [{ ...head, description: `No sponsors yet.\n\n${apply}` }];
  const intro = "Thanks to the partners who help keep the site running. Click a name to visit their website.";
  if (list.length <= LIST_CARDS) {
    return [
      { ...head, description: `${intro}\n\n${apply}`, footer: undefined, timestamp: undefined },
      ...list.map((s, i) => {
        const logo = img(origin, "sponsor", s.id, s.logo_at);
        return {
          color: COLOR,
          title: s.name,
          url: s.url,
          ...(s.blurb ? { description: s.blurb } : {}),
          ...(logo ? { thumbnail: { url: logo } } : {}),
          ...(i === list.length - 1 ? { footer: head.footer, timestamp: head.timestamp } : {}),
        };
      }),
    ];
  }
  const lines: string[] = [];
  let used = intro.length + apply.length + 40;
  for (const [i, s] of list.entries()) {
    const line = `**[${s.name}](${s.url})**${s.blurb ? ` – ${s.blurb}` : ""}`;
    if (used + line.length + 1 > 3900) { lines.push(`…and ${list.length - i} more on the [Sponsors page](${origin}/sponsors).`); break; }
    lines.push(line);
    used += line.length + 1;
  }
  return [{ ...head, description: `${intro}\n\n${lines.join("\n")}\n\n${apply}` }];
}

// ---- Sending ----

async function siteSettings(db: D1Database) {
  const st = (await db.prepare("SELECT key, value FROM app_state WHERE key IN ('site_discord', 'site_discord_routes', 'site_sponsor_pin')").all<{ key: string; value: string }>()).results;
  const get = (k: string) => st.find((x) => x.key === k)?.value ?? null;
  let pin: { channel: string; message: string } | null = null;
  try { pin = get("site_sponsor_pin") ? JSON.parse(get("site_sponsor_pin")!) : null; } catch { pin = null; }
  return { main: get("site_discord"), routes: parseRoutes(get("site_discord_routes")), pin };
}

/** Posts a new message for a type in its channel and remembers it. On a gone channel, that type (or the whole thing) is switched off and admins are told. */
async function postNew(env: Env, type: SiteAlertType, refId: number, embed: Embed): Promise<Sent> {
  const db = env.DB;
  const { main, routes } = await siteSettings(db);
  const { target, key } = resolveRoute(main, routes, type);
  const ch = botChannel(target);
  if (!ch) return { ok: true };
  const r = await bot(env, "POST", `/channels/${ch.channel}/messages`, message([embed]));
  if (r.ok && typeof r.data?.id === "string") {
    await db
      .prepare(
        `INSERT INTO discord_site_posts (kind, ref_id, channel_id, message_id, posted_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (kind, ref_id) DO UPDATE SET channel_id = ?3, message_id = ?4, posted_at = ?5`,
      )
      .bind(type, refId, ch.channel, r.data.id, Date.now())
      .run();
  }
  const sent = asSent(r);
  if (!sent.ok && sent.gone) {
    const what = typeLabel("site", type);
    if (key) await setRoute(db, "site", 0, key, "off", target!);
    else await db.prepare("DELETE FROM app_state WHERE key = 'site_discord' AND value = ?").bind(main).run();
    await notifyStaff(db, "site_discord", key
      ? `Site Discord posts for ${what.toLowerCase()} are off: the bot can't post in ${ch.label || "that channel"} any more. Pick another channel on the Admin page.`
      : `Site Discord posts stopped: the bot can't post in ${ch.label || "the main channel"} any more. Pick another channel on the Admin page.`,
      "/admin?tab=site&sub=discord", Date.now()).run();
  }
  return sent;
}

/** Edits an earlier post. A deleted message just stops being tracked. */
async function editPost(env: Env, type: SiteAlertType, refId: number, embed: Embed): Promise<Sent> {
  const db = env.DB;
  const p = await db.prepare("SELECT channel_id, message_id FROM discord_site_posts WHERE kind = ? AND ref_id = ?").bind(type, refId).first<{ channel_id: string; message_id: string }>();
  if (!p) return { ok: true };
  const r = await bot(env, "PATCH", `/channels/${p.channel_id}/messages/${p.message_id}`, message([embed]));
  // Deleted in Discord, or the bot lost the channel: nothing to edit. (The row stays, so a free agent's day still counts.)
  if (r.status === 404 || r.status === 403) return { ok: true };
  return asSent(r);
}

/** Sends one queued site post (called by flushDiscord). "wait" = try again later without counting it as a try. */
export async function sendSitePost(env: Env, row: { target_id: number; message: string; alert_type: string | null; created_at: number }, origin: string): Promise<Sent | "wait"> {
  if (!env.DISCORD_BOT_TOKEN) return { ok: true };
  const db = env.DB;
  const action = row.message as Action;
  const id = row.target_id;
  origin = origin || (await siteOrigin(env));
  switch (row.alert_type) {
    case "scrims": {
      const s = await loadScrim(db, id);
      if (!s) return { ok: true };
      if (action === "new") return s.status === "open" && s.starts_at > Date.now() ? postNew(env, "scrims", id, scrimEmbed(s, origin)) : { ok: true };
      return editPost(env, "scrims", id, scrimEmbed(s, origin));
    }
    case "freeagents": {
      const u = await loadAgent(db, id);
      if (action === "off") return editPost(env, "freeagents", id, agentEmbed(u, origin, false));
      // "on": still looking and not banned by the time it's sent.
      if (!u || !u.looking_for_team || isBanned(u.banned_until)) return { ok: true };
      const last = await db.prepare("SELECT posted_at FROM discord_site_posts WHERE kind = 'freeagents' AND ref_id = ?").bind(id).first<{ posted_at: number }>();
      // Switched off and on again within the day: bring the same post back rather than posting again.
      if (last && Date.now() - last.posted_at < FREE_AGENT_COOLDOWN_MS) return editPost(env, "freeagents", id, agentEmbed(u, origin, true));
      return postNew(env, "freeagents", id, agentEmbed(u, origin, true));
    }
    case "recruiting": {
      const p = await loadRecruit(db, id);
      if (!p) return { ok: true };
      if (action === "new") return p.status === "open" ? postNew(env, "recruiting", id, recruitEmbed(p, origin)) : { ok: true };
      return editPost(env, "recruiting", id, recruitEmbed(p, origin));
    }
    case "sponsors": {
      if (action === "list") return updateSponsorList(env, origin, false).then((r) => (r.ok ? { ok: true } : { ok: false, retry: r.retry, gone: false, status: 0 }));
      const s = await db.prepare("SELECT id, name, url, blurb, logo_at, created_at FROM sponsors WHERE id = ?").bind(id).first<SponsorInfo>();
      if (!s) return { ok: true };
      // Admins add a sponsor first and upload its logo straight after: wait a little for it.
      if (!s.logo_at && Date.now() - s.created_at < LOGO_WAIT_MS) return "wait";
      return postNew(env, "sponsors", id, sponsorEmbed(s, origin));
    }
  }
  return { ok: true };
}

/**
 * Brings the pinned sponsor list up to date: edits it, or with create posts it (in the sponsors
 * channel) and pins it when there isn't one or it was deleted.
 */
async function updateSponsorList(env: Env, origin: string, create: boolean): Promise<{ ok: true; pinned: boolean; posted: boolean } | { ok: false; retry: boolean; error: string }> {
  const db = env.DB;
  const list = (await db.prepare("SELECT id, name, url, blurb, logo_at, created_at FROM sponsors ORDER BY position, id").all<SponsorInfo>()).results;
  const body = message(sponsorListEmbeds(list, origin));
  const { main, routes, pin } = await siteSettings(db);
  if (pin) {
    const r = await bot(env, "PATCH", `/channels/${pin.channel}/messages/${pin.message}`, body);
    if (r.ok) return { ok: true, pinned: true, posted: false };
    if (r.status !== 404 && r.status !== 403) return { ok: false, retry: true, error: "Discord didn't accept the change. Try again in a minute." };
    // Deleted in Discord (or the bot lost the channel): forget it.
    await db.prepare("DELETE FROM app_state WHERE key = 'site_sponsor_pin' AND value = ?").bind(JSON.stringify(pin)).run();
    if (!create) return { ok: true, pinned: false, posted: false };
  }
  if (!create) return { ok: true, pinned: false, posted: false };
  const ch = botChannel(resolveRoute(main, routes, "sponsors").target);
  if (!ch) return { ok: false, retry: false, error: "Pick the site's Discord channel first, with Sponsors switched on." };
  const r = await bot(env, "POST", `/channels/${ch.channel}/messages`, body);
  if (!r.ok || typeof r.data?.id !== "string")
    return { ok: false, retry: false, error: r.status === 403 ? `The bot can't post in ${ch.label || "the sponsors channel"}. Give it View Channel, Send Messages and Embed Links there.` : "Discord didn't accept the message. Try again in a minute." };
  const msgId = r.data.id;
  await db.prepare("INSERT INTO app_state (key, value) VALUES ('site_sponsor_pin', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1")
    .bind(JSON.stringify({ channel: ch.channel, message: msgId, label: ch.label })).run();
  // Pinning needs Manage Messages (or Pin Messages). Newer path first, then the older one.
  let p = await bot(env, "PUT", `/channels/${ch.channel}/messages/pins/${msgId}`);
  if (!p.ok && (p.status === 404 || p.status === 405)) p = await bot(env, "PUT", `/channels/${ch.channel}/pins/${msgId}`);
  return { ok: true, pinned: p.ok, posted: true };
}

// ---- Admin page: Site settings > Discord (mounted under /api/admin, permission "site_discord") ----

export const adminSiteDiscord = new Hono<AppEnv>();

/** Channels picked for each type by name when the main channel is first set, e.g. #scrim-finder. */
const DEFAULT_NAMES: Record<string, string[]> = {
  scrims: ["scrim-finder", "scrims", "scrim"],
  freeagents: ["free-agents", "free-agent", "lft", "looking-for-team"],
  recruiting: ["recruiting", "team-recruiting", "teams-recruiting", "lfp", "looking-for-players"],
  sponsors: ["sponsors", "sponsor"],
};

async function summary(env: Env) {
  const { main, routes, pin } = await siteSettings(env.DB);
  const p = pin as { channel: string; message: string; label?: string } | null;
  const guild = botChannel(main)?.guild ?? null;
  return {
    bot_ready: !!env.DISCORD_BOT_TOKEN,
    channel: alertSummary("site", main, JSON.stringify(routes)),
    pin: p ? { label: p.label ?? "", url: guild ? `https://discord.com/channels/${guild}/${p.channel}/${p.message}` : null } : null,
  };
}

adminSiteDiscord.get("/site-discord", async (c) => c.json(await summary(c.env)));

// The main channel, picked from the list (the bot posts a welcome message there). Types with no
// channel yet get the server's #scrim-finder, #free-agents, #recruiting and #sponsors if it has them.
adminSiteDiscord.put("/site-discord", async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const value = await pickChannel(c, body,
    `${BRAND} site posts are on for this channel: new scrims, free agents, teams recruiting and sponsors post here unless they have their own channel.`, "/");
  if (value instanceof Response) return value;
  const db = c.env.DB;
  const { main: old, routes } = await siteSettings(db);
  const ch = botChannel(value)!;
  // Channels for each type are picked from the main channel's server, so a new server starts fresh.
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
    db.prepare("INSERT INTO app_state (key, value) VALUES ('site_discord', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(value),
    db.prepare("INSERT INTO app_state (key, value) VALUES ('site_discord_routes', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(JSON.stringify(fresh)),
  ]);
  return c.json({ ...(await summary(c.env)), defaults });
});

adminSiteDiscord.delete("/site-discord", async (c) => {
  await c.env.DB.prepare("DELETE FROM app_state WHERE key IN ('site_discord', 'site_discord_routes')").run();
  return c.json(await summary(c.env));
});

// Where each type goes: on/off and its own channel (same as team, event and 8s alerts).
adminSiteDiscord.put("/site-discord/routes", async (c) => {
  const { main } = await siteSettings(c.env.DB);
  const err = await saveRoute(c, "site", 0, BRAND, main, "/");
  if (err) return err;
  return c.json(await summary(c.env));
});

// Post (and pin) the sponsor list, or bring the pinned one up to date.
adminSiteDiscord.post("/site-discord/sponsor-list", async (c) => {
  if (!c.env.DISCORD_BOT_TOKEN) return fail(c, 409, "The site's bot isn't set up.");
  const r = await updateSponsorList(c.env, await siteOrigin(c.env, new URL(c.req.url).origin), true);
  if (!r.ok) return fail(c, r.retry ? 502 : 409, r.error);
  return c.json({ ...(await summary(c.env)), posted: r.posted, pinned: r.pinned });
});

// Delete the pinned sponsor list message.
adminSiteDiscord.delete("/site-discord/sponsor-list", async (c) => {
  const { pin } = await siteSettings(c.env.DB);
  if (pin && c.env.DISCORD_BOT_TOKEN) await bot(c.env, "DELETE", `/channels/${pin.channel}/messages/${pin.message}`);
  await c.env.DB.prepare("DELETE FROM app_state WHERE key = 'site_sponsor_pin'").run();
  return c.json(await summary(c.env));
});
