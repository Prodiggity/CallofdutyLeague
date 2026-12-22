// Shared helpers for every page.

/** The site's name, used in the footer. (The name in each page's top bar and <title> is in that page's HTML.) */
const SITE_NAME = "Crowned Arena";

/** Call the site's API. Throws an Error with a friendly message if the request fails. */
async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** Build an element: el("li", { class: "x" }, "text", child). Text is always inserted safely. */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** Wire a <form> to a submit handler that shows errors in the form's .error element. */
function handleForm(form, onSubmit) {
  const errorBox = form.querySelector(".error");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = form.querySelector("button[type=submit]");
    if (errorBox) errorBox.textContent = "";
    if (button) button.disabled = true;
    try {
      await onSubmit(Object.fromEntries(new FormData(form)));
    } catch (err) {
      if (errorBox) errorBox.textContent = err.message;
    } finally {
      if (button) button.disabled = false;
    }
  });
}

/** Returns the logged-in user's data, or null when logged out. */
/** True if the logged-in player has this admin permission (full admins have them all; staff what their role allows). */
function canDo(me, perm) {
  return !!(me && me.user && Array.isArray(me.user.perms) && me.user.perms.includes(perm));
}

async function getMe() {
  let me;
  try {
    me = await api("/me");
  } catch (err) {
    if (err.status === 401) return null;
    throw err;
  }
  // Accounts made before the age check are asked for their date of birth once, on their next visit.
  if (me && me.user && me.user.needs_birth_date && location.pathname !== "/birthday") {
    location.href = `/birthday?next=${encodeURIComponent(location.pathname + location.search)}`;
    return new Promise(() => {}); // stop the page while redirecting
  }
  return me;
}

/** Today's date as YYYY-MM-DD in the visitor's own time zone (for date inputs). */
function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Sends logged-out visitors to the login page, then back here afterwards. */
async function requireLogin() {
  const me = await getMe();
  if (!me) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    return new Promise(() => {}); // stop the page while redirecting
  }
  return me;
}

/** Only allow redirects to pages on this site. */
function safeNext(fallback = "/dashboard") {
  const next = new URLSearchParams(location.search).get("next");
  return next && next.startsWith("/") && !next.startsWith("//") ? next : fallback;
}

/** Fill in the top navigation depending on whether someone is logged in.
 *  Top level: the site's league tab, Compete ▾, Community ▾, Sponsors, Create ▾ (any logged-in player), search and the
 *  username menu ▾. On narrow screens it all folds into a ☰ menu (see navToggle). */
function renderNav(me) {
  const nav = document.querySelector("header.site nav");
  if (!nav) return;
  nav.id = nav.id || "site-nav";
  nav.setAttribute("aria-label", "Main");
  // The menu can be redrawn while someone is using it (e.g. when the league tab or unread count loads): keep their
  // open dropdown open and their place in it.
  const openKey = nav.querySelector(".nav-drop-menu:not([hidden])")?.parentElement.dataset.menu;
  const focused = nav.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focused && (focused.closest(".nav-drop")?.dataset.menu || "") + "|" + (focused.getAttribute("href") || focused.textContent);
  nav.replaceChildren();
  const here = location.pathname;
  lastNavMe = me;
  const current = (paths) => (paths.includes(here) ? { "aria-current": "page" } : {});
  const link = (href, text, paths = [href.split("?")[0]], extra = {}) => el("a", { href, ...extra, ...current(paths) }, text);

  const { tab, partners } = siteTab();
  const isHere = (href) => (here + location.search === href ? { "aria-current": "page" } : {});
  if (tab) {
    // The site's own league (picked on the Admin page) comes first, so it's easy to find.
    nav.append(el("a", { href: tab.href, class: "nav-league", ...isHere(tab.href) }, tab.label));
  }
  if (partners) {
    // Partnered hosts' leagues (also picked on the Admin page): one host is a plain link, more are a dropdown.
    // Each opens the Leagues page showing only that host's leagues and series.
    nav.append(partners.hosts.length === 1
      ? el("a", { href: partners.hosts[0].href, class: "nav-league", title: `Leagues hosted by ${partners.hosts[0].label}`, ...isHere(partners.hosts[0].href) }, partners.label)
      : navMenu("partners", partners.label, partners.hosts.map((h) => el("a", { href: h.href, ...isHere(h.href) }, h.label)), { className: "nav-league" }));
  }
  nav.append(
    navMenu("compete", "Compete", [
      link("/leagues", "Leagues"),
      link("/tournaments", "Tournaments"),
      link("/ranked", "Ranked", ["/ranked", "/ranked-match"], { title: "Ranked 4v4 queue: solo or with a party, SR and ranks" }),
      link("/8s", "8s", ["/8s", "/8s-match"], { title: "8s pickup games" }),
      link("/scrims", "Scrim Finder"),
    ]),
    navMenu("community", "Community", [
      link("/free-agents", "Free Agents"),
      link("/transfers", "Transfers", ["/transfers"], { title: "Who joined and left which team" }),
      link("/rankings", "Rankings"),
      link("/watch", "Watch", ["/watch"], { title: "Live casts, casters and streamers" }),
    ]),
    link("/sponsors", "Sponsors"),
  );
  const u = me && me.user;
  if (u) {
    // Create ▾ is there for every logged-in player so "Create a Team" is always one click away (it opens the
    // Create a team pop-up on the dashboard). Hosts also get Create League / Create Tournament, same as the
    // Create tabs on the Leagues and Tournaments pages.
    const createHere = new URLSearchParams(location.search).get("tab") === "create";
    nav.append(navMenu("create", "Create", [
      el("a", { href: "/dashboard?create=team", class: "nav-create-team" }, "Create a Team"),
      u.can_host_leagues ? el("a", { href: "/leagues?tab=create", ...(createHere && here === "/leagues" ? { "aria-current": "page" } : {}) }, "Create League") : null,
      u.can_host_tournaments ? el("a", { href: "/tournaments?tab=create", ...(createHere && here === "/tournaments" ? { "aria-current": "page" } : {}) }, "Create Tournament") : null,
    ].filter(Boolean), { className: "nav-create" }));
  }
  nav.append(el("a", { href: "/search", class: "nav-search", title: "Search players, teams and events", "aria-label": "Search", ...current(["/search"]) },
    searchIcon(), el("span", { class: "nav-search-text" }, "Search")));

  const count = me ? unreadTotal(me) : 0;
  const countText = count > 99 ? "99+" : String(count);
  if (me) {
    // Your username opens a menu with your own pages; the number on it is what's waiting for you (see unreadTotal).
    const mine = navMenu("me", count ? `${u.username} (${countText})` : u.username, [
      link("/dashboard", count ? `Dashboard (${countText})` : "Dashboard"),
      el("a", { href: `/player?u=${encodeURIComponent(u.username)}`,
        ...(here === "/player" && new URLSearchParams(location.search).get("u")?.toLowerCase() === u.username.toLowerCase() ? { "aria-current": "page" } : {}) }, "Profile"),
      link("/my-schedule", "My Schedule", ["/my-schedule"], { title: "Your matches, events, scrims and casts on one calendar" }),
      link("/friends", me.friend_requests ? `Friends (${me.friend_requests})` : "Friends"),
      link("/settings", "Settings"),
      u.admin_access ? link("/admin", "Admin") : null,
      el("button", {
        type: "button", class: "nav-logout",
        onclick: async () => {
          await api("/auth/logout", { method: "POST", body: {} });
          location.href = "/";
        },
      }, "Log out"),
    ].filter(Boolean), { align: "right", className: "me-link", label: count ? `${u.username}, ${count} waiting` : u.username });
    nav.append(mine);
  } else {
    nav.append(link("/login", "Log in"), el("a", { class: "button small", href: "/signup" }, "Sign up"));
  }
  navToggle(count);
  if (openKey) nav.querySelector(`.nav-drop[data-menu="${openKey}"] > button`)?.click();
  if (focusKey) [...nav.querySelectorAll("a, button")].find((x) =>
    (x.closest(".nav-drop")?.dataset.menu || "") + "|" + (x.getAttribute("href") || x.textContent) === focusKey)?.focus();
  sponsorBar();
  matchBar();
  siteFooter();
}

