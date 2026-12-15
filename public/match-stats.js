// The match page's Stats tab: each player's kills, deaths, damage and objective stats on every map
// played, typed in from the scoreboard by one team and confirmed by the other. Uses the match page's
// own helpers (data, tagOf, order, abOf, myTeam, involved, notice, load) and app.js.

let statsData = null;      // GET /matches/:id/stats
let statsView = "series";  // "series" or a map number
let statsEdit = null;      // { mode: "team" | "host", draft: { [map]: { [userId]: { field: string } } } } while typing
let statsSource = null;    // which version is shown while not final: a team id

const STAT_COLS = [
  { key: "kills", short: "K", label: "Kills" },
  { key: "deaths", short: "D", label: "Deaths" },
  { key: "damage", short: "Dmg", label: "Damage" },
];

async function loadStats() {
  if (!data || data.match.status !== "completed" || data.match.is_bye) { statsData = null; return; }
  try { statsData = await api(`/matches/${data.match.id}/stats`); } catch (e) { statsData = null; $("stats-error").textContent = e.message; }
}

/** The scoreboard shown when not typing: the confirmed one, else a team's version. */
function shownSheet() {
  const s = statsData;
  if (s.final) return { sheet: s.final, label: null };
  const teams = Object.keys(s.reports).map(Number);
  if (!teams.length) return null;
  const pick = teams.includes(statsSource) ? statsSource : teams.includes(s.report_team_id) ? s.report_team_id : teams[0];
  statsSource = pick;
  return { sheet: s.reports[pick].sheet, label: pick };
}

function colsFor(mode) {
  return [...STAT_COLS, ...(mode ? statsData.objective[mode].map((o) => ({ key: o.key, short: o.short, label: o.label, time: o.time })) : [])];
}

function kdText(k, d) { return d ? (k / d).toFixed(2) : k ? `${k}.00` : "–"; }

/** Totals over the maps of a sheet, per player. */
function seriesTotals(sheet) {
  const tot = {};
  for (const n of Object.keys(sheet)) {
    const map = statsData.maps.find((m) => String(m.n) === n);
    for (const [uid, line] of Object.entries(sheet[n])) {
      const t = (tot[uid] ??= { kills: 0, deaths: 0, damage: 0, maps: 0, hill_time: null, obj_time: null, plants: null, defuses: null });
      t.kills += line.kills; t.deaths += line.deaths; t.damage += line.damage; t.maps++;
      for (const o of statsData.objective[map.mode]) t[o.key] = (t[o.key] ?? 0) + line[o.key];
    }
  }
  return tot;
}

/** Impact ratings for the shown sheet: map number -> user id -> rating (or null). */
function shownRatings(label) {
  if (statsData.final) return statsData.ratings || {};
  return (statsData.reports[label] && statsData.reports[label].ratings) || {};
}
/** Each player's average rating over the maps with ratings (the series view). */
function seriesRatings(byMap) {
  const sum = {};
  for (const rows of Object.values(byMap)) for (const [uid, r] of Object.entries(rows)) {
    if (r === null || r === undefined) continue;
    const t = (sum[uid] ??= { s: 0, n: 0 });
    t.s += r; t.n++;
  }
  return Object.fromEntries(Object.entries(sum).map(([uid, t]) => [uid, t.s / t.n]));
}
/** The player with the highest rating (only when someone has one). */
function topRated(ratings) {
  let best = null;
  for (const [uid, r] of Object.entries(ratings || {})) if (r !== null && r !== undefined && (best === null || r > ratings[best])) best = uid;
  return best;
}

function playersOfTeam(teamId) { return statsData.players.filter((p) => p.team_id === teamId); }
function nameCell(p, mvp = false) {
  return el("td", { class: "stat-player" }, el("strong", {}, p.ign || p.username),
    mvp ? el("span", { class: "stat-mvp", title: "Highest Impact rating" }, "★ MVP") : null,
    el("div", { class: "muted small" }, playerLink(p.username)));
}

