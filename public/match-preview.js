// Match preview and head-to-head (GET /matches/:id/preview): the match page's Preview tab and the
// Storylines box on the Watch page's cast cards. Needs app.js (el, picture, playerLink, formatDate).

const PREVIEW_TABS = [["tape", "Tale of the tape"], ["h2h", "Head-to-head"], ["form", "Recent form"], ["players", "Top players"]];

const pvName = (t) => (t.solo_user_id ? t.name : t.tag);
const pvKd = (k, d) => (d ? k / d : k).toFixed(2);
const pvRec = (r) => `${r.wins}-${r.losses}`;
const pvMaps = (r) => `${r.maps_won}-${r.maps_lost}`;
const pvMin = (s) => { const v = Math.round(s); return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, "0")}`; };

/** W/L dots, newest on the left. */
function pvFormDots(form, align) {
  if (!form.length) return el("span", { class: "muted small" }, "No matches yet");
  return el("span", { class: `pv-dots ${align || ""}` }, ...form.map((f) => el("a", {
    class: `pv-dot ${f.won ? "w" : "l"}`, href: `/match?id=${f.match_id}`,
    title: `${f.won ? "Won" : "Lost"} ${f.score}${f.forfeit ? " (forfeit)" : ""} vs ${f.opponent ? f.opponent.name : "?"} · ${f.event_name}`,
  }, f.won ? "W" : "L")));
}

function pvStreak(s) {
  if (!s) return "–";
  return el("span", { class: s.type === "W" ? "pos" : "neg" }, `${s.type}${s.n}`);
}

/** The ready-made talking points, as a list. */
function previewStorylines(p) {
  if (!p.storylines.length) return el("p", { class: "muted" }, "Nothing to talk about yet. Storylines appear once these teams have played some matches.");
  return el("ul", { class: "pv-stories" }, ...p.storylines.map((s) => el("li", {}, s)));
}

/** Side-by-side numbers: left value, label, right value. The better side is highlighted. */
function pvTape(p) {
  const [a, b] = p.teams;
  const rows = [];
  const row = (label, va, vb, better) => {
    const cls = (side) => (better === side ? "pv-better" : "");
    rows.push(el("div", { class: "pv-row" }, el("div", { class: `pv-l ${cls("a")}` }, va), el("div", { class: "pv-label" }, label), el("div", { class: `pv-r ${cls("b")}` }, vb)));
  };
  const cmp = (x, y) => (x > y ? "a" : y > x ? "b" : null);
  const pct = (r) => (r.played ? r.wins / r.played : -1);
  row("Record", pvRec(a.record), pvRec(b.record), cmp(pct(a.record), pct(b.record)));
  row("Maps", pvMaps(a.record), pvMaps(b.record), cmp(a.record.maps_won - a.record.maps_lost, b.record.maps_won - b.record.maps_lost));
  if (a.event_record.played || b.event_record.played) row("This event", pvRec(a.event_record), pvRec(b.event_record), cmp(pct(a.event_record), pct(b.event_record)));
  if (a.standing || b.standing) {
    const st = (t) => !t.standing ? "–" : `${t.standing.place} of ${t.standing.of}${t.standing.group ? ` (Group ${String.fromCharCode(64 + t.standing.group)})` : ""}${t.standing.points !== null ? ` · ${t.standing.points} pts` : ""}`;
    row("Table", st(a), st(b), a.standing && b.standing && a.standing.group === b.standing.group ? cmp(-a.standing.place, -b.standing.place) : null);
  }
  if (a.seed || b.seed) row("Seed", a.seed ? `No. ${a.seed}` : "–", b.seed ? `No. ${b.seed}` : "–", a.seed && b.seed ? cmp(-a.seed, -b.seed) : null);
  row("Streak", pvStreak(a.streak), pvStreak(b.streak), null);
  row("Last 5", pvFormDots(a.form, "right"), pvFormDots(b.form), cmp(a.form.filter((f) => f.won).length, b.form.filter((f) => f.won).length));
  const modes = p.single_mode ? [p.single_mode] : ["hardpoint", "snd", "hijack"];
  for (const m of modes) {
    const x = a.modes[m], y = b.modes[m];
    if (!x.won && !x.lost && !y.won && !y.lost) continue;
    const r = (v) => (v.won + v.lost ? v.won / (v.won + v.lost) : -1);
    row(`${p.mode_names[m]} maps`, `${x.won}-${x.lost}`, `${y.won}-${y.lost}`, cmp(r(x), r(y)));
  }
  const h = p.h2h;
  row("Head-to-head", String(h.wins[a.id] || 0), String(h.wins[b.id] || 0), cmp(h.wins[a.id] || 0, h.wins[b.id] || 0));
  return el("div", { class: "pv-tape" },
    el("div", { class: "pv-row pv-head" },
      el("div", { class: "pv-l" }, pvTeamHead(a, "right")), el("div", { class: "pv-label" }, ""), el("div", { class: "pv-r" }, pvTeamHead(b))),
    ...rows);
}

function pvTeamHead(t, align) {
  const pic = t.solo_user_id ? picture("user", t.solo_user_id, t.solo_avatar_at, t.name, 40) : picture("team", t.id, t.logo_at, t.tag, 40);
  const name = t.solo_user_id ? playerLink(t.name) : el("a", { href: `/team?id=${t.id}` }, t.name);
  return el("div", { class: `pv-team ${align || ""}` }, align === "right" ? null : pic, el("strong", {}, name), align === "right" ? pic : null);
}

function pvHeadToHead(p) {
  const [a, b] = p.teams;
  const h = p.h2h;
  if (!h.played) return el("p", { class: "muted" }, `${pvName(a)} and ${pvName(b)} have never played each other on the site. This is the first meeting.`);
  const wa = h.wins[a.id] || 0, wb = h.wins[b.id] || 0;
  const summary = el("div", { class: "pv-h2h-sum" },
    el("div", {}, el("div", { class: "stat-value" }, String(wa)), el("div", { class: "stat-label" }, `${pvName(a)} wins`)),
    el("div", {}, el("div", { class: "stat-value" }, String(h.played)), el("div", { class: "stat-label" }, h.played === 1 ? "meeting" : "meetings")),
    el("div", {}, el("div", { class: "stat-value" }, String(wb)), el("div", { class: "stat-label" }, `${pvName(b)} wins`)));
  const maps = el("p", { class: "muted small center" }, `Maps: ${pvName(a)} ${h.maps[a.id] || 0} - ${h.maps[b.id] || 0} ${pvName(b)}`);
  const list = el("div", { class: "table-wrap" }, el("table", { class: "stat-table" },
    el("thead", {}, el("tr", {}, el("th", {}, "Date"), el("th", {}, "Event"), el("th", { class: "num" }, pvName(a)), el("th", { class: "num" }, pvName(b)), el("th", {}, "Winner"), el("th", {}, ""))),
    el("tbody", {}, ...h.matches.map((m) => el("tr", {},
      el("td", {}, formatDate(m.at)),
      el("td", {}, el("a", { href: `/event?id=${m.event_id}` }, m.event_name), el("div", { class: "muted small" }, m.where)),
      el("td", { class: `num ${m.winner_id === a.id ? "pos" : ""}` }, String(m.score[a.id] ?? 0)),
      el("td", { class: `num ${m.winner_id === b.id ? "pos" : ""}` }, String(m.score[b.id] ?? 0)),
      el("td", {}, m.winner_id === a.id ? pvName(a) : m.winner_id === b.id ? pvName(b) : "–", m.forfeit ? el("span", { class: "pill" }, "Forfeit") : null),
      el("td", {}, el("a", { class: "small", href: `/match?id=${m.match_id}` }, "Match page")))))));
  return el("div", {}, summary, maps, list, h.played > h.matches.length ? el("p", { class: "muted small" }, `Showing the last ${h.matches.length} of ${h.played}.`) : null);
}

function pvForm(p) {
  return el("div", { class: "lineup-cols" }, ...p.teams.map((t) => el("div", {},
    el("h3", {}, pvTeamHead(t)),
    t.form.length ? el("ol", { class: "pv-form-list" }, ...t.form.map((f) => el("li", {},
      el("span", { class: `pv-dot ${f.won ? "w" : "l"}` }, f.won ? "W" : "L"),
      el("div", { class: "grow" },
        el("a", { href: `/match?id=${f.match_id}` }, `${f.score} vs ${f.opponent ? f.opponent.name : "?"}`), f.forfeit ? el("span", { class: "pill" }, "Forfeit") : null,
        el("div", { class: "muted small" }, `${f.event_name} · ${formatDate(f.at)}`)))))
      : el("p", { class: "muted" }, "No finished matches yet."),
    t.best_maps.length ? el("p", { class: "muted small" }, "Best maps: ", t.best_maps.map((m) => `${m.map}${m.mode ? ` ${p.mode_names[m.mode] === "Search and Destroy" ? "S&D" : p.mode_names[m.mode]}` : ""} (${m.won}-${m.lost})`).join(", ")) : null)));
}

function pvPlayers(p) {
  const single = p.single_mode;
  const objCols = single ? [single] : ["hardpoint", "snd", "hijack"];
  const objHead = { hardpoint: ["Hill/map", "Hardpoint hill time per Hardpoint map"], snd: ["Plants+Def", "Search and Destroy plants and defuses"], hijack: ["Obj/map", "Hijack objective time per Hijack map"] };
  const objCell = (s, m) => {
    if (!s) return "–";
    if (m === "hardpoint") return s.hp_maps ? pvMin(s.hill_time / s.hp_maps) : "–";
    if (m === "snd") return s.snd_maps ? `${s.plants || 0}+${s.defuses || 0}` : "–";
    return s.hijack_maps ? pvMin(s.obj_time / s.hijack_maps) : "–";
  };
  const table = (t) => {
    const players = [...t.players].sort((x, y) => (y.stats ? y.stats.kills / Math.max(1, y.stats.deaths) : -1) - (x.stats ? x.stats.kills / Math.max(1, x.stats.deaths) : -1));
    const star = players.find((x) => x.stats && x.stats.maps >= 3);
    return el("div", {},
      el("h3", {}, pvTeamHead(t)),
      players.length ? el("div", { class: "table-wrap" }, el("table", { class: "stat-table" },
        el("thead", {}, el("tr", {}, el("th", {}, "Player"), el("th", { class: "num" }, "Maps"), el("th", { class: "num", title: "Kills divided by deaths" }, "K/D"),
          el("th", { class: "num", title: "Damage per map" }, "Dmg/map"), ...objCols.map((m) => el("th", { class: "num", title: objHead[m][1] }, objHead[m][0])))),
        el("tbody", {}, ...players.map((x) => el("tr", { class: x === star ? "pv-star" : "" },
          el("td", { class: "stat-player" }, el("strong", {}, x === star ? "★ " : "", x.ign || x.username),
            el("div", { class: "muted small" }, playerLink(x.username), x.role === "sub" ? " · sub" : "")),
          el("td", { class: "num" }, x.stats ? String(x.stats.maps) : "0"),
          el("td", { class: "num" }, x.stats ? pvKd(x.stats.kills, x.stats.deaths) : "–"),
          el("td", { class: "num" }, x.stats ? String(Math.round(x.stats.damage / x.stats.maps)) : "–"),
          ...objCols.map((m) => el("td", { class: "num" }, objCell(x.stats, m))))))))
        : el("p", { class: "muted" }, "No players picked yet."),
      star ? el("p", { class: "small" }, "★ Player to watch: ", el("strong", {}, star.ign || star.username), ` (${pvKd(star.stats.kills, star.stats.deaths)} K/D over ${star.stats.maps} maps)`) : null);
  };
  return el("div", {},
    el("p", { class: "muted small" }, `Confirmed scoreboard stats from league and tournament matches, for every team these players have played for${single ? `, ${p.mode_names[single]} only` : ""}. Expected lineups: tournament picks, or each team's active roster.`),
    el("div", { class: "lineup-cols" }, ...p.teams.map(table)));
}

/**
 * The whole preview with its own sub-tabs. opts.tab: which sub-tab; opts.onTab(key) when one is picked.
 */
function renderPreview(box, p, opts = {}) {
  if (!p || !p.ready) { box.replaceChildren(el("p", { class: "muted" }, p ? p.reason : "No preview yet.")); return; }
  const tab = PREVIEW_TABS.some(([k]) => k === opts.tab) ? opts.tab : "tape";
  const tabs = el("div", { class: "tabs sub", role: "tablist", "aria-label": "Preview sections" }, ...PREVIEW_TABS.map(([k, label]) => el("button", {
    type: "button", role: "tab", class: "small secondary" + (k === tab ? " active" : ""), "aria-selected": String(k === tab),
    onclick: () => { opts.tab = k; if (opts.onTab) opts.onTab(k); renderPreview(box, p, opts); },
  }, label)));
  let body;
  if (tab === "tape") body = el("div", {}, el("h3", {}, "Storylines"), previewStorylines(p), el("h3", {}, "Tale of the tape"), pvTape(p));
  else if (tab === "h2h") body = pvHeadToHead(p);
  else if (tab === "form") body = pvForm(p);
  else body = pvPlayers(p);
  box.replaceChildren(tabs, body);
}