/** One dropdown in the top menu: a button that opens a list of links. Works with a mouse, touch and the
 *  keyboard (Enter/Space or ↓ opens it, ↑/↓ move, Esc closes and goes back to the button). */
function navMenu(key, text, items, { align = "left", className = "", label = null } = {}) {
  const id = `nav-menu-${key}`;
  const active = items.some((a) => a.getAttribute && a.getAttribute("aria-current") === "page");
  const button = el("button", {
    type: "button", class: `nav-drop-btn${active ? " active" : ""}${className ? ` ${className}` : ""}`,
    "aria-expanded": "false", "aria-controls": id, ...(label ? { "aria-label": label } : {}),
  }, el("span", {}, text), el("span", { class: "caret", "aria-hidden": "true" }, "▾"));
  const list = el("div", { class: `nav-drop-menu${align === "right" ? " right" : ""}`, id, hidden: true }, ...items);
  const wrap = el("div", { class: "nav-drop", "data-menu": key }, button, list);
  const focusables = () => [...list.querySelectorAll("a, button")];
  const open = (focus) => {
    closeNavMenus(wrap);
    list.hidden = false;
    button.setAttribute("aria-expanded", "true");
    if (focus === "first") focusables()[0]?.focus();
    if (focus === "last") focusables().at(-1)?.focus();
  };
  const close = (refocus) => {
    list.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (refocus) button.focus();
  };
  wrap.navClose = close;
  button.addEventListener("click", () => (list.hidden ? open() : close()));
  button.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); open("first"); }
    else if (e.key === "ArrowUp") { e.preventDefault(); open("last"); }
    else if (e.key === "Escape" && !list.hidden) { e.preventDefault(); close(true); }
  });
  list.addEventListener("keydown", (e) => {
    const all = focusables();
    const i = all.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); all[(i + 1) % all.length].focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); all[(i - 1 + all.length) % all.length].focus(); }
    else if (e.key === "Home") { e.preventDefault(); all[0].focus(); }
    else if (e.key === "End") { e.preventDefault(); all.at(-1).focus(); }
    else if (e.key === "Escape") { e.preventDefault(); close(true); }
  });
  // Tabbing out of the menu closes it. Not in the phone menu: there the lists open in place, and closing one as you
  // press the next would move that button out from under your finger.
  wrap.addEventListener("focusout", (e) => {
    if (e.relatedTarget && !wrap.contains(e.relatedTarget) && !wrap.closest("header.site.nav-open")) close();
  });
  return wrap;
}

/** Close every open dropdown in the top menu (except `keep`). */
function closeNavMenus(keep = null) {
  document.querySelectorAll("header.site .nav-drop").forEach((d) => { if (d !== keep && d.navClose) d.navClose(); });
}

/** The ☰ button that shows the menu on phones. Added once; the dot on it means something is waiting for you. */
let navWired = false;
function navToggle(count) {
  const header = document.querySelector("header.site");
  const nav = header && header.querySelector("nav");
  if (!header || !nav) return;
  let btn = header.querySelector(".nav-toggle");
  if (!btn) {
    btn = el("button", { type: "button", class: "nav-toggle", "aria-controls": nav.id, "aria-expanded": "false", "aria-label": "Menu" },
      el("span", { class: "bars", "aria-hidden": "true" }, "☰"), el("span", { class: "nav-toggle-dot", hidden: true }));
    btn.addEventListener("click", () => {
      const open = !header.classList.contains("nav-open");
      header.classList.toggle("nav-open", open);
      btn.setAttribute("aria-expanded", String(open));
      btn.querySelector(".bars").textContent = open ? "✕" : "☰";
      if (!open) closeNavMenus();
    });
    nav.before(btn);
  }
  btn.querySelector(".nav-toggle-dot").hidden = !count;
  btn.setAttribute("aria-label", count ? `Menu, ${count} waiting` : "Menu");
  if (navWired) return;
  navWired = true;
  // A click or tap anywhere outside a dropdown closes it.
  document.addEventListener("click", (e) => {
    const inside = e.target.closest && e.target.closest("header.site .nav-drop");
    closeNavMenus(inside || null);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || !header.classList.contains("nav-open") || document.querySelector("header.site .nav-drop-menu:not([hidden])")) return;
    btn.click();
    btn.focus();
  });
}

/** The footer at the bottom of every page (added once, by renderNav). */
function siteFooter() {
  if (document.querySelector("footer.site")) return;
  const here = location.pathname;
  const link = (href, text) => el("a", { href, ...(here === href ? { "aria-current": "page" } : {}) }, text);
  document.body.append(el("footer", { class: "site" },
    el("div", { class: "footer-inner" },
      el("nav", { "aria-label": "Site" }, link("/contact", "Contact Us"), link("/about", "About"), link("/apply", "Apply"),
        link("/privacy", "Privacy Policy"), link("/terms", "Terms of Service")),
      el("p", { class: "small muted" }, `© ${new Date().getFullYear()} ${SITE_NAME}. Not affiliated with Activision or the Call of Duty League.`))));
}

/**
 * A bar under the top menu whose row of items slides from right to left: each item appears once, the row
 * slides left until the last item leaves the bar, then comes back in from the right-hand edge. Distances
 * are measured so the speed is the same on any screen. Pauses on hover or keyboard focus; people who turn
 * off animations get a still row they can swipe or scroll instead. Used by the sponsor and match bars.
 */