/** A team's table for one map (mode set) or the series (mode null). */
function teamStatTable(teamId, rows, mode, { editable = false, onInput, compare = null, highlightEmpty = false, ratings = null, mvp = null } = {}) {
  const cols = mode ? colsFor(mode) : [...STAT_COLS, { key: "kd", short: "K/D", label: "K/D ratio" }, { key: "pm", short: "+/-", label: "Kills minus deaths" }];
  if (!mode) cols.splice(3, 0); // series: K, D, Dmg, K/D, +/-
  const players = playersOfTeam(teamId);
  let headCols = mode && !editable ? [...cols.slice(0, 2), { key: "kd", short: "K/D", label: "K/D ratio" }, ...cols.slice(2)] : cols;
  if (ratings) headCols = [{ key: "rating", short: "Impact", label: "Impact rating (1.00 = lobby average)" }, ...headCols];
  const body = players.map((p) => {
    const line = rows ? rows[p.id] : null;
    return el("tr", {}, nameCell(p, String(p.id) === String(mvp)), ...headCols.map((c) => {
      if (editable) {
        const v = line && line[c.key] !== undefined ? line[c.key] : "";
        return el("td", { class: "num" }, el("input", {
          type: c.time ? "text" : "number", inputmode: c.time ? "text" : "numeric", min: 0, value: v,
          placeholder: c.time ? "m:ss" : "", class: (c.time ? "time" : "") + (highlightEmpty && v === "" ? " empty" : ""),
          "aria-label": `${p.ign || p.username} ${c.label.toLowerCase()}`,
          oninput: (e) => onInput(p.id, c.key, e.target.value),
        }));
      }
      if (!line) return el("td", { class: "num muted" }, "–");
      if (c.key === "rating") return el("td", { class: "num" }, ratingChip(ratings[p.id]));
      if (c.key === "kd") return el("td", { class: "num" }, kdText(line.kills, line.deaths));
      if (c.key === "pm") { const d = line.kills - line.deaths; return el("td", { class: `num ${d > 0 ? "pos" : d < 0 ? "neg" : ""}` }, d > 0 ? `+${d}` : String(d)); }
      const v = line[c.key];
      if (v === null || v === undefined) return el("td", { class: "num muted" }, "–");
      const other = compare && compare[p.id] ? compare[p.id][c.key] : undefined;
      const differs = compare && other !== v;
      return el("td", { class: "num" + (differs ? " stat-diff" : ""), title: differs ? `The other version says ${other === undefined ? "nothing" : c.time ? fmtTime(other) : other}` : null }, c.time ? fmtTime(v) : c.key === "damage" ? v.toLocaleString() : String(v));
    }));
  });
  const t = data.teams.find((x) => x.id === teamId);
  return el("div", { class: "stat-team" },
    el("h3", {}, t ? (t.solo_user_id ? t.name : `${t.name} `) : "?", t && !t.solo_user_id ? el("span", { class: "tag" }, t.tag) : null,
      abOf(teamId) ? el("span", { class: "pill live" }, `Team ${abOf(teamId)}`) : null),
    el("div", { class: "table-wrap" }, el("table", { class: "stat-table" + (editable ? " editing" : "") },
      el("thead", {}, el("tr", {}, el("th", {}, "Player"), ...headCols.map((c) => el("th", { class: "num", title: c.label }, c.short)))),
      el("tbody", {}, ...body))));
}

function mapTitle(m) {
  return [`Map ${m.n}`, data.mode_names[m.mode] || m.mode, m.map].filter(Boolean).join(" · ");
}
function mapScoreText(m) {
  if (!m.score) return null;
  const [x, y] = order();
  const sc = (id) => (id === data.match.team1_id ? m.score[0] : m.score[1]);
  return `${tagOf(x)} ${sc(x)}–${sc(y)} ${tagOf(y)}`;
}

/** Map picker: Series, Map 1, Map 2 ... */
function statPicker(hasSeries, onPick) {
  const opts = [...(hasSeries ? [["series", "Series"]] : []), ...statsData.maps.map((m) => [m.n, `Map ${m.n} · ${shortMode(m.mode)}`])];
  if (!hasSeries && statsView === "series") statsView = statsData.maps[0].n;
  return el("div", { class: "tabs sub", role: "tablist", "aria-label": "Show stats for" }, ...opts.map(([v, label]) => el("button", {
    type: "button", role: "tab", class: "small secondary" + (String(v) === String(statsView) ? " active" : ""), "aria-selected": String(String(v) === String(statsView)),
    onclick: () => { statsView = v; onPick(); },
  }, label)));
}
function shortMode(mode) { return { hardpoint: "HP", snd: "S&D", hijack: "Hijack" }[mode] || mode; }

