// Settings > Discord: link your Discord account and choose whether alerts come as DMs.
(function () {
  const body = document.getElementById("discord-body");
  const errorBox = document.getElementById("discord-error");
  const notice = document.getElementById("discord-notice");
  const RESULTS = {
    linked: ["notice", "Discord connected."],
    taken: ["error", "That Discord account is already connected to another player here."],
    expired: ["error", "That took too long. Press Connect Discord again."],
    cancelled: ["error", "Discord connection cancelled."],
    failed: ["error", "Discord didn't let us connect. Try again in a minute."],
    off: ["error", "Discord linking isn't switched on for this site yet."],
  };

  async function draw() {
    const d = await api("/discord/me");
    const parts = [];
    if (d.linked) {
      parts.push(el("div", { class: "discord-linked" },
        el("span", { class: "checkin-done" }, `✓ Connected as ${d.linked.name}`),
        el("button", { type: "button", class: "small secondary", onclick: () => act(() => api("/discord/me", { method: "DELETE" }), "Discord disconnected.") }, "Disconnect")));
      if (d.can_dm) {
        parts.push(el("label", { class: "check" },
          el("input", { type: "checkbox", checked: d.dm, onchange: (e) => act(() => api("/discord/me", { method: "PUT", body: { dm: e.target.checked } }),
            e.target.checked ? "Your alerts will come as Discord DMs." : "Discord DMs are off. You'll still be @mentioned in team and event channels.") }),
          " DM me my alerts"));
        if (d.dm) parts.push(el("label", { class: "check" },
          el("input", { type: "checkbox", checked: d.msg, onchange: (e) => act(() => api("/discord/me", { method: "PUT", body: { msg: e.target.checked } }),
            e.target.checked ? "You'll get a Discord DM when someone messages you here." : "No Discord DMs for site messages.") }),
          " DM me new messages too"));
        if (d.dm) parts.push(el("div", { class: "row" },
          el("button", { type: "button", class: "small secondary", onclick: () => act(() => api("/discord/me/test", { method: "POST", body: {} }), "Test DM sent. Check Discord.") }, "Send test DM")));
      } else {
        parts.push(el("p", { class: "muted small" }, "DMs aren't switched on yet."));
      }
    } else if (d.can_link) {
      parts.push(el("a", { class: "button", href: "/api/discord/link" }, "Connect Discord"));
    } else {
      parts.push(el("p", { class: "muted small" }, "Discord linking isn't switched on yet."));
    }
    // Your own alert channel: everything you'd get as a DM also posts in a channel of your server, @mentioning you.
    // Once it's set, a switch per type of alert, and a channel for each in the same server.
    let picker = null, routes = null;
    if (d.linked && d.can_dm) {
      picker = el("div", { class: "discord-picker" });
      routes = el("div", { class: "discord-routes" });
      parts.push(el("div", { class: "alert-channel" },
        el("h3", {}, "Alert channel"),
        el("p", { class: "muted small" }, "Also post my alerts in a channel of my server."),
        el("div", { class: "row" }, discordTargetText(d.alert_channel, "Not set."),
          d.alert_channel && d.alert_channel.set ? el("button", { type: "button", class: "small secondary", onclick: () => act(() => api("/discord/me/channel", { method: "DELETE" }), "Alert channel removed.") }, "Remove") : null),
        routes, picker));
    }
    if (d.bot_invite && !picker) parts.push(el("div", { class: "row" },
      el("a", { class: "button small secondary", href: d.bot_invite, target: "_blank", rel: "noopener" }, "Add our bot to your server")));
    body.replaceChildren(...parts);
    if (routes) discordRoutes(routes, d.alert_channel, async (body) => {
      errorBox.textContent = notice.textContent = "";
      try {
        await api("/discord/me/routes", { method: "PUT", body });
        notice.textContent = body.channel_id ? "Saved. The bot posted a test message in that channel." : "Saved.";
        return true;
      } catch (err) { errorBox.textContent = err.message; return false; }
    });
    if (picker) discordChannelPicker(picker, { onPick: (pick) => act(() => api("/discord/me/channel", { method: "PUT", body: pick }), "Saved. The bot posted a test message in that channel.") });
  }

  async function act(fn, done) {
    errorBox.textContent = notice.textContent = "";
    try { await fn(); await draw(); notice.textContent = done; } catch (err) { errorBox.textContent = err.message; }
  }

  // Coming back from Discord: show how it went, then tidy the address.
  const result = new URLSearchParams(location.search).get("discord");
  if (result && RESULTS[result]) {
    const [kind, text] = RESULTS[result];
    (kind === "notice" ? notice : errorBox).textContent = text;
    history.replaceState(null, "", location.pathname + "#discord");
    document.getElementById("discord").scrollIntoView();
  }
  draw().catch((err) => (errorBox.textContent = err.message));
})();