function scrollingBar({ className, label, title, titleHref, items, speed = 60 }) {
  const track = el("div", { class: "scroll-track" }, ...items);
  const viewport = el("div", { class: "scroll-viewport" }, track);
  let lastSize = "";
  const fit = () => {
    const view = viewport.clientWidth;
    const width = track.scrollWidth;
    if (!view || !width || `${view}x${width}` === lastSize) return;
    lastSize = `${view}x${width}`;
    const seconds = (view + width) / speed;
    track.style.setProperty("--scroll-from", `${view}px`);
    track.style.setProperty("--scroll-to", `${-width}px`);
    track.style.setProperty("--scroll-speed", `${seconds}s`);
    // Start with the items already showing from the left, not an empty bar.
    track.style.animationDelay = `${-view / speed}s`;
    track.style.animationName = "none";
    void track.offsetWidth; // restart the animation with the new distances
    track.style.animationName = "";
  };
  if (typeof ResizeObserver === "function") new ResizeObserver(fit).observe(track);
  window.addEventListener("resize", fit);
  // Pictures load after the bar is drawn and change its width; measure again as each one arrives.
  track.querySelectorAll("img").forEach((img) => img.addEventListener("load", fit));
  const bar = el("aside", { class: `scroll-bar ${className}`, "aria-label": label },
    titleHref ? el("a", { class: "scroll-bar-title", href: titleHref }, title) : el("span", { class: "scroll-bar-title" }, title),
    viewport);
  return { bar, fit };
}

/** Puts a bar under the top menu, below the bars already there (sponsors first, then matches). */
function placeUnderMenu(bar, order) {
  bar.dataset.order = String(order);
  const header = document.querySelector("header.site");
  const bars = [...document.querySelectorAll("aside.scroll-bar[data-order]")];
  const before = bars.find((b) => Number(b.dataset.order) > order);
  if (before) before.before(bar);
  else if (bars.length) bars[bars.length - 1].after(bar);
  else if (header) header.after(bar);
  else document.body.prepend(bar);
}

/**
 * The scrolling sponsor bar under the top menu on every page (except those in NO_SPONSOR_BAR; the Sponsors page lists
 * them all). It draws from the same list admins edit on the Sponsors page, so a new sponsor shows up
 * here on its own. Hidden when there are no sponsors.
 */
let sponsorBarStarted = false;
/** Pages without the bar: the Sponsors page (it lists them all), the Admin page and players' own pages and profiles. */
const NO_SPONSOR_BAR = ["/sponsors", "/admin", "/player", "/dashboard", "/settings"];
async function sponsorBar() {
  if (sponsorBarStarted || NO_SPONSOR_BAR.includes(location.pathname)) return;
  sponsorBarStarted = true;
  let list = [];
  try { list = (await api("/sponsors")).sponsors || []; } catch { return; }
  if (!list.length) return;
  const item = (s) => el("a", { class: "sponsor-chip", href: s.url, target: "_blank", rel: "noopener sponsored", title: s.name },
    s.logo_at ? el("img", { src: `/api/images/sponsor/${s.id}?v=${s.logo_at}`, alt: s.name, loading: "lazy" }) : el("span", {}, s.name));
  const { bar, fit } = scrollingBar({ className: "sponsor-bar", label: "Our sponsors", title: "Sponsors", titleHref: "/sponsors", items: list.map(item) });
  placeUnderMenu(bar, 1);
  fit();
}

/**
 * This week's matches: a scrolling bar under the sponsor bar with every league and tournament match of the
 * week (Monday to Sunday, in the viewer's own time zone), grouped by league / tournament with its logo and
 * name before its matches. Finished matches show the score, upcoming ones their time, and league matches
 * whose teams haven't agreed a time yet show TBA; each links to its match page. While the page is open the
 * bar checks for changes every couple of minutes, so a TBA turns into the time once it's agreed. Only the current week is ever shown, so last week's matches drop off when a new week starts.
 * Hidden when there are none. Private events never show (src/ticker.ts).
 */
