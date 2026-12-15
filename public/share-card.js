// Shareable cards: a picture card for a finished match, a trophy or a player's season recap.
// The site sends the numbers (/api/cards/...), this file draws the card on a canvas (1200x675, the
// size Discord and X show best), and the pop-up lets the player download it, copy it, copy a share
// link, or have the site's bot post it in Discord. Needs app.js.

const CARD_W = 1200;
const CARD_H = 675;
const CARD_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const GOLD = "#f2a900";
const GOLD_LIGHT = "#ffd25e";
const INK = "#f1f1f1";
const DIM = "#9aa0a8";
const PANEL = "rgba(255,255,255,0.05)";
const SHORT_MODE = { hardpoint: "Hardpoint", snd: "S&D", hijack: "Hijack" };
const PLACE_COLORS = { 1: [GOLD_LIGHT, GOLD, "#a87400"], 2: ["#f2f4f7", "#b9c0c9", "#6f7782"], 3: ["#f0b37e", "#c27a3e", "#7a4520"] };

function cardImage(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
const logoSrc = (l) => (l ? `/api/images/${l.kind}/${l.id}?v=${l.at}` : null);

function font(size, weight = 700) { return `${weight} ${size}px ${CARD_FONT}`; }

/** Draws text no wider than max: shrinks it down to min size, then cuts it with "…". */
function fitText(ctx, text, x, y, max, size, { weight = 700, min = 14, color = INK, align = "left", spacing = 0 } = {}) {
  text = String(text ?? "");
  let s = size;
  ctx.font = font(s, weight);
  if ("letterSpacing" in ctx) ctx.letterSpacing = `${spacing}px`;
  while (ctx.measureText(text).width > max && s > min) ctx.font = font(--s, weight);
  let t = text;
  while (ctx.measureText(t).width > max && t.length > 1) t = t.slice(0, -2) + "…";
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.fillText(t, x, y);
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  return ctx.measureText(t).width;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function panel(ctx, x, y, w, h, { fill = PANEL, stroke = "rgba(255,255,255,0.08)", r = 14 } = {}) {
  roundRect(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1.5; ctx.stroke(); }
}

/** A round picture (logo or avatar), or initials on a dark disc when there isn't one. */
function disc(ctx, img, name, cx, cy, r, ring = GOLD) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = "#1b1f26";
  ctx.fill();
  ctx.clip();
  if (img) {
    const s = Math.max((r * 2) / img.width, (r * 2) / img.height);
    ctx.drawImage(img, cx - (img.width * s) / 2, cy - (img.height * s) / 2, img.width * s, img.height * s);
  } else {
    const initials = String(name || "?").replace(/[^A-Za-z0-9 ]/g, "").split(/\s+/).map((w) => w[0] || "").join("").slice(0, 2).toUpperCase() || "?";
    ctx.font = font(Math.round(r * 0.8), 800);
    ctx.fillStyle = DIM;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(initials, cx, cy + 2);
    ctx.textBaseline = "alphabetic";
  }
  ctx.restore();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = ring;
  ctx.lineWidth = 4;
  ctx.stroke();
}

/** Background, site logo, the card's label at the top right, and the footer line. */
async function cardFrame(ctx, label, footerRight) {
  const bg = ctx.createLinearGradient(0, 0, CARD_W, CARD_H);
  bg.addColorStop(0, "#171b22");
  bg.addColorStop(1, "#0b0d10");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, CARD_W, CARD_H);
  // Gold slashes on the right edge.
  ctx.save();
  ctx.globalAlpha = 0.08;
  ctx.fillStyle = GOLD;
  for (let i = 0; i < 3; i++) {
    ctx.beginPath();
    const x = 930 + i * 90;
    ctx.moveTo(x, 0); ctx.lineTo(x + 60, 0); ctx.lineTo(x - 140, CARD_H); ctx.lineTo(x - 200, CARD_H);
    ctx.fill();
  }
  ctx.restore();
  const glow = ctx.createRadialGradient(CARD_W / 2, 330, 40, CARD_W / 2, 330, 620);
  glow.addColorStop(0, "rgba(242,169,0,0.10)");
  glow.addColorStop(1, "rgba(242,169,0,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  const logo = await cardImage("/img/crowned-arena-logo.png");
  if (logo) ctx.drawImage(logo, 40, 30, 231, 36);
  else fitText(ctx, SITE_NAME, 40, 60, 300, 30, { weight: 800, color: GOLD });
  fitText(ctx, label.toUpperCase(), CARD_W - 40, 56, 600, 22, { weight: 800, color: GOLD, align: "right", spacing: 4 });

  ctx.fillStyle = GOLD;
  ctx.fillRect(40, CARD_H - 62, CARD_W - 80, 3);
  fitText(ctx, "crownedarena.com", 40, CARD_H - 26, 500, 20, { weight: 700, color: DIM });
  if (footerRight) fitText(ctx, footerRight, CARD_W - 40, CARD_H - 26, 600, 20, { weight: 600, color: DIM, align: "right" });
}

const shortDate = (ms) => new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

// ---- Match result ----
async function drawMatchCard(ctx, d) {
  await cardFrame(ctx, "Match result", `${d.event.name} · ${shortDate(d.at)}`);
  const [t1, t2] = d.teams;
  const [eLogo, l1, l2] = await Promise.all([cardImage(logoSrc(d.event.logo)), cardImage(logoSrc(t1.logo)), cardImage(logoSrc(t2.logo))]);

  // Event line.
  if (eLogo) disc(ctx, eLogo, d.event.name, 64, 128, 24, "rgba(255,255,255,0.25)");
  const ex = eLogo ? 100 : 40;
  fitText(ctx, d.event.name, ex, 124, 760, 28, { weight: 800 });
  fitText(ctx, `${d.where} · Best of ${d.best_of}`, ex, 154, 760, 20, { weight: 600, color: DIM });

  // Teams and the series score.
  const side = (t, img, cx) => {
    disc(ctx, img, t.name, cx, 300, 92, t.won ? GOLD : "#3a3f48");
    fitText(ctx, t.name, cx, 435, 360, 36, { weight: 800, align: "center", color: t.won ? INK : "#c9cdd3" });
    if (t.tag) fitText(ctx, `[${t.tag}]`, cx, 466, 300, 20, { weight: 700, align: "center", color: DIM });
    if (t.won) {
      panel(ctx, cx - 62, 180, 124, 34, { fill: GOLD, stroke: null, r: 17 });
      fitText(ctx, "WINNER", cx, 204, 110, 18, { weight: 900, align: "center", color: "#111", spacing: 2 });
    }
  };
  side(t1, l1, 230);
  side(t2, l2, 970);
  ctx.textAlign = "center";
  ctx.font = font(150, 900);
  ctx.fillStyle = t1.won ? GOLD : "#6b717a";
  ctx.fillText(String(t1.score), 500, 350);
  ctx.fillStyle = t2.won ? GOLD : "#6b717a";
  ctx.fillText(String(t2.score), 700, 350);
  ctx.fillStyle = "#4a5059";
  ctx.font = font(90, 900);
  ctx.fillText("–", 600, 335);
  if (d.forfeit) fitText(ctx, "Won by forfeit", 600, 395, 300, 22, { weight: 700, align: "center", color: DIM });

  // Map by map.
  const maps = d.maps.filter((m) => m.score);
  if (maps.length) {
    const gap = 12;
    const w = Math.min(200, (CARD_W - 80 - gap * (maps.length - 1)) / maps.length);
    let x = (CARD_W - (w * maps.length + gap * (maps.length - 1))) / 2;
    const y = d.top ? 492 : 505;
    for (const m of maps) {
      const won1 = m.score[0] > m.score[1];
      panel(ctx, x, y, w, 82, { stroke: "rgba(242,169,0,0.35)" });
      fitText(ctx, `MAP ${m.n} · ${SHORT_MODE[m.mode] || m.mode_name}`, x + w / 2, y + 24, w - 16, 14, { weight: 800, align: "center", color: GOLD, spacing: 1, min: 10 });
      fitText(ctx, m.map || " ", x + w / 2, y + 46, w - 16, 16, { weight: 600, align: "center", color: DIM, min: 10 });
      ctx.font = font(22, 900);
      ctx.textAlign = "center";
      const a = String(m.score[0]), b = String(m.score[1]);
      const mid = x + w / 2;
      ctx.fillStyle = won1 ? INK : "#6b717a"; ctx.textAlign = "right"; ctx.fillText(a, mid - 10, y + 72);
      ctx.fillStyle = "#4a5059"; ctx.textAlign = "center"; ctx.fillText("-", mid, y + 72);
      ctx.fillStyle = won1 ? "#6b717a" : INK; ctx.textAlign = "left"; ctx.fillText(b, mid + 10, y + 72);
      x += w + gap;
    }
  }
  if (d.top) {
    const kd = d.top.deaths ? (d.top.kills / d.top.deaths).toFixed(2) : d.top.kills.toFixed(2);
    const text = `TOP FRAGGER   ${d.top.ign || d.top.username}   ${d.top.kills}-${d.top.deaths}  (${kd} K/D)`;
    fitText(ctx, text, 600, d.maps.some((m) => m.score) ? 476 : 540, 900, 18, { weight: 800, align: "center", color: GOLD_LIGHT, spacing: 1 });
  }
}

// ---- Trophy ----
function drawCup(ctx, cx, top, scale, colors) {
  const [light, mid, dark] = colors;
  const g = ctx.createLinearGradient(cx - 120 * scale, 0, cx + 120 * scale, 0);
  g.addColorStop(0, dark); g.addColorStop(0.35, light); g.addColorStop(0.6, mid); g.addColorStop(1, dark);
  ctx.save();
  ctx.translate(cx, top);
  ctx.scale(scale, scale);
  ctx.fillStyle = g;
  ctx.strokeStyle = g;
  // Handles.
  ctx.lineWidth = 18;
  ctx.beginPath(); ctx.arc(-108, 70, 46, Math.PI * 0.55, Math.PI * 1.55); ctx.stroke();
  ctx.beginPath(); ctx.arc(108, 70, 46, Math.PI * 1.45, Math.PI * 0.45); ctx.stroke();
  // Bowl.
  ctx.beginPath();
  ctx.moveTo(-120, 0); ctx.lineTo(120, 0);
  ctx.bezierCurveTo(120, 120, 70, 175, 22, 190);
  ctx.lineTo(-22, 190);
  ctx.bezierCurveTo(-70, 175, -120, 120, -120, 0);
  ctx.fill();
  // Stem and base.
  ctx.fillRect(-18, 188, 36, 52);
  roundRect(ctx, -62, 236, 124, 26, 6); ctx.fill();
  roundRect(ctx, -90, 260, 180, 36, 8); ctx.fill();
  // Shine.
  ctx.globalAlpha = 0.35;
  ctx.fillStyle = "#fff";
  ctx.beginPath(); ctx.ellipse(-55, 60, 14, 48, -0.25, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
}

async function drawTrophyCard(ctx, d) {
  await cardFrame(ctx, d.event.kind === "league" ? "League trophy" : "Tournament trophy", shortDate(d.at));
  const colors = PLACE_COLORS[d.place] || ["#d6dbe1", "#8d96a1", "#4d545c"];
  const [eLogo, avatar, tLogo] = await Promise.all([cardImage(logoSrc(d.event.logo)), cardImage(logoSrc(d.player.avatar)), cardImage(logoSrc(d.team && d.team.logo))]);
  // Spotlight behind the cup.
  const spot = ctx.createRadialGradient(270, 330, 20, 270, 330, 260);
  spot.addColorStop(0, `${colors[1]}55`);
  spot.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = spot;
  ctx.fillRect(0, 80, 560, 520);
  drawCup(ctx, 270, 160, 1.05, colors);
  if (eLogo) disc(ctx, eLogo, d.event.name, 270, 255, 46, colors[1]);
  if (d.place <= 3) {
    ctx.font = font(30, 900);
    ctx.fillStyle = "#111";
    ctx.textAlign = "center";
    if (!eLogo) ctx.fillText(d.place === 1 ? "1ST" : d.place === 2 ? "2ND" : "3RD", 270, 265);
  }

  const x = 560;
  fitText(ctx, d.place_name.toUpperCase(), x, 190, 600, 84, { weight: 900, color: colors[0] });
  fitText(ctx, d.event.name, x, 240, 600, 34, { weight: 800 });
  const sub = [d.event.season, d.event.kind === "league" ? "League" : `${d.event.team_size}v${d.event.team_size} tournament`].filter(Boolean).join(" · ");
  fitText(ctx, sub, x, 274, 600, 20, { weight: 600, color: DIM });

  panel(ctx, x, 310, 600, 120);
  disc(ctx, avatar, d.player.username, x + 64, 370, 42);
  fitText(ctx, d.player.username, x + 124, 362, 460, 34, { weight: 800 });
  const line = [d.player.ign && d.player.ign !== d.player.username ? d.player.ign : null, d.team ? `[${d.team.tag}] ${d.team.name}` : null].filter(Boolean).join(" · ");
  if (line) fitText(ctx, line, x + 124, 396, 460, 20, { weight: 600, color: DIM });
  if (tLogo) disc(ctx, tLogo, d.team.name, x + 560, 370, 24, "rgba(255,255,255,0.25)");

  const r = d.record;
  const tiles = [["Matches", `${r.wins}-${r.losses}`], ["Maps", `${r.maps_won}-${r.maps_lost}`], ["Win rate", r.wins + r.losses ? `${Math.round((r.wins / (r.wins + r.losses)) * 100)}%` : "–"]];
  tiles.forEach(([label, value], i) => {
    const tx = x + i * 206;
    panel(ctx, tx, 450, 188, 108);
    fitText(ctx, value, tx + 94, 510, 170, 44, { weight: 900, align: "center", color: GOLD });
    fitText(ctx, label.toUpperCase(), tx + 94, 540, 170, 15, { weight: 800, align: "center", color: DIM, spacing: 2 });
  });
}

// ---- Season recap ----
async function drawSeasonCard(ctx, d) {
  const longLabel = d.period.label.length > 22;
  await cardFrame(ctx, longLabel ? "Season recap" : `${d.period.label} recap`, `Made ${shortDate(Date.now())}`);
  const avatar = await cardImage(logoSrc(d.player.avatar));
  disc(ctx, avatar, d.player.username, 104, 150, 56);
  fitText(ctx, d.player.username, 180, 144, longLabel ? 560 : 900, 48, { weight: 900 });
  const who = [d.player.ign && d.player.ign !== d.player.username ? d.player.ign : null, d.teams.length ? d.teams.slice(0, 2).map((t) => `[${t.tag}] ${t.name}`).join(", ") + (d.teams.length > 2 ? ` +${d.teams.length - 2}` : "") : null].filter(Boolean).join(" · ");
  fitText(ctx, who || "Crowned Arena player", 180, 180, 600, 22, { weight: 600, color: DIM });
  // A series season's name is too long for the top corner, so it goes here.
  if (longLabel) fitText(ctx, d.period.label, CARD_W - 40, 150, 380, 30, { weight: 800, color: GOLD_LIGHT, align: "right" });

  const r = d.record;
  const played = r.wins + r.losses;
  const titles = d.titles.filter((t) => t.place === 1).length;
  const tiles = [
    ["Record", `${r.wins}-${r.losses}`],
    ["Win rate", played ? `${Math.round((r.wins / played) * 100)}%` : "–"],
    ["Maps", `${r.maps_won}-${r.maps_lost}`],
    ["Titles", String(titles)],
    ["Events", String(d.events)],
  ];
  const tw = (CARD_W - 80 - 4 * 16) / 5;
  tiles.forEach(([label, value], i) => {
    const tx = 40 + i * (tw + 16);
    panel(ctx, tx, 232, tw, 112);
    fitText(ctx, value, tx + tw / 2, 296, tw - 20, 50, { weight: 900, align: "center", color: GOLD });
    fitText(ctx, label.toUpperCase(), tx + tw / 2, 326, tw - 20, 15, { weight: 800, align: "center", color: DIM, spacing: 2 });
  });

  // Best mode, scoreboard stats (when there are any), and titles.
  const cols = [];
  if (d.best_mode) {
    const m = d.best_mode;
    cols.push(["Best mode", m.name, `${m.won}-${m.lost} maps · ${Math.round((m.won / (m.won + m.lost)) * 100)}% won`]);
  } else cols.push(["Best mode", "–", "Needs 3 maps with scores"]);
  if (d.stats) {
    const s = d.stats;
    cols.push(["K/D", s.deaths ? (s.kills / s.deaths).toFixed(2) : s.kills.toFixed(2), `${s.kills} kills · ${Math.round(s.damage / s.maps)} dmg per map`]);
  }
  const best = d.titles[0];
  cols.push(["Best finish", best ? best.place_name : "–", best ? best.event_name : "No trophies this period"]);
  const cw = (CARD_W - 80 - (cols.length - 1) * 16) / cols.length;
  cols.forEach(([label, value, sub], i) => {
    const cx = 40 + i * (cw + 16);
    panel(ctx, cx, 362, cw, 112, { stroke: "rgba(242,169,0,0.3)" });
    fitText(ctx, label.toUpperCase(), cx + 20, 392, cw - 40, 15, { weight: 800, color: GOLD, spacing: 2 });
    fitText(ctx, value, cx + 20, 432, cw - 40, 34, { weight: 900 });
    fitText(ctx, sub, cx + 20, 460, cw - 40, 17, { weight: 600, color: DIM });
  });

  // Achievements unlocked in the period.
  fitText(ctx, `ACHIEVEMENTS UNLOCKED · ${d.achievements.length}`, 40, 510, 600, 15, { weight: 800, color: GOLD, spacing: 2 });
  if (!d.achievements.length) fitText(ctx, "None this period", 40, 552, 600, 20, { weight: 600, color: DIM });
  let ax = 40;
  const shown = d.achievements.slice(0, 5);
  for (const a of shown) {
    ctx.font = font(18, 700);
    const w = Math.min(220, ctx.measureText(a.name).width + 64);
    panel(ctx, ax, 524, w, 44, { r: 22 });
    ctx.font = `24px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", ${CARD_FONT}`;
    ctx.textAlign = "left";
    ctx.fillStyle = "#fff";
    ctx.fillText(a.icon, ax + 12, 555);
    fitText(ctx, a.name, ax + 48, 553, w - 60, 18, { weight: 700 });
    ax += w + 10;
  }
  if (d.achievements.length > shown.length) fitText(ctx, `+${d.achievements.length - shown.length} more`, ax + 4, 553, 160, 18, { weight: 700, color: DIM });
}

const CARD_DRAW = { match: drawMatchCard, trophy: drawTrophyCard, season: drawSeasonCard };

// ---- The share pop-up ----

/**
 * Opens the card pop-up. opts: { kind: "match"|"trophy"|"season", path: "/cards/...", ref: what the
 * server needs to rebuild the card ("12", "user:5", "user:year:2026"), file: download name }.
 */
async function openShareCard(opts) {
  let dialog = document.getElementById("share-card-dialog");
  if (dialog) dialog.remove();
  const canvas = el("canvas", { width: CARD_W, height: CARD_H, class: "share-canvas", role: "img", "aria-label": "Card preview" });
  const status = el("p", { class: "muted small", role: "status" });
  const error = el("p", { class: "error", role: "alert" });
  const periodBox = el("div", { class: "row", hidden: true });
  const actions = el("div", { class: "row share-actions" });
  const discordBox = el("div", { class: "share-discord", hidden: true });
  dialog = el("dialog", { id: "share-card-dialog", class: "modal share-modal", "aria-labelledby": "share-card-title" },
    el("div", { class: "modal-head" },
      el("h2", { id: "share-card-title" }, "Share card"),
      el("button", { type: "button", class: "small secondary", "aria-label": "Close", onclick: () => dialog.close() }, "✕")),
    periodBox, el("div", { class: "share-preview" }, canvas), error, actions, discordBox, status);
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();

  let data = null;
  let ref = opts.ref;
  let saved = null; // { token, url } once uploaded; made again if the card changes
  const ctx = canvas.getContext("2d");

  async function draw(path) {
    error.textContent = "";
    status.textContent = "Making your card…";
    try {
      data = await api(path);
      if (opts.kind === "season") ref = `${opts.username}:${data.period.key}`;
      ctx.clearRect(0, 0, CARD_W, CARD_H);
      await CARD_DRAW[opts.kind](ctx, data);
      saved = null;
      status.textContent = "";
    } catch (err) {
      error.textContent = err.message;
      status.textContent = "";
    }
  }
  await draw(opts.path);
  if (!data) return;

  // Season recaps: pick the year, last 90 days, all time, or a host series season.
  if (opts.kind === "season" && data.periods) {
    const select = el("select", { "aria-label": "Recap period" }, ...data.periods.map((p) => el("option", { value: p.key, selected: p.key === data.period.key }, p.label)));
    select.addEventListener("change", async () => {
      await draw(`${opts.path.split("?")[0]}?period=${encodeURIComponent(select.value)}`);
    });
    periodBox.replaceChildren(el("label", { class: "inline" }, "Period ", select));
    periodBox.hidden = false;
  }

  const blob = () => new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  const file = () => `${opts.file}${opts.kind === "season" && data.period ? `-${data.period.key.replace(/[^a-z0-9]+/gi, "-")}` : ""}.png`;
  async function upload() {
    if (saved) return saved;
    const res = await fetch(`/api/cards?kind=${opts.kind}&ref=${encodeURIComponent(ref)}`, { method: "POST", body: await blob(), credentials: "same-origin", headers: { "Content-Type": "image/png" } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return (saved = body);
  }
  const run = (fn) => async (e) => {
    const b = e.currentTarget;
    error.textContent = status.textContent = "";
    b.disabled = true;
    try { await fn(); } catch (err) { error.textContent = err.message; } finally { b.disabled = false; }
  };

  actions.append(el("button", { type: "button", onclick: run(async () => {
    const url = URL.createObjectURL(await blob());
    const a = el("a", { href: url, download: file() });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    status.textContent = "Card downloaded.";
  }) }, "Download"));
  if (navigator.clipboard && window.ClipboardItem)
    actions.append(el("button", { type: "button", class: "secondary", onclick: run(async () => {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob() })]);
      status.textContent = "Card copied. Paste it into Discord, X or anywhere else.";
    }) }, "Copy image"));

  let targets = null;
  try { targets = await api("/cards/discord-targets"); } catch { /* logged out */ }
  if (!targets) {
    status.textContent = "Log in to get a share link or post the card to Discord.";
    return;
  }
  actions.append(el("button", { type: "button", class: "secondary", onclick: run(async () => {
    const s = await upload();
    try { await navigator.clipboard.writeText(s.url); status.textContent = `Share link copied: ${s.url}`; } catch { status.textContent = `Share link: ${s.url}`; }
  }) }, "Copy share link"));
  if (targets.bot) actions.append(el("button", { type: "button", class: "secondary", onclick: () => { discordBox.hidden = !discordBox.hidden; } }, "Post to Discord"));
  if (!targets.bot) return;

  // Post to Discord: DM to yourself, your alert channel, or a channel in a server you manage.
  if (!targets.linked) {
    discordBox.append(el("p", { class: "muted" }, "Connect your Discord account first: ", el("a", { href: "/settings#discord" }, "Settings > Discord"), "."));
    return;
  }
  const where = el("select", { "aria-label": "Where to post" },
    el("option", { value: "dm" }, "Send it to me (Discord DM)"),
    targets.alert_channel ? el("option", { value: "alert" }, `My alert channel (${targets.alert_channel})`) : null,
    el("option", { value: "channel" }, "A channel in a server I manage…"));
  const server = el("select", { "aria-label": "Server", hidden: true });
  const channel = el("select", { "aria-label": "Channel", hidden: true });
  const hint = el("p", { class: "muted small", hidden: true });
  let serversLoaded = false;
  async function loadChannels() {
    channel.replaceChildren(el("option", { value: "" }, "Loading channels…"));
    try {
      const d = await api(`/discord/servers/${server.value}/channels`);
      channel.replaceChildren(...d.channels.map((c) => el("option", { value: c.id }, `#${c.name}`)));
    } catch (err) { channel.replaceChildren(); error.textContent = err.message; }
  }
  where.addEventListener("change", async () => {
    const pick = where.value === "channel";
    server.hidden = channel.hidden = !pick;
    hint.hidden = true;
    if (!pick || serversLoaded) return;
    serversLoaded = true;
    try {
      const d = await api("/discord/servers");
      if (!d.servers.length) {
        server.hidden = channel.hidden = true;
        hint.hidden = false;
        hint.replaceChildren(d.needs_reconnect ? "Reconnect Discord in Settings once so the site can see your servers. " : "None of the servers you manage have the site's bot yet. ",
          d.bot_invite ? el("a", { href: d.bot_invite, target: "_blank", rel: "noopener" }, "Add the bot to your server") : "");
        return;
      }
      server.replaceChildren(...d.servers.map((s) => el("option", { value: s.id }, s.name)));
      await loadChannels();
    } catch (err) { error.textContent = err.message; }
  });
  server.addEventListener("change", loadChannels);
  discordBox.append(el("div", { class: "row" }, where, server, channel,
    el("button", { type: "button", onclick: run(async () => {
      const s = await upload();
      const body = { target: where.value };
      if (where.value === "channel") {
        if (!server.value || !channel.value) throw new Error("Pick a server and a channel.");
        Object.assign(body, { guild_id: server.value, channel_id: channel.value });
      }
      const r = await api(`/cards/${s.token}/discord`, { method: "POST", body });
      status.textContent = `Posted to ${r.where}.`;
    }) }, "Post")), hint);
}

/** A "Share" button that opens the card pop-up. */
function shareCardButton(opts, label = "Share card", cls = "small secondary") {
  return el("button", { type: "button", class: cls, onclick: () => openShareCard(opts) }, label);
}