/** A map's screenshot, with upload/replace/remove buttons. onUploaded runs after an upload (the editor reads it with AI). */
function shotBox(n, canUpload, onUploaded = null, onRead = null) {
  const at = statsData.shots[n];
  const box = el("div", { class: "stat-shot" });
  if (at) {
    const src = `/api/matches/${data.match.id}/stats/shots/${n}?v=${at}`;
    box.append(el("a", { href: src, target: "_blank", rel: "noopener" }, el("img", { src, alt: `Scoreboard screenshot, map ${n}`, loading: "lazy" })));
  }
  if (canUpload) {
    const err = el("span", { class: "error small" });
    box.append(el("div", { class: "row" },
      el("button", { type: "button", class: "small secondary", onclick: () => {
        const input = el("input", { type: "file", accept: IMAGE_TYPES });
        input.addEventListener("change", async () => {
          const file = input.files && input.files[0];
          if (!file) return;
          err.textContent = "";
          try {
            await uploadImage(`/matches/${data.match.id}/stats/shots/${n}`, await shrinkImage(file, { fit: true, maxWidth: 1600, maxHeight: 900 }));
            await loadStats();
            if (onUploaded) await onUploaded(); else renderStats();
          } catch (e) { err.textContent = e.message; }
        });
        input.click();
      } }, at ? "Replace screenshot" : onUploaded && statsData.can_read ? "Upload scoreboard screenshot" : "Add scoreboard screenshot"),
      at && onRead && statsData.can_read ? el("button", { type: "button", class: "small secondary", onclick: () => onRead() }, "Read it again") : null,
      at ? el("button", { type: "button", class: "small secondary", onclick: async () => {
        try { await api(`/matches/${data.match.id}/stats/shots/${n}`, { method: "DELETE" }); await loadStats(); renderStats(); } catch (e) { err.textContent = e.message; }
      } }, "Remove") : null, err));
  } else if (!at) box.append(el("p", { class: "muted small" }, "No screenshot."));
  return box;
}

function statusLine() {
  const s = statsData;
  const other = (id) => (id === data.match.team1_id ? data.match.team2_id : data.match.team1_id);
  if (s.status === "final") return el("p", { class: "notice" }, "Confirmed. These stats count on player profiles, team pages and the Rankings leaderboard.");
  if (s.status === "disputed") return el("p", { class: "error" }, "The two teams entered different stats. The host or an event admin will settle it. Either team can still change theirs to match.");
  if (s.status === "pending") return el("p", { class: "notice" }, `${tagOf(s.report_team_id)} entered these stats. Waiting for ${tagOf(other(s.report_team_id))} to confirm them.`);
  return null;
}

