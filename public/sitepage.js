// The Privacy Policy (/privacy) and Terms of Service (/terms) pages: the page text, plus an Edit tab for
// site admins and staff with the "about" power. The page's slug and name come from <body data-page data-title>.
(() => {
  const $ = (id) => document.getElementById(id);
  const slug = document.body.dataset.page;
  const title = document.body.dataset.title;
  let page = null;
  let me = null;

  function draw() {
    $("page-body").replaceChildren(...(page.content ? rulesContent(page.content) : [el("p", { class: "muted" }, "Nothing here yet.")]));
    $("page-updated").textContent = page.updated_at ? `Last saved ${formatDateTime(page.updated_at)}${page.updated_by ? ` by ${page.updated_by}` : ""}.` : "Not saved yet: this is the starter draft.";
    $("default-note").hidden = !page.is_default;
  }

  function showTab(name) {
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    $("tab-view").hidden = name !== "view";
    $("tab-edit").hidden = name !== "edit";
    history.replaceState(null, "", name === "edit" ? `/${slug}?tab=edit` : `/${slug}`);
  }

  $("preview-btn").addEventListener("click", () => {
    $("preview-card").hidden = false;
    $("preview-body").replaceChildren(...rulesContent($("page-text").value));
  });

  handleForm($("edit-form"), async (data) => {
    const { updated_at } = await api(`/admin/pages/${slug}`, { method: "PUT", body: data });
    page = { content: data.content.trim(), updated_at, updated_by: me.user.username, is_default: false };
    draw();
    $("preview-card").hidden = true;
    $("page-notice").textContent = `${title} saved.`;
    showTab("view");
  });

  (async () => {
    try {
      const [m, data] = await Promise.all([getMe(), api(`/pages/${slug}`)]);
      me = m;
      renderNav(me);
      page = data.page;
      draw();
      if (canDo(me, "about")) {
        $("page-text").value = page.content || "";
        $("tabs").hidden = false;
        $("tabs").addEventListener("click", (e) => { const b = e.target.closest("button[data-tab]"); if (b) showTab(b.dataset.tab); });
        if (new URLSearchParams(location.search).get("tab") === "edit") showTab("edit");
      }
    } catch (err) {
      renderNav(null);
      $("page-error").textContent = err.message;
    }
  })();
})();