let matchBarStarted = false;
let matchBarShown = ""; // what the bar was last drawn from
const MATCH_BAR_REFRESH = 2 * 60_000;
/** Pages without the match bar: the Admin page and players' own pages and profiles (same as the sponsor bar). */
const NO_MATCH_BAR = ["/admin", "/player", "/dashboard", "/settings"];
/** Monday 00:00 of this week and of next week, in the viewer's time zone. */
function thisWeek(now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  return { from: start.getTime(), to: end.getTime() };
}
async function matchBar() {
  if (matchBarStarted || NO_MATCH_BAR.includes(location.pathname)) return;
  matchBarStarted = true;
  await refreshMatchBar();
  setInterval(() => { if (!document.hidden) refreshMatchBar(); }, MATCH_BAR_REFRESH);
}
/** Draws the match bar again if anything in it changed. fresh skips the browser's saved copy (right after a time is agreed). */
async function refreshMatchBar(fresh = false) {
  if (!matchBarStarted) return;
  const { from, to } = thisWeek();
  let events = [];
  try { events = (await api(`/match-ticker?from=${from}&to=${to}${fresh ? `&fresh=${Date.now()}` : ""}`)).events || []; } catch { return; }
  const shown = JSON.stringify(events);
  if (shown === matchBarShown) return;
  matchBarShown = shown;
  document.querySelector("aside.match-bar")?.remove();
  if (!events.length) return;
  const now = Date.now();
  const team = (t, win) => el("span", { class: `match-chip-team${win ? " win" : ""}`, title: t.name }, t.tag || t.name);
  const when = (m) => {
    if (m.status === "completed") return m.forfeit ? "Final · forfeit" : "Final";
    if (m.tba) return "TBA";
    if (!m.scheduled) return "Up now";
    if (m.at <= now) return "Score to come";
    const d = new Date(m.at);
    const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(new Date(now).setHours(0, 0, 0, 0))) / 86400000);
    const day = days === 0 ? "Today" : days === 1 ? "Tomorrow" : d.toLocaleDateString(undefined, { weekday: "short" });
    return `${day} ${d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
  };
  const chip = (m) => {
    const done = m.status === "completed" && m.score1 !== null && m.score2 !== null;
    return el("a", {
      class: `match-chip${done ? " done" : ""}`, href: `/match?id=${m.id}`,
      title: `${m.team1.name} vs ${m.team2.name} · ${m.where}${m.tba ? " · Time to be announced" : ""}`,
    },
    el("span", { class: "match-chip-meta" }, el("span", {}, m.where), el("span", { class: "match-chip-when" }, when(m))),
    el("span", { class: "match-chip-line" },
      team(m.team1, m.winner === 1),
      done ? el("span", { class: "match-chip-score" }, `${m.score1}-${m.score2}`) : el("span", { class: "match-chip-vs" }, "vs"),
      team(m.team2, m.winner === 2)));
  };
  // Each league / tournament: its logo and name, then its matches.
  const items = events.flatMap((e) => [
    el("a", { class: "match-bar-event", href: `/event?id=${e.id}`, title: `${e.name} (${EVENT_KIND[e.kind] || "Event"})` },
      eventLogo(e, 32), el("span", {}, e.name)),
    ...e.matches.map(chip),
  ]);
  const { bar, fit } = scrollingBar({ className: "match-bar", label: "This week's matches", title: "This week", items, speed: 50 });
  placeUnderMenu(bar, 2);
  fit();
}

/** The site's own league tab ({ label, href } or null) and the partner leagues ({ label, hosts: [{ label, href }] } or null).
 *  The last answer is kept for this browser tab so the menu draws straight away; it's checked once per page and the
 *  menu is redrawn if it changed. */
let lastNavMe = null;
let siteTabChecked = false;
function siteTab() {
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem("siteMenu") || "null"); } catch { /* storage blocked */ }
  if (!siteTabChecked) {
    siteTabChecked = true;
    api("/site-menu").then(({ tab, partners }) => {
      const json = JSON.stringify({ tab: tab || null, partners: partners || null });
      try { sessionStorage.setItem("siteMenu", json); } catch { /* storage blocked */ }
      if (json !== JSON.stringify(saved)) renderNav(lastNavMe);
    }).catch(() => { /* keep the menu as it is */ });
  }
  const local = (x) => x && typeof x.href === "string" && x.href.startsWith("/");
  const tab = saved && local(saved.tab) ? saved.tab : null;
  const hosts = saved && saved.partners && Array.isArray(saved.partners.hosts) ? saved.partners.hosts.filter(local) : [];
  return { tab, partners: hosts.length ? { label: saved.partners.label, hosts } : null };
}

/** The number next to your username: unread notifications, unread messages, and team invites and friend requests waiting for an answer. */
function unreadTotal(me) {
  return (me.unread_notifications || 0) + (me.unread_messages || 0) + (me.invites ? me.invites.length : 0) + (me.friend_requests || 0);
}

/** A friend's online status: "Online now", "Last seen 5 min ago", "Last seen Dec 1". */
function lastSeenText(f) {
  if (f.online) return "Online now";
  // No time: never seen, or they hide their status in Settings. Both just show "Offline".
  if (!f.last_seen_at) return "Offline";
  const mins = Math.round((Date.now() - f.last_seen_at) / 60000);
  if (mins < 60) return `Last seen ${mins} min ago`;
  if (mins < 24 * 60) return `Last seen ${Math.round(mins / 60)} h ago`;
  if (mins < 7 * 24 * 60) return `Last seen ${Math.round(mins / 1440)} d ago`;
  return `Last seen ${new Date(f.last_seen_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

/**
 * One player row in a friends list (Friends page and dashboard): picture with an online dot,
 * username, in-game name or status line, team tags, and the given action buttons.
 */
function friendItem(f, { line, actions = [] } = {}) {
  const pic = el("span", { class: "friend-pic" }, picture("user", f.id, f.avatar_at, f.username, 40),
    f.online !== undefined ? el("span", { class: `presence${f.online ? " on" : ""}`, title: lastSeenText(f) }) : null);
  return el("li", { class: "friend" },
    el("div", { class: "who" }, pic,
      el("div", { class: "friend-text" },
        el("div", {}, playerLink(f.username, el("strong", {}, f.username)),
          ...f.teams.map((t) => el("a", { class: "pill", href: `/team?id=${t.id}`, title: t.name }, t.tag)),
          f.banned ? el("span", { class: "pill banned" }, "Banned") : null),
        el("div", { class: `muted small${f.online ? " online-text" : ""}` }, line ?? [f.ign ? `In-game: ${f.ign}` : null, f.platform].filter(Boolean).join(" · ")))),
    actions.length ? el("div", { class: "row friend-actions" }, ...actions) : null);
}

/** One conversation in an inbox list (dashboard and the chat page). */
function chatListItem(c, myUsername, { active = false, onclick } = {}) {
  const title = c.kind === "dm" ? c.other_username || "Deleted player"
    : c.kind === "team" ? `${c.team_name} team chat`
    : `${c.team1_tag || "TBD"} vs ${c.team2_tag || "TBD"}`;
  const icon = c.kind === "dm" ? picture("user", c.other_id, c.other_avatar_at, c.other_username, 36)
    : c.kind === "team" ? picture("team", c.team_id, c.team_logo_at, c.team_tag, 36)
    : el("span", { class: "pic empty chat-vs", style: "width:36px;height:36px;font-size:11px", "aria-hidden": "true" }, "VS");
  const when = (ms) => {
    const d = new Date(ms);
    return d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };
  const kindLabel = { dm: "Direct message", team: "Team chat", match: "Match chat" }[c.kind];
  const preview = c.last_body ? `${c.last_sender === myUsername ? "You" : c.last_sender}: ${c.last_body}`
    : c.last_message_at ? "Message deleted"
    : c.kind === "match" ? `${c.event_name} · no messages yet` : `${kindLabel} · no messages yet`;
  return el("li", {},
    el("a", { href: `/inbox?c=${c.id}`, class: `chat-item${active ? " active" : ""}${c.unread ? " unread" : ""}`, onclick },
      icon,
      el("div", { class: "chat-text" },
        el("div", { class: "chat-top" }, el("strong", {}, title), c.last_message_at ? el("span", { class: "muted small" }, when(c.last_message_at)) : null),
        el("div", { class: "muted small chat-preview" }, preview)),
      c.unread ? el("span", { class: "count" }, c.unread > 99 ? "99+" : String(c.unread)) : null));
}

/** A link to a player's public profile. */
function playerLink(username, text) {
  return el("a", { href: `/player?u=${encodeURIComponent(username)}`, class: "player-link" }, text ?? username);
}

function formatDate(ms) {
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function formatDateTime(ms) {
  return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** "Partner" badge for partnered hosts, their events and series (set on the Admin page). */
function partnerBadge() {
  return el("span", { class: "badge partner", title: "Partnered host" }, "★ Partner");
}

/** "18+" badge for events where every player must be 18 or over (host's "18+ only" switch). */
function adultsBadge() {
  return el("span", { class: "badge adults", title: "18+ only: every player must be 18 or over" }, "18+");
}

/** "Private" badge: the event is left out of public lists (only people with the link find it). */
function privateBadge(e) {
  const when = e && e.public_at ? ` until ${formatDateTime(e.public_at)}` : "";
  return el("span", { class: "badge private", title: `Private${when}: not shown in the Leagues and Tournaments lists, open to anyone with the link` }, "🔒 Private");
}

const EVENT_STATUS = { registration: "Sign-ups open", in_progress: "In progress", completed: "Finished" };
const EVENT_KIND = { league: "League", tournament: "Tournament" };

/** A round profile picture or team logo, or initials when there isn't one. */
function picture(kind, id, at, name, size = 32) {
  const style = `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px`;
  if (at) return el("img", { class: `pic ${kind}`, src: `/api/images/${kind}/${id}?v=${at}`, alt: "", style, loading: "lazy" });
  const initials = String(name || "?").replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "?";
  return el("span", { class: `pic ${kind} empty`, style, "aria-hidden": "true" }, initials);
}

/**
 * A league or tournament logo: its own, else its series' logo, else its initials (e.g. "FN" for
 * "Friday Night Cup"). Needs e.id, e.name, e.logo_at and, for series events, e.series_id and e.series_logo_at.
 */
function eventLogo(e, size = 40) {
  if (e.logo_at) return picture("event", e.id, e.logo_at, e.name, size);
  if (e.series_id && e.series_logo_at) return picture("series", e.series_id, e.series_logo_at, e.name, size);
  const initials = String(e.name || "").split(/\s+/).map((w) => w.replace(/[^A-Za-z0-9]/g, "")[0] || "").join("").slice(0, 2);
  return picture("event", e.id, null, initials || e.name, size);
}

/** A host series' logo, or its initials. */
function seriesLogo(s, size = 40) {
  if (s.logo_at) return picture("series", s.id, s.logo_at, s.name, size);
  const initials = String(s.name || "").split(/\s+/).map((w) => w.replace(/[^A-Za-z0-9]/g, "")[0] || "").join("").slice(0, 2);
  return picture("series", s.id, null, initials || s.name, size);
}

const IMAGE_TYPES = "image/png,image/jpeg,image/webp,image/gif";

/**
 * Crops a picture file to a square and shrinks it to 256x256 (WebP, or JPEG where WebP isn't supported).
 * With { fit: true } (sponsor logos, home banners, event logos) the whole picture is kept at its own shape, at most
 * maxWidth x maxHeight (480x240 unless given). Big pictures are saved at lower quality to stay under the upload limit.
 */
async function shrinkImage(file, { fit = false, maxWidth = 480, maxHeight = 240 } = {}) {
  try {
    const bmp = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    if (fit) {
      const scale = Math.min(1, maxWidth / bmp.width, maxHeight / bmp.height);
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    } else {
      const side = Math.min(bmp.width, bmp.height);
      canvas.width = canvas.height = 256;
      canvas.getContext("2d").drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 256, 256);
    }
    const encode = async (q) => {
      const b = await new Promise((r) => canvas.toBlob(r, "image/webp", q));
      return b && b.type === "image/webp" ? b : new Promise((r) => canvas.toBlob(r, "image/jpeg", q));
    };
    let blob = await encode(0.85);
    for (const q of [0.7, 0.55, 0.4]) if (blob && blob.size > 290 * 1024) blob = await encode(q);
    return blob;
  } catch (err) {
    throw err.message === "The source image could not be decoded." ? new Error("That file isn't a picture we can read.") : err;
  }
}

async function uploadImage(path, blob) {
  const res = await fetch(`/api${path}`, { method: "PUT", body: blob, headers: { "Content-Type": blob.type }, credentials: "same-origin" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Upload failed.");
}

/**
 * League, tournament and series logos keep their own shape (a wide 3:1 banner stays wide) so the
 * Leagues / Tournaments cards can show them big. Small round spots elsewhere crop them to the middle.
 */
const EVENT_LOGO = { fit: true, maxWidth: 1200, maxHeight: 600 };

/** Pick a picture, shrink it (a 256x256 square, or as `options` say for shrinkImage) and upload it. */
function pickAndUpload(path, options) {
  return new Promise((resolve, reject) => {
    const input = el("input", { type: "file", accept: IMAGE_TYPES });
    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      if (!file) return resolve(false);
      try {
        await uploadImage(path, await shrinkImage(file, options));
        resolve(true);
      } catch (err) {
        reject(err);
      }
    });
    input.click();
  });
}

/**
 * The official CDL rules every league and tournament plays under, in a pop-up.
 * Rules text: "# Section", "## Subsection", "### Heading" and "- item" lines (anything else is a paragraph).
 */
function rulesContent(text) {
  const out = [];
  let list = null;
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line) { list = null; continue; }
    const m = line.match(/^(#{1,3})\s+(.*)$/);
    if (m) {
      list = null;
      out.push(el(["h3", "h4", "h5"][m[1].length - 1], { class: "rules-h" }, m[2]));
    } else if (line.startsWith("- ")) {
      if (!list) { list = el("ul", { class: "rules-list" }); out.push(list); }
      list.append(el("li", {}, line.slice(2)));
    } else {
      list = null;
      out.push(el("p", {}, line));
    }
  }
  return out;
}

/** A Ranked rank pill ({ key, name } from the API, e.g. "Gold II" or "Top 250 #4"). */
function rankBadge(rank, big = false) {
  if (!rank) return null;
  return el("span", { class: `rank-badge rank-${rank.key}${big ? " big" : ""}`, title: "Ranked rank" }, rank.key === "top250" ? "👑 " : "", rank.name);
}

async function showRules() {
  let dialog = document.getElementById("rules-dialog");
  if (!dialog) {
    dialog = el("dialog", { id: "rules-dialog", class: "modal rules-modal", "aria-labelledby": "rules-title" },
      el("div", { class: "modal-head" },
        el("h2", { id: "rules-title" }, "CDL Rules"),
        el("button", { type: "button", class: "small secondary", "aria-label": "Close", onclick: () => dialog.close() }, "✕")),
      el("p", { class: "muted small", id: "rules-meta" }, "Loading…"),
      el("p", { class: "ga-note small" }, "Teams must also follow the current CDL Gentlemen's Agreements (GAs). It is each team's responsibility to keep up with the current GAs."),
      el("div", { class: "rules-body", id: "rules-body" }));
    dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
    document.body.append(dialog);
  }
  dialog.showModal();
  try {
    const { rules } = await api("/rules");
    document.getElementById("rules-meta").replaceChildren(
      `Last updated ${formatDate(rules.updated_at)}${rules.updated_by ? ` (${rules.updated_by})` : ""}. `,
      el("a", { href: rules.source_url, target: "_blank", rel: "noopener noreferrer" }, "Official CDL competitive settings"),
      " always win if anything here differs.");
    document.getElementById("rules-body").replaceChildren(...rulesContent(rules.content));
  } catch (err) {
    document.getElementById("rules-meta").textContent = err.message;
  }
}

/** A tournament's game mode: one mode for every map, or all 3 in the CDL order. Teams pick maps from the CDL pool. */
const GAME_MODES = { hardpoint: "Hardpoint", snd: "Search and Destroy", hijack: "Hijack" };
/** The mode for a series of this length in this event (e.g. a longer grand final). */
function modeFor(e, bestOf) {
  if (!e.game_mode) return null;
  if (bestOf >= 5) return "all 3 modes";
  if (e.game_mode === "all") return bestOf === 1 ? "Hardpoint (CDL game 1)" : "all 3 modes";
  return `${GAME_MODES[e.game_mode] || e.game_mode} only`;
}

function modeText(e, short = false) {
  if (!e.game_mode) return null;
  if (e.game_mode === "all") return short ? "All 3 modes" : "all 3 modes in the CDL order";
  const mode = GAME_MODES[e.game_mode] || e.game_mode;
  if (short) return `${mode} only`;
  return e.best_of === 1 ? `${mode} (teams pick a CDL ${mode} map)` : `${mode} only (teams pick CDL ${mode} maps)`;
}

/** A small magnifying glass (the Search link in the menu). */
function searchIcon(size = 18) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2.2, "stroke-linecap": "round", "aria-hidden": "true" }))
    svg.setAttribute(k, String(v));
  const circle = document.createElementNS(ns, "circle");
  for (const [k, v] of Object.entries({ cx: 11, cy: 11, r: 7 })) circle.setAttribute(k, String(v));
  const line = document.createElementNS(ns, "path");
  line.setAttribute("d", "M20 20l-4.2-4.2");
  svg.append(circle, line);
  return svg;
}