function renderStats() {
  const box = $("stats");
  if (!box) return;
  $("stats-error").textContent = "";
  const m = data.match;
  if (m.status !== "completed") { box.replaceChildren(el("p", { class: "muted" }, "Player stats can be entered once the match has a final score.")); return; }
  if (!statsData) { box.replaceChildren(el("p", { class: "muted" }, "Loading…")); return; }
  const s = statsData;
  if (!s.maps.length) { box.replaceChildren(el("p", { class: "muted" }, "No maps were played (a forfeit), so there are no stats.")); return; }
  if (!s.players.length) { box.replaceChildren(el("p", { class: "muted" }, "This match's lineups weren't saved, so stats can't be entered.")); return; }
  if (statsEdit) { renderStatsEditor(box); return; }

  const mine = s.viewer.lead_team_ids.find((id) => id === m.team1_id || id === m.team2_id) ?? null;
  const parts = [];
  const line = statusLine();
  if (line) parts.push(line);
  const shown = shownSheet();
  const [x, y] = order();
  // While two versions differ, the numbers that don't match are marked.
  const otherVersion = shown && !s.final ? Object.keys(s.reports).map(Number).find((t) => t !== shown.label) : undefined;
  const cmp = otherVersion !== undefined ? s.reports[otherVersion].sheet : null;
  if (!shown) parts.push(el("p", { class: "muted" }, "No stats yet."));
  else {
    if (!s.final) {
      const teams = Object.keys(s.reports).map(Number);
      parts.push(el("div", { class: "row" }, el("span", { class: "muted small" }, "Not confirmed yet. Showing"),
        teams.length > 1
          ? el("div", { class: "tabs sub inline" }, ...teams.map((t) => el("button", { type: "button", class: "small secondary" + (t === shown.label ? " active" : ""),
              onclick: () => { statsSource = t; renderStats(); } }, `${tagOf(t)}'s version`)))
          : el("strong", { class: "small" }, `${tagOf(shown.label)}'s version`)));
    }
    parts.push(statPicker(true, renderStats));
    if (statsView === "series") {
      const tot = seriesTotals(shown.sheet);
      const n = Object.keys(shown.sheet).length;
      const ratings = seriesRatings(shownRatings(shown.label));
      const mvp = topRated(ratings);
      parts.push(el("p", { class: "muted small" }, `Totals over ${n} map${n === 1 ? "" : "s"} with stats${n < s.maps.length ? ` (of ${s.maps.length} played)` : ""}. Impact is the average over those maps. `, impactHelpLink()),
        teamStatTable(x, tot, null, { compare: cmp && seriesTotals(cmp), ratings, mvp }), teamStatTable(y, tot, null, { compare: cmp && seriesTotals(cmp), ratings, mvp }));
      if (cmp) parts.push(el("p", { class: "muted small" }, "Numbers that don't match the other version are outlined. On a computer, hover over one to see the other team's number."));
    } else {
      const map = s.maps.find((q) => String(q.n) === String(statsView));
      const rows = shown.sheet[String(map.n)];
      parts.push(el("p", { class: "muted small" }, mapTitle(map), mapScoreText(map) ? ` · ${mapScoreText(map)}` : ""));
      if (!rows) parts.push(el("p", { class: "muted" }, "No stats for this map."));
      else {
        const c = cmp ? cmp[String(map.n)] || {} : null;
        const ratings = shownRatings(shown.label)[String(map.n)] || {};
        const mvp = topRated(ratings);
        parts.push(teamStatTable(x, rows, map.mode, { compare: c, ratings, mvp }), teamStatTable(y, rows, map.mode, { compare: c, ratings, mvp }),
          el("p", { class: "muted small" }, "Impact: 1.00 is the average player in this map. ", impactHelpLink()));
      }
      parts.push(shotBox(map.n, s.status !== "final" ? mine !== null && !s.viewer.banned : s.viewer.can_settle));
    }
  }

  // Actions.
  const actions = [];
  if (mine !== null && !s.viewer.banned && s.status !== "final") {
    const theirs = Object.keys(s.reports).map(Number).find((t) => t !== mine);
    const own = s.reports[mine];
    const label = own ? "Change your stats" : theirs ? "Check and confirm" : s.can_read ? "Upload scoreboards" : "Enter stats";
    actions.push(el("button", { type: "button", onclick: () => {
      const base = own ? own.sheet : theirs ? s.reports[theirs].sheet : {};
      statsEdit = { mode: "team", draft: toDraft(base), compare: theirs ? s.reports[theirs].sheet : null };
      if (statsView === "series") statsView = s.maps[0].n;
      renderStats();
    } }, label));
  }
  if (s.viewer.can_settle) {
    const teams = Object.keys(s.reports).map(Number);
    const host = el("div", { class: "host-box" }, el("h3", {}, "Host tools"),
      el("p", { class: "muted small" }, "Use one team's version, type the stats in yourself, or clear them so the teams can start again."),
      el("div", { class: "row" },
        ...teams.map((t) => el("button", { type: "button", class: "small", onclick: () =>
          statsAct(() => api(`/matches/${m.id}/stats/final`, { method: "POST", body: { use_team_id: t } }), "Stats saved as final.") }, `Use ${tagOf(t)}'s stats`)),
        el("button", { type: "button", class: "small secondary", onclick: () => {
          const base = s.final || (shown ? shown.sheet : {});
          statsEdit = { mode: "host", draft: toDraft(base) };
          if (statsView === "series") statsView = s.maps[0].n;
          renderStats();
        } }, s.final ? "Edit stats" : "Enter stats"),
        s.status ? el("button", { type: "button", class: "small secondary", onclick: () => {
          if (confirm("Clear this match's player stats (both teams' versions)?")) statsAct(() => api(`/matches/${m.id}/stats`, { method: "DELETE" }), "Stats cleared.");
        } }, "Clear stats") : null));
    actions.push(host);
  } else if (s.viewer.is_official && involved() && s.status === "disputed") {
    actions.push(el("p", { class: "muted small" }, "You play in this match, so another host or event admin settles its stats."));
  }
  if (!data.viewer.logged_in && s.status !== "final") parts.push(el("p", { class: "muted small" }, "Log in as a team's owner, captain or coach to enter stats."));
  box.replaceChildren(...parts, ...(actions.length ? [el("div", { class: "stat-actions" }, ...actions)] : []));
}

