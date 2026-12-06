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
          " Send me my alerts as Discord DMs"));
        if (d.dm) parts.push(el("label", { class: "check" },
          el("input", { type: "checkbox", checked: d.msg, onchange: (e) => act(() => api("/discord/me", { method: "PUT", body: { msg: e.target.checked } }),
            e.target.checked ? "You'll get a Discord DM when someone messages you here." : "No Discord DMs for site messages.") }),
          " Also DM me when someone messages me here (direct messages, team and match chats)"));
        if (d.dm) parts.push(el("div", { class: "row" },
          el("button", { type: "button", class: "small secondary", onclick: () => act(() => api("/discord/me/test", { method: "POST", body: {} }), "Test DM sent. Check Discord.") }, "Send me a test DM")));
      } else {
        parts.push(el("p", { class: "muted small" }, "You'll be @mentioned when alerts post in your team's or event's Discord channel. DMs from the site aren't switched on yet."));
      }
    } else if (d.can_link) {
      parts.push(el("a", { class: "button", href: "/api/discord/link" }, "Connect Discord"));
    } else {
      parts.push(el("p", { class: "muted small" }, "Connecting Discord accounts isn't switched on for this site yet. Team owners and hosts can still send alerts to a Discord channel from the team page and the event page."));
    }
    // Your own alert channel: everything you'd get as a DM also posts in a channel of your server, @mentioning you.
    let picker = null;
    if (d.linked && d.can_dm) {
      picker = el("div", { class: "discord-picker" });
      parts.push(el("div", { class: "alert-channel" },
        el("h3", {}, "Post my alerts in a channel"),
        el("p", { class: "muted small" }, "Have our bot in a server you manage? Pick a channel and your site alerts (8s pops, match ready, invites and the rest) post there too, @mentioning you."),
        el("p", {}, discordTargetText(d.alert_channel, "Not set.")),
        d.alert_channel && d.alert_channel.set ? el("button", { type: "button", class: "small secondary", onclick: () => act(() => api("/discord/me/channel", { method: "DELETE" }), "Alert channel removed.") }, "Stop posting in that channel") : null,
        picker));
    }
    if (d.bot_invite) parts.push(el("div", { class: "bot-invite" },
      el("h3", {}, "Add our bot to your server"),
      el("p", { class: "muted small" }, "Run a team or community Discord? Add the site's bot so your members can get their alerts as Discord DMs without joining the site's server. Then you can pick a channel in it for your alerts here, or for your team's, event's or 8s alerts."),
      el("a", { class: "button small secondary", href: d.bot_invite, target: "_blank", rel: "noopener" }, "Add our bot to your Discord server")));
    body.replaceChildren(...parts);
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