/** Trophy place names, shared by profiles, team pages and rankings. */
const PLACE_NAMES = { 1: "🏆 Champion", 2: "🥈 Runner-up", 3: "🥉 3rd place", 4: "Top 4", 8: "Top 8" };

/** A trophy case: <li> items for a ul.list, best finishes first (newest first within a place). */
function trophyItems(trophies) {
  return trophies.map((t) => el("li", {},
    el("div", {}, el("strong", {}, PLACE_NAMES[t.place] || `Top ${t.place}`),
      el("div", { class: "muted" }, el("a", { href: `/event?id=${t.event_id}` }, t.event_name),
        ` · ${EVENT_KIND[t.kind] || t.kind}${t.at ? ` · ${formatDate(t.at)}` : ""}`))));
}

/**
 * "Add our bot to your server": fills box with Discord's add-to-server button, or hides it while
 * the site's bot isn't set up. The bot can DM players who share any server with it.
 */
async function botInviteBox(box, text) {
  let url = null;
  try { url = (await api("/discord/invite")).url; } catch { /* leave it hidden */ }
  box.hidden = !url;
  if (!url) return;
  box.replaceChildren(
    el("p", { class: "muted small" }, text),
    el("a", { class: "button small secondary", href: url, target: "_blank", rel: "noopener" }, "Add our bot to your Discord server"));
}