async function statsAct(fn, msg) {
  $("stats-error").textContent = "";
  try { await fn(); statsEdit = null; await loadStats(); renderStats(); if (msg) notice(msg); } catch (e) { $("stats-error").textContent = e.message; }
}

// ---- Typing the scoreboards in ----
function toDraft(sheet) {
  const d = {};
  for (const [n, rows] of Object.entries(sheet || {})) {
    const map = statsData.maps.find((m) => String(m.n) === n);
    if (!map) continue;
    d[n] = {};
    for (const [uid, line] of Object.entries(rows)) {
      d[n][uid] = {};
      for (const c of colsFor(map.mode)) d[n][uid][c.key] = line[c.key] === null || line[c.key] === undefined ? "" : c.time ? fmtTime(line[c.key]) : String(line[c.key]);
    }
  }
  return d;
}

/** The draft as numbers to send. Times like 1:23 become seconds; "" stays "" (the server says what's missing). */
function fromDraft(draft) {
  const out = {};
  for (const map of statsData.maps) {
    const rows = draft[String(map.n)];
    if (!rows || !Object.values(rows).some((line) => Object.values(line).some((v) => String(v).trim() !== ""))) continue;
    out[map.n] = {};
    for (const p of statsData.players) {
      const line = rows[p.id] || {};
      out[map.n][p.id] = {};
      for (const c of colsFor(map.mode)) {
        const raw = String(line[c.key] ?? "").trim();
        out[map.n][p.id][c.key] = raw === "" ? "" : c.time ? parseTime(raw) : Number(raw);
      }
    }
  }
  return out;
}

/** True when every box of a map is filled in for every player. */
function mapComplete(draft, map) {
  const rows = draft[String(map.n)];
  if (!rows) return false;
  return statsData.players.every((p) => colsFor(map.mode).every((c) => String((rows[p.id] || {})[c.key] ?? "").trim() !== ""));
}

function sameSheet(a, b) {
  if (!b) return false;
  const norm = (s) => JSON.stringify(Object.keys(s).sort().map((n) => [n, Object.keys(s[n]).sort().map((u) => [u, colsFor(statsData.maps.find((m) => String(m.n) === String(n)).mode).map((c) => s[n][u][c.key])])]));
  try { return norm(a) === norm(b); } catch { return false; }
}

