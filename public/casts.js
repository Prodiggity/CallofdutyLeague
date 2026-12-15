// Casts of matches and events, shared by the Watch page, match pages and event pages (needs app.js).
// Each cast comes from the API's shape() in src/casts.ts.

const castWhen = (ms) => new Date(ms).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** A <input type="datetime-local"> value for a time, in the viewer's time zone. */
function castLocalInput(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "[ABC] vs [XYZ]" (team tags, or player names in 1v1) or the event cast's name. */
function castName(k) {
  if (!k.match) return k.title;
  const side = (t) => (!t ? "TBD" : t.solo_user_id ? t.name : t.tag);
  return `${side(k.match.team1)} vs ${side(k.match.team2)}`;
}

function castTeam(t) {
  if (!t) return el("span", { class: "muted" }, "To be decided");
  return el("span", { class: "cast-team" },
    t.solo_user_id ? picture("user", t.solo_user_id, t.avatar_at, t.name, 28) : picture("team", t.id, t.logo_at, t.tag, 28),
    el("span", { class: "tname" }, t.solo_user_id ? t.name : t.name));
}

/** Where the stream is: "twitch.tv/name", "YouTube" or "Kick". */
function castStreamText(k) {
  if (k.channel) return `twitch.tv/${k.channel}`;
  if (k.stream_url) return /kick\.com/i.test(k.stream_url) ? "Kick" : "YouTube";
  return null;
}

/** The address of Twitch's player for the cast's stream, or null when it isn't on Twitch (YouTube/Kick casts link out). */
function castEmbedSrc(k, { autoplay = false } = {}) {
  if (!k.channel) return null;
  return `https://player.twitch.tv/?channel=${encodeURIComponent(k.channel)}&parent=${encodeURIComponent(location.hostname)}&muted=true&autoplay=${autoplay}`;
}

/** The cast's Twitch stream as a player on the page (16:9), or a "watch it on YouTube/Kick" box. */
function castPlayer(k, { autoplay = false } = {}) {
  const src = castEmbedSrc(k, { autoplay });
  if (!src) {
    return el("div", { class: "twitch-frame off" },
      el("div", { style: "text-align:center;padding:12px" },
        el("p", {}, "This cast streams on ", /kick\.com/i.test(k.stream_url || "") ? "Kick" : "YouTube", "."), castWatchButton(k, true)));
  }
    return el("div", { class: "twitch-frame" },
    el("iframe", { src, title: `${castName(k)} on Twitch`, allowfullscreen: true, loading: "lazy",
      allow: "autoplay; fullscreen; encrypted-media; picture-in-picture", referrerpolicy: "strict-origin-when-cross-origin" }));
}

function castLiveBadge(k) {
  if (k.live) return el("span", { class: "pill on-air", title: "Live on Twitch now" }, "● LIVE");
  if (k.on_air) return el("span", { class: "pill live" }, "On now");
  return null;
}

function castWatchButton(k, small = true, opts2 = {}) {
  if (!k.watch_url) return null;
  return el("a", { class: `button${small ? " small" : ""}${opts2.secondary ? " secondary" : ""}`, href: k.watch_url, target: "_blank", rel: "noopener noreferrer nofollow" },
    k.channel ? "Watch on Twitch" : /kick\.com/i.test(k.stream_url) ? "Watch on Kick" : "Watch on YouTube");
}

function castCasterList(k) {
  if (!k.casters.length) return el("span", { class: "pill pending" }, "🎙 Caster wanted");
  return el("span", { class: "cast-casters" }, "🎙 ",
    ...k.casters.flatMap((x, i) => [i ? (i === k.casters.length - 1 ? " & " : ", ") : null, playerLink(x.username)]));
}

function castTimeText(k) {
  if (k.starts_at) return castWhen(k.starts_at);
  return k.match ? "Time to be set (when the match is played)" : "Time to be set";
}

/**
 * One cast as a card. opts: { showEvent, viewer: { caster, id }, onClaim(k), extra: element under it }.
 */
function castCard(k, opts = {}) {
  const ev = k.event;
  const head = el("div", { class: "cast-head" },
    el("strong", { class: "cast-time" }, castTimeText(k)),
    castLiveBadge(k));
  const what = k.match && opts.hideTeams ? null : k.match
    ? el("div", { class: "cast-match" }, castTeam(k.match.team1), castTeam(k.match.team2))
    : el("div", { class: "cast-title" }, k.title);
  const meta = el("p", { class: "muted small", style: "margin:0" },
    ...(opts.showEvent ? [el("a", { href: `/event?id=${ev.id}` }, ev.name), " · "] : []),
    k.match ? k.match.where : "Whole event",
    castStreamText(k) ? ` · ${castStreamText(k)}` : "");
  const actions = el("div", { class: "row cast-actions" },
    opts.watchHere && (k.on_air || k.live) && castEmbedSrc(k) ? el("button", { type: "button", class: "small", onclick: () => opts.watchHere(k) }, "Watch here") : null,
    castWatchButton(k, true, { secondary: !!(opts.watchHere && (k.on_air || k.live) && castEmbedSrc(k)) }),
    k.match && !opts.hideMatchLink ? el("a", { class: "button small secondary", href: `/match?id=${k.match.id}#watch` }, "Match page") : null,
    // Casters' prep: the match preview (records, form, head-to-head, top players).
    k.match && opts.preview && k.match.status === "pending" && k.match.team1 && k.match.team2
      ? el("a", { class: "button small secondary", href: `/match?id=${k.match.id}#preview` }, "📋 Preview") : null,
    opts.onClaim && opts.viewer && opts.viewer.caster && !k.casters.some((x) => x.id === opts.viewer.id) && k.casters.length < 3
      ? el("button", { type: "button", class: "small", onclick: () => opts.onClaim(k) }, k.casters.length ? "Join as caster" : "✅ Accept")
      : null,
    // A cast asking for a caster ("Caster wanted"): any caster can accept it straight away.
    opts.onAccept && opts.viewer && opts.viewer.caster && k.needs_caster && !(k.match && opts.viewer.playing && opts.viewer.playing(k))
      ? el("button", { type: "button", class: "small", onclick: () => opts.onAccept(k) }, "✅ Accept")
      : null);
  return el("div", { class: `card cast-card${k.on_air ? " on-air" : ""}${k.needs_caster ? " needs" : ""}` },
    el("div", { class: "cast-body" }, head, what, meta, opts.preview ? castStories(k) : null),
    el("div", { class: "cast-foot" }, el("div", {}, castCasterList(k)), actions, opts.extra || null));
}

/**
 * "Storylines" for casters on a match cast: talking points from the match preview, loaded when opened.
 * Needs public/match-preview.js on the page.
 */
function castStories(k) {
  if (!k.match || k.match.status !== "pending" || !k.match.team1 || !k.match.team2 || typeof previewStorylines !== "function") return null;
  const body = el("div", {}, el("p", { class: "muted small" }, "Loading…"));
  let loaded = false;
  const box = el("details", { class: "cast-stories", ontoggle: async () => {
    if (!box.open || loaded) return;
    loaded = true;
    try {
      const p = await api(`/matches/${k.match.id}/preview`);
      body.replaceChildren(p.ready ? previewStorylines(p) : el("p", { class: "muted small" }, p.reason),
        el("a", { class: "small", href: `/match?id=${k.match.id}#preview` }, "Full preview: tale of the tape, head-to-head, form and top players"));
    } catch (err) { loaded = false; body.replaceChildren(el("p", { class: "error small" }, err.message)); }
  } }, el("summary", {}, "🎙 Storylines"), body);
  return box;
}

/**
 * Controls for the host and the cast's casters: add/remove casters, stream, time, leave, remove.
 * opts: { canManage, me (viewer id), onDone(message) , onError(message) }
 */
function castControls(k, opts) {
  const mine = opts.me && k.casters.some((x) => x.id === opts.me);
  if (!opts.canManage && !mine) return null;
  const run = async (fn, msg) => { try { await fn(); await opts.onDone(msg); } catch (err) { opts.onError(err.message); } };
  const box = el("div", { class: "cast-controls" });
  // Casters on it, with a remove button for the host.
  if (opts.canManage && k.casters.length) {
    box.append(el("div", { class: "row" }, ...k.casters.map((x) => el("span", { class: "pill" }, x.username, " ",
      el("button", { type: "button", class: "link-button", title: `Take ${x.username} off this cast`, "aria-label": `Remove ${x.username}`,
        onclick: () => { if (confirm(`Take ${x.username} off this cast?`)) run(() => api(`/casts/${k.id}/casters/${x.id}`, { method: "DELETE" }), `${x.username} is off the cast.`); } }, "✕")))));
  }
  if (opts.canManage && k.casters.length < 3) {
    const input = el("input", { placeholder: "Caster's username", "aria-label": "Caster's username", maxlength: "40" });
    box.append(el("form", { class: "row", onsubmit: (e) => { e.preventDefault(); run(() => api(`/casts/${k.id}/casters`, { method: "POST", body: { username: input.value } }), `${input.value} added as a caster. They've been told.`); } },
      input, el("button", { type: "submit", class: "small secondary" }, "Add caster")));
  }
  // Stream and time.
  const stream = el("input", { value: k.custom_channel ? (k.channel || k.stream_url || "") : "", placeholder: k.casters[0] && k.casters[0].twitch ? `${k.casters[0].twitch} (first caster's Twitch)` : "Twitch channel, or a YouTube or Kick link", "aria-label": "Stream", maxlength: "300" });
  const fields = [el("label", {}, "Stream", stream)];
  let time = null, title = null;
  if (!k.match || !k.match.agreed_time) {
    time = el("input", { type: "datetime-local", value: castLocalInput(k.starts_at), "aria-label": "Start time" });
    fields.push(el("label", {}, k.match ? "Start time (no agreed match time yet)" : "Start time", time));
  }
  if (!k.match) {
    title = el("input", { value: k.title || "", maxlength: "80", "aria-label": "Name" });
    fields.unshift(el("label", {}, "Name", title));
  }
  box.append(el("form", { class: "cast-edit", onsubmit: (e) => {
    e.preventDefault();
    const body = { stream: stream.value };
    if (time) body.starts_at = time.value ? new Date(time.value).getTime() : null;
    if (title) body.title = title.value;
    run(() => api(`/casts/${k.id}`, { method: "PATCH", body }), "Cast saved.");
  } }, ...fields, el("div", { class: "row" }, el("button", { type: "submit", class: "small secondary" }, "Save"))));
  const bottom = el("div", { class: "row" });
  if (mine) bottom.append(el("button", { type: "button", class: "small secondary", onclick: () => {
    if (confirm("Stop casting this?")) run(() => api(`/casts/${k.id}/leave`, { method: "POST", body: {} }), "You're no longer casting this.");
  } }, "Stop casting"));
  if (opts.canManage) bottom.append(el("button", { type: "button", class: "small danger", onclick: () => {
    if (confirm("Remove this cast? Its casters are told.")) run(() => api(`/casts/${k.id}`, { method: "DELETE" }), "Cast removed.");
  } }, "Remove cast"));
  box.append(bottom);
  return el("details", { class: "cast-manage" }, el("summary", {}, opts.canManage ? "Manage cast" : "Your cast"), box);
}