/** Twitch's player for a channel (Twitch needs this site's address as "parent"). Only allowed Twitch names reach here. */
function twitchPlayer(channel, { autoplay = false } = {}) {
  const src = `https://player.twitch.tv/?channel=${encodeURIComponent(channel)}&parent=${encodeURIComponent(location.hostname)}&muted=true&autoplay=${autoplay}`;
  return el("div", { class: "twitch-frame" },
    el("iframe", { src, title: `${channel} on Twitch`, allowfullscreen: true, loading: "lazy", referrerpolicy: "strict-origin-when-cross-origin" }));
}

/**
 * Paging controls for a match history list: "Show [5] per page" (5, 10, 25 or 50, remembered in this
 * browser under storeKey) and Previous / Page x of y / Next. onChange(page, per) loads that page.
 */
/** Seconds as minutes:seconds, e.g. 83 -> "1:23". */
function fmtTime(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return "–";
  const t = Math.round(Number(sec));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}
/** "1:23" (or "83") -> 83 seconds; NaN when it can't be read. */
function parseTime(text) {
  const t = String(text).trim();
  const m = t.match(/^(\d{1,3}):([0-5]?\d)$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  return /^\d+$/.test(t) ? Number(t) : NaN;
}

// ---- Player stats (confirmed scoreboard stats from league and tournament matches) ----
/** Rates from summed stats rows: K/D, kills, damage and objective stats per map. */
function statRates(r) {
  const per = (v, n) => (n ? v / n : null);
  return {
    maps: r.maps || 0,
    kd: r.deaths ? r.kills / r.deaths : r.kills ? r.kills : null,
    kpm: per(r.kills, r.maps),
    dpm: per(r.damage, r.maps),
    hill: per(r.hill_time, r.hp_maps),
    obj: per(r.obj_time, r.hijack_maps),
    plants: r.plants || 0,
    defuses: r.defuses || 0,
    rating: r.rating === null || r.rating === undefined ? null : Number(r.rating),
  };
}
const fmtKd = (v) => (v === null || v === undefined ? "–" : v.toFixed(2));
const fmtNum = (v, digits = 1) => (v === null || v === undefined ? "–" : v.toFixed(digits));
const fmtInt = (v) => (v === null || v === undefined ? "–" : Math.round(v).toLocaleString());

// ---- Impact rating (src/impact.ts): 1.00 = the average player in that map's lobby ----
const fmtRating = (v) => (v === null || v === undefined ? "–" : Number(v).toFixed(2));
/** Colour band for a rating: great (1.20+), good (1.00+), below (under 0.85). */
function ratingClass(v) {
  if (v === null || v === undefined) return "";
  v = Math.round(Number(v) * 100) / 100; // band by the number shown
  return v >= 1.2 ? "rt-great" : v >= 1 ? "rt-good" : v < 0.85 ? "rt-low" : "rt-mid";
}
/** A coloured rating chip, e.g. on profile tiles and table cells. */
function ratingChip(v) {
  return el("span", { class: `rating ${ratingClass(v)}`, title: "Impact rating (1.00 = lobby average)" }, fmtRating(v));
}
/** A small "How it's calculated" link that opens the Impact rating pop-up. */
function impactHelpLink(text = "How it's calculated") {
  return el("a", { href: "#", class: "small impact-help", onclick: (e) => { e.preventDefault(); showImpactHelp(); } }, text);
}
/** The "How it's calculated" pop-up. Keep in step with src/impact.ts. */
function showImpactHelp() {
  let dialog = document.getElementById("impact-dialog");
  if (!dialog) {
    const row = (mode, k, a, d, o, obj) => el("tr", {}, el("td", {}, el("strong", {}, mode)),
      ...[k, a, d, o].map((v) => el("td", { class: "num" }, `${v}%`)), el("td", { class: "small muted" }, obj));
    dialog = el("dialog", { id: "impact-dialog", class: "modal", "aria-labelledby": "impact-title" },
      el("div", { class: "modal-head" },
        el("h2", { id: "impact-title" }, "Impact rating"),
        el("button", { type: "button", class: "small secondary", "aria-label": "Close", onclick: () => dialog.close() }, "✕")),
      el("p", {}, "One number for how much a player did on a map. ", el("strong", {}, "1.00 is the average player in that map"),
        " (everyone with stats on it, both teams). 1.20 means 20% more impact than the lobby average; 0.80 means 20% less."),
      el("h3", { class: "rules-h" }, "How it's worked out"),
      el("ul", { class: "rules-list" },
        el("li", {}, "Each map, a player's kills, damage and objective play are compared with the lobby's average. Staying alive is the lobby's average deaths against theirs, so fewer deaths scores higher."),
        el("li", {}, "The four parts are blended with the mode's weights below."),
        el("li", {}, "A small cushion is added to every comparison so tiny numbers don't swing it, and no part can count for more than 3x the average, so one stat can't carry the rating."),
        el("li", {}, "A player's overall rating is the average of their ratings on every map with confirmed stats.")),
      el("div", { class: "table-wrap" }, el("table", { class: "stat-table impact-weights" },
        el("thead", {}, el("tr", {}, ...["Mode", "Kills", "Alive", "Damage", "Objective", "Objective is"].map((h, i) => el("th", { class: i && i < 5 ? "num" : "" }, h)))),
        el("tbody", {},
          row("Hardpoint", 30, 20, 20, 30, "Hill time"),
          row("Search and Destroy", 35, 30, 20, 15, "Plants + defuses"),
          row("Hijack", 30, 20, 20, 30, "Objective time")))),
      el("h3", { class: "rules-h" }, "Why compare with the lobby?"),
      el("p", {}, "Comparing every player with the others in the same map keeps it fair whether it was a 1v1 or a 4v4, a quick stomp or a long, close map. 25 kills in a slow lobby counts for more than 25 in a lobby where everybody got 25."),
      el("p", { class: "legend-row small" }, ratingChip(1.25), " 1.20 and up ", ratingChip(1.05), " 1.00 to 1.19 ", ratingChip(0.92), " 0.85 to 0.99 ", ratingChip(0.7), " under 0.85"),
      el("p", { class: "muted small" }, "Only confirmed scoreboard stats from league and tournament matches count. First bloods and other things the scoreboard doesn't show aren't part of it."));
    dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
    document.body.append(dialog);
  }
  dialog.showModal();
}

const PER_PAGE_OPTIONS = [5, 10, 25, 50];
function savedPerPage(storeKey) {
  let n = 5;
  try { n = Number(localStorage.getItem(storeKey)) || 5; } catch { /* storage blocked */ }
  return PER_PAGE_OPTIONS.includes(n) ? n : 5;
}
function pager({ total, page, per, storeKey, onChange }) {
  const pages = Math.max(1, Math.ceil(total / per));
  const select = el("select", { "aria-label": "Matches per page", onchange: () => {
    const n = Number(select.value);
    try { localStorage.setItem(storeKey, String(n)); } catch { /* storage blocked */ }
    onChange(1, n);
  } }, ...PER_PAGE_OPTIONS.map((n) => el("option", { value: n, selected: n === per }, String(n))));
  return el("div", { class: "pager" },
    el("label", { class: "pager-per" }, "Show ", select, " per page"),
    total > per ? el("div", { class: "pager-pages" },
      el("button", { type: "button", class: "small secondary", disabled: page <= 1, onclick: () => onChange(page - 1, per) }, "‹ Previous"),
      el("span", { class: "muted small" }, `Page ${page} of ${pages}`),
      el("button", { type: "button", class: "small secondary", disabled: page >= pages, onclick: () => onChange(page + 1, per) }, "Next ›")) : null,
    el("span", { class: "muted small pager-count" }, `${total} match${total === 1 ? "" : "es"}`));
}

/** "✓ Posting in Server #channel through the site's bot" / webhook / off, for a Discord alert target summary. */
function discordTargetText(d, offText = "Off.") {
  if (!d || !d.set) return el("span", { class: "muted" }, offText);
  return el("span", { class: "checkin-done" }, d.kind === "channel"
    ? `✓ Posting in ${d.label || "your channel"}`
    : `✓ Posting through a webhook (…${d.id_end})`);
}

/**
 * Pick a channel for the site's bot to post in: a server you manage that has the bot, then one of its
 * text channels. onPick({ guild_id, channel_id }) saves it (the server posts a welcome message there).
 */
async function discordChannelPicker(box, { onPick, button = "Use this channel" }) {
  let d;
  try { d = await api("/discord/servers"); } catch { box.replaceChildren(); return; }
  if (!d.bot_ready) { box.replaceChildren(); return; }
  const invite = d.bot_invite ? el("a", { href: d.bot_invite, target: "_blank", rel: "noopener" }, "Add our bot") : null;
  const parts = [];
  if (!d.linked) {
    parts.push(el("p", { class: "muted small" }, el("a", { href: "/settings#discord" }, "Connect Discord"), " to pick a channel.", invite ? " · " : null, invite));
  } else if (d.needs_reconnect) {
    parts.push(el("p", { class: "muted small" }, el("a", { href: "/api/discord/link" }, "Reconnect Discord"), " to see your servers."));
  } else if (!d.servers.length) {
    parts.push(el("p", { class: "muted small" }, d.managed_without_bot ? "Our bot isn't in your servers yet. " : "You don't manage any servers. ",
      invite, invite ? " · " : null, el("a", { href: "/api/discord/link" }, "Reconnect")));
  } else {
    const server = el("select", { "aria-label": "Discord server" }, el("option", { value: "" }, "Choose a server…"), ...d.servers.map((g) => el("option", { value: g.id }, g.name)));
    const channel = el("select", { "aria-label": "Channel", disabled: true }, el("option", { value: "" }, "Choose a channel…"));
    const go = el("button", { type: "button", disabled: true }, button);
    const err = el("p", { class: "error", role: "alert" });
    server.addEventListener("change", async () => {
      err.textContent = "";
      channel.replaceChildren(el("option", { value: "" }, server.value ? "Loading…" : "Choose a channel…"));
      channel.disabled = go.disabled = true;
      if (!server.value) return;
      try {
        const r = await api(`/discord/servers/${server.value}/channels`);
        channel.replaceChildren(el("option", { value: "" }, "Choose a channel…"), ...r.channels.map((ch) => el("option", { value: ch.id }, `#${ch.name}`)));
        channel.disabled = false;
      } catch (e) { err.textContent = e.message; }
    });
    channel.addEventListener("change", () => { go.disabled = !channel.value; });
    go.addEventListener("click", async () => {
      err.textContent = "";
      go.disabled = true;
      try { await onPick({ guild_id: server.value, channel_id: channel.value }); } catch (e) { err.textContent = e.message; } finally { go.disabled = !channel.value; }
    });
    parts.push(el("div", { class: "row discord-pick" }, server, channel, go), err,
      invite ? el("p", { class: "muted small" }, "Server missing? ", invite, ", then reload.") : null);
  }
  box.replaceChildren(...parts.filter(Boolean));
}

/** Which alert types have their sub-alert list open (kept across re-renders of the page). */
const discordRoutesOpen = new Set();

/**
 * Under a team's, event's, 8s or player's Discord channel: a switch per type of alert, and (when the
 * main channel was picked from the list) a channel for it in the same server. Each type can open a
 * list of its sub-alerts: each follows the type's channel unless given its own channel, or switched off.
 * save({ type, on, channel_id }) saves one change and resolves truthy when it worked.
 */
async function discordRoutes(box, d, save) {
  if (!d || !d.set || !d.routes) { box.replaceChildren(); return; }
  let channels = [];
  if (d.kind === "channel") {
    try { channels = (await api(`/discord/servers/${d.guild_id}/channels`)).channels; } catch { channels = []; }
  }
  const mainName = d.kind === "channel" ? (channels.find((ch) => ch.id === d.channel_id)?.name || d.label.split(" #").pop()) : "";
  const channelList = (r) => {
    const list = channels.filter((ch) => ch.id !== d.channel_id);
    if (r.channel && r.channel.channel_id !== d.channel_id && !list.some((ch) => ch.id === r.channel.channel_id))
      list.unshift({ id: r.channel.channel_id, name: r.channel.label.split(" #").pop() });
    return list;
  };
  // One switch (and channel menu) that saves itself. first = the menu's default option.
  const control = (r, label, first, extra, aria) => {
    const toggle = el("input", { type: "checkbox", checked: r.on, "aria-label": aria });
    let select = null;
    if (d.kind === "channel") {
      select = el("select", { "aria-label": `Channel for ${aria.toLowerCase()}`, disabled: !r.on },
        el("option", { value: "" }, first),
        ...extra.map((o) => el("option", { value: o.id, selected: !!r.channel && r.channel.channel_id === o.id }, o.name)));
    }
    const was = { on: r.on, channel: select ? select.value : "" };
    const send = async () => {
      toggle.disabled = true;
      if (select) select.disabled = true;
      const ok = await save({ type: r.type, on: toggle.checked, channel_id: select && toggle.checked ? select.value : "" });
      if (!ok) { toggle.checked = was.on; if (select) select.value = was.channel; }
      else { was.on = toggle.checked; if (select) was.channel = select.value; }
      toggle.disabled = false;
      if (select) select.disabled = !toggle.checked;
      toggle.dispatchEvent(new CustomEvent("saved"));
    };
    toggle.addEventListener("change", send);
    if (select) select.addEventListener("change", send);
    return { toggle, select, row: el("div", { class: "route-row" }, el("label", { class: "check" }, toggle, label), select) };
  };
  const rows = d.routes.map((r) => {
    const main = control(r, el("span", {}, el("strong", {}, r.label), el("span", { class: "muted small route-hint" }, r.hint)),
      "Main channel", channelList(r).map((ch) => ({ id: ch.id, name: `#${ch.name}` })), r.label);
    const subs = r.subs || [];
    if (!subs.length) return main.row;
    const set = subs.filter((s) => !s.on || s.channel).length;
    const panel = el("div", { class: "route-subs", hidden: !discordRoutesOpen.has(r.type) || !r.on },
      el("p", { class: "muted small" }, d.kind === "channel"
        ? `Each one goes where ${r.label} go unless you pick its own channel.`
        : "Switch off any you don't want."),
      ...subs.map((s) => control(s, el("span", {}, s.label), `Same as ${r.label}`,
        [...(d.kind === "channel" ? [{ id: d.channel_id, name: `#${mainName} (main)` }] : []), ...channelList(s).map((ch) => ({ id: ch.id, name: `#${ch.name}` }))],
        `${r.label}: ${s.label}`).row));
    const more = el("button", { type: "button", class: "link-button route-more", "aria-expanded": String(!panel.hidden), disabled: !r.on },
      `${panel.hidden ? "▸" : "▾"} Sub-alerts${set ? ` (${set} changed)` : ""}`);
    more.addEventListener("click", () => {
      panel.hidden = !panel.hidden;
      if (panel.hidden) discordRoutesOpen.delete(r.type); else discordRoutesOpen.add(r.type);
      more.setAttribute("aria-expanded", String(!panel.hidden));
      more.textContent = `${panel.hidden ? "▸" : "▾"} Sub-alerts${set ? ` (${set} changed)` : ""}`;
    });
    // Switching the whole type off hides its sub-alerts (they're all off with it).
    main.toggle.addEventListener("saved", () => {
      more.disabled = !main.toggle.checked;
      if (!main.toggle.checked) { panel.hidden = true; more.setAttribute("aria-expanded", "false"); more.textContent = `▸ Sub-alerts${set ? ` (${set} changed)` : ""}`; }
    });
    return el("div", { class: "route-group" }, main.row, more, panel);
  });
  box.replaceChildren(el("h3", {}, "Alerts"), ...rows,
    ...(d.kind === "channel" ? [] : [el("p", { class: "muted small" }, "Pick the main channel from the list to send each type to its own channel.")]),
    el("h3", { class: "route-main" }, "Change main channel"));
}

// ---- Transfers feed (Transfers page and the home page's "Latest moves") ----
const MOVE_ROLES = { owner: "Owner", captain: "Captain", coach: "Coach", starter: "Starter", sub: "Sub" };
const MOVE_VERBS = { join: "joined", found: "created", leave: "left", disband: "left" };
/** One join or leave: player, what happened, team, role and when. */
function moveItem(m, { showDate = true } = {}) {
  const joined = m.kind === "join" || m.kind === "found";
  const teamName = el("span", {}, el("span", { class: "tag" }, m.team_tag), el("strong", {}, m.team_name));
  const team = m.team_exists
    // A logo when the team has one; otherwise the tag alone says who it is.
    ? el("a", { href: `/team?id=${m.team_id}`, class: "who move-team" }, m.logo_at ? picture("team", m.team_id, m.logo_at, m.team_tag, 26) : null, teamName)
    : el("span", { class: "who move-team gone", title: "This team has been disbanded" }, teamName);
  const role = MOVE_ROLES[m.role] ? el("span", { class: "pill" }, MOVE_ROLES[m.role]) : null;
  const note = m.kind === "disband" ? el("span", { class: "muted small" }, " (team disbanded)")
    : m.kind === "found" ? el("span", { class: "muted small" }, " (new team)") : null;
  return el("li", { class: `move ${joined ? "move-in" : "move-out"}` },
    el("span", { class: "move-arrow", title: joined ? "Joined" : "Left", "aria-hidden": "true" }, joined ? "→" : "←"),
    el("div", { class: "move-body" },
      el("a", { href: `/player?u=${encodeURIComponent(m.username)}`, class: "who" }, picture("user", m.user_id, m.avatar_at, m.username, 26), el("strong", {}, m.username)),
      el("span", { class: "move-verb" }, ` ${MOVE_VERBS[m.kind]} `), team, role, note),
    showDate ? el("span", { class: "muted small move-when", title: formatDateTime(m.at) }, formatDate(m.at)) : null);
}