function renderStatsEditor(box) {
  const s = statsData;
  const ed = statsEdit;
  const [x, y] = order();
  const map = s.maps.find((q) => String(q.n) === String(statsView)) || s.maps[0];
  statsView = map.n;
  const rows = (ed.draft[String(map.n)] ??= {});
  const onInput = (uid, key, v) => { (rows[uid] ??= {})[key] = v; label(); };
  ed.reads ??= {};
  const readNote = el("p", { class: "small", role: "status" });
  const lastRead = ed.reads[map.n];
  if (lastRead) {
    const bits = [];
    if (lastRead.missing.length) bits.push(`Couldn't find ${lastRead.missing.length} player${lastRead.missing.length === 1 ? "" : "s"} on the scoreboard`);
    if (lastRead.unmatched.length) bits.push(`didn't recognise ${lastRead.unmatched.map((x) => `"${x}"`).join(", ")}`);
    readNote.className = bits.length || !mapComplete(ed.draft, map) ? "error small" : "notice small";
    readNote.textContent = bits.length || !mapComplete(ed.draft, map)
      ? `Read by AI. ${bits.join(", ")}${bits.length ? ". " : ""}Fill in the empty boxes, and check the numbers against the screenshot.`
      : "Read by AI. Every box is filled in. Check the numbers against the screenshot.";
  }
  // Reads the map's screenshot with AI, fills in its boxes, and sends the team's stats once every map is filled.
  const read = async () => {
    readNote.className = "muted small";
    readNote.textContent = "Reading the scoreboard…";
    $("stats-error").textContent = "";
    try {
      const r = await api(`/matches/${data.match.id}/stats/read/${map.n}`, { method: "POST", body: {} });
      const cols = colsFor(map.mode);
      const fresh = {};
      for (const p of statsData.players) {
        const line = r.lines[p.id] || {};
        fresh[p.id] = {};
        for (const c of cols) fresh[p.id][c.key] = line[c.key] === undefined ? "" : c.time ? fmtTime(line[c.key]) : String(line[c.key]);
      }
      ed.draft[String(map.n)] = fresh;
      ed.reads[map.n] = { missing: r.missing, unmatched: r.unmatched };
      // Hands-free: once every played map is filled in, a team's first version goes to the other team.
      if (ed.mode === "team" && !ed.compare && statsData.maps.every((m) => mapComplete(ed.draft, m))) {
        await sendDraft(true);
        return;
      }
      const next = statsData.maps.find((m) => !mapComplete(ed.draft, m) && !statsData.shots[m.n]);
      if (mapComplete(ed.draft, map) && next) statsView = next.n;
      renderStats();
    } catch (e) {
      readNote.className = "error small";
      readNote.textContent = e.message;
    }
  };
  const send = el("button", { type: "button" });
  const count = el("p", { class: "muted small" });
  const label = () => {
    const done = Object.keys(fromDraft(ed.draft)).length;
    count.textContent = `${done} of ${s.maps.length} map${s.maps.length === 1 ? "" : "s"} filled in.`;
    if (ed.mode === "host") { send.textContent = "Save as final"; return; }
    send.textContent = ed.compare ? (sameSheet(fromDraft(ed.draft), ed.compare) ? "Confirm these stats" : "Send different stats") : "Send stats";
  };
  const sendDraft = async (auto) => {
    const maps = fromDraft(ed.draft);
    if (!Object.keys(maps).length) { $("stats-error").textContent = "Enter the stats for at least one map."; return; }
    if (ed.mode === "team" && ed.compare && !sameSheet(maps, ed.compare) &&
        !confirm("Your stats don't match the other team's. Send yours anyway? If they still differ, the host or an event admin settles it.")) return;
    const path = ed.mode === "host" ? `/matches/${data.match.id}/stats/final` : `/matches/${data.match.id}/stats`;
    statsAct(async () => {
      const r = await api(path, { method: "POST", body: { maps } });
      statsView = "series";
      notice(ed.mode === "host" ? "Stats saved as final." : r.state === "confirmed" ? "Confirmed. The stats now count on profiles and leaderboards."
        : r.state === "disputed" ? "Your stats don't match theirs, so the host or an event admin will settle it."
        : auto ? "Every scoreboard was read, so your stats were sent. The other team confirms them next. You can still change them until then."
        : "Stats sent. The other team confirms them next.");
    });
  };
  send.onclick = () => sendDraft(false);
  label();
  const objHelp = statsData.objective[map.mode].map((o) => o.label + (o.time ? " as minutes:seconds (1:23)" : "")).join(", ");
  box.replaceChildren(
    el("p", { class: "muted small" }, ed.mode === "host" ? "Type the stats in from the scoreboards. Saving makes them final."
      : ed.compare ? "The other team's numbers are filled in. Check every map against the scoreboard, then confirm. Change anything that's wrong to send your own version."
      : s.can_read ? "Upload each map's end-of-map scoreboard screenshot and the AI fills in every player's stats. Once every map is filled in, your stats go to the other team to confirm. You can type or fix any number yourself."
      : "Type each player's numbers from the end-of-map scoreboard. Leave a map empty if you don't have its scoreboard. The other team confirms."),
    statPicker(false, () => renderStats()),
    el("p", { class: "muted small" }, mapTitle(map), mapScoreText(map) ? ` · ${mapScoreText(map)}` : "", ` · Kills, deaths, damage and ${objHelp}.`),
    teamStatTable(x, rows, map.mode, { editable: true, onInput, highlightEmpty: !!lastRead }),
    teamStatTable(y, rows, map.mode, { editable: true, onInput, highlightEmpty: !!lastRead }),
    shotBox(map.n, true, read, read),
    readNote,
    count,
    el("div", { class: "row" }, send,
      el("button", { type: "button", class: "secondary", onclick: () => { statsEdit = null; statsView = "series"; renderStats(); } }, "Cancel")));
}
