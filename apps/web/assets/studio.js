// Myna Studio, the browser half. No framework: the page is one shell and this
// file draws each tab into #view. Every value from the server goes in through
// textContent or an attribute, never innerHTML, so post text cannot inject.
"use strict";

const API = "/studio/api";
const $ = (id) => document.getElementById(id);
const state = { me: null, ws: null, summary: null, channels: [], networks: [], plans: [], posts: [], tab: "calendar", cursor: startOfDay(new Date()), mode: "month", dragId: null };

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

async function api(path, opts = {}) {
  const init = { method: opts.method || "GET", headers: { accept: "application/json" }, credentials: "same-origin" };
  if (init.method !== "GET") init.headers["x-studio"] = "1";
  if (opts.body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const r = await fetch(API + path, init);
  const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (r.status === 401 && data.signIn) {
    showLanding();
    throw new Error(data.error || "Sign in first.");
  }
  if (!r.ok || data.ok === false) {
    const e = new Error(data.error || `HTTP ${r.status}`);
    e.status = r.status;
    e.data = data;
    throw e;
  }
  return data;
}
const wsApi = (path, opts) => api(`/w/${encodeURIComponent(state.ws)}${path}`, opts);

function notice(text, ok) {
  const n = $("notice");
  n.textContent = text || "";
  n.hidden = !text;
  n.classList.toggle("ok", !!ok);
  if (text) n.scrollIntoView({ block: "nearest" });
}
const status = (t) => {
  $("status").textContent = t || "";
  $("status").hidden = !t;
};

// ── dates ──────────────────────────────────────────────────────────────────
function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const fmtTime = (d) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const fmtDate = (d) => d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
function localInput(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function rangeFor() {
  if (state.mode === "week") {
    const start = addDays(state.cursor, -state.cursor.getDay());
    return { start, end: addDays(start, 7), days: 7 };
  }
  const first = new Date(state.cursor.getFullYear(), state.cursor.getMonth(), 1);
  const start = addDays(first, -first.getDay());
  const last = new Date(state.cursor.getFullYear(), state.cursor.getMonth() + 1, 0);
  const end = addDays(last, 7 - last.getDay());
  return { start, end, days: Math.round((end - start) / 86400000) };
}

// ── boot ───────────────────────────────────────────────────────────────────
async function boot() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("error")) notice(`Sign-in did not finish: ${hash.get("error").replace(/_/g, " ")}`);
  const [plans, networks] = await Promise.all([api("/plans").catch(() => ({ plans: [] })), api("/networks").catch(() => ({ networks: [] }))]);
  state.plans = plans.plans;
  state.networks = networks.networks;
  try {
    state.me = await api("/me");
  } catch (e) {
    if (e.status === 503) status("Myna Studio is not switched on for this server yet.");
    return showLanding();
  }
  const wanted = hash.get("w") || localStorageGet("studio.ws");
  state.ws = (state.me.workspaces.find((w) => w.id === wanted) || state.me.workspaces[0] || {}).id;
  if (hash.toString()) history.replaceState(null, "", location.pathname);
  showStudio();
}

function localStorageGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function localStorageSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {}
}

function planCard(p, opts = {}) {
  const lim = (n, unit) => (n === null ? `Unlimited ${unit}` : `${n} ${unit}`);
  return h(
    "div",
    { class: `plan${opts.current ? " current" : ""}` },
    h("h3", {}, p.name),
    h("div", { class: "price" }, p.priceUsd ? `$${p.priceUsd}` : "$0", h("span", { class: "muted small" }, p.priceUsd ? " / 30 days" : " forever")),
    h("p", { class: "muted small" }, p.blurb),
    h("ul", {}, h("li", {}, `${p.channels} channels`), h("li", {}, lim(p.members, p.members === 1 ? "seat" : "seats")), h("li", {}, lim(p.postsPerMonth, "posts a month")), h("li", {}, p.approvals ? "Approvals" : "No approvals")),
    opts.action || null,
  );
}

function showLanding() {
  status("");
  $("studio").hidden = true;
  $("landing").hidden = false;
  for (const id of ["ws-select", "balance", "user-name", "signout"]) $(id).hidden = true;
  const plans = $("plans");
  plans.replaceChildren(...state.plans.map((p) => planCard(p)));
}

function showStudio() {
  status("");
  $("landing").hidden = true;
  $("studio").hidden = false;
  $("user-name").textContent = state.me.user.name;
  $("user-name").hidden = false;
  $("signout").hidden = false;
  const bal = $("balance");
  const c0 = state.me.c0mpute;
  bal.href = `${state.me.c0mputeUrl}/checkout`;
  bal.textContent = c0 && c0.balanceUsd !== null ? `c0mpute $${c0.balanceUsd.toFixed(2)} · top up` : "c0mpute balance · top up";
  bal.classList.toggle("low", !!c0 && c0.balanceUsd !== null && c0.balanceUsd < 1);
  bal.hidden = false;
  const sel = $("ws-select");
  sel.replaceChildren(...state.me.workspaces.map((w) => h("option", { value: w.id, selected: w.id === state.ws }, `${w.name} (${w.role})`)), h("option", { value: "__new" }, "+ New workspace"));
  sel.hidden = false;
  refreshWorkspace().catch((e) => notice(e.message));
}

async function refreshWorkspace() {
  localStorageSet("studio.ws", state.ws);
  const [summary, channels] = await Promise.all([wsApi("/"), wsApi("/channels")]);
  state.summary = summary.workspace;
  state.channels = channels.channels;
  const pc = $("pending-count");
  pc.textContent = String(state.summary.usage.pending);
  pc.hidden = !state.summary.usage.pending;
  await render();
}

async function render() {
  for (const b of document.querySelectorAll(".tabs button")) {
    if (b.dataset.tab === state.tab) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  const view = $("view");
  view.replaceChildren(h("p", { class: "muted" }, "Loading…"));
  try {
    const draw = { calendar: drawCalendar, approvals: drawApprovals, channels: drawChannels, team: drawTeam, analytics: drawAnalytics, plan: drawPlan }[state.tab];
    view.replaceChildren(await draw());
  } catch (e) {
    view.replaceChildren(h("p", { class: "notice" }, e.message));
  }
}

// ── calendar ───────────────────────────────────────────────────────────────
const canWrite = () => state.summary && state.summary.role !== "viewer";
const canAdmin = () => state.summary && (state.summary.role === "owner" || state.summary.role === "admin");

async function loadPosts() {
  const { start, end } = rangeFor();
  const data = await wsApi(`/posts?from=${encodeURIComponent(start.toISOString())}&to=${encodeURIComponent(end.toISOString())}`);
  state.posts = data.posts;
}

function chip(post) {
  const when = post.scheduledFor ? new Date(post.scheduledFor) : null;
  const draggable = canWrite() && ["draft", "pending", "scheduled", "failed"].includes(post.status);
  return h(
    "button",
    {
      type: "button",
      class: "post-chip",
      "data-status": post.status,
      draggable: draggable ? "true" : null,
      title: `${post.status}${when ? ` · ${when.toLocaleString()}` : ""}\n${post.text.slice(0, 280)}`,
      onclick: () => openComposer(post),
      ondragstart: (ev) => {
        state.dragId = post.id;
        ev.dataTransfer.setData("text/plain", post.id);
        ev.dataTransfer.effectAllowed = "move";
      },
    },
    when ? `${fmtTime(when)} ` : "",
    post.title || post.text.split("\n")[0].slice(0, 60),
  );
}

async function dropOn(day, postId) {
  const post = state.posts.find((p) => p.id === postId);
  if (!post) return;
  const old = post.scheduledFor ? new Date(post.scheduledFor) : null;
  const when = new Date(day);
  if (old) when.setHours(old.getHours(), old.getMinutes(), 0, 0);
  else when.setHours(9, 0, 0, 0);
  if (old && when.getTime() === old.getTime()) return;
  try {
    const r = await wsApi(`/posts/${encodeURIComponent(postId)}`, { method: "PATCH", body: { scheduledFor: when.toISOString() } });
    notice(r.post.status === "pending" ? `Moved to ${fmtDate(when)}; waiting for approval again.` : `Moved to ${fmtDate(when)} ${fmtTime(when)}.`, true);
    await refreshWorkspace();
  } catch (e) {
    notice(e.message);
  }
}

async function drawCalendar() {
  await loadPosts();
  const { start, days } = rangeFor();
  const today = startOfDay(new Date());
  const title = state.mode === "week" ? `Week of ${fmtDate(start)}` : state.cursor.toLocaleDateString([], { month: "long", year: "numeric" });
  const step = (n) => () => {
    state.cursor = state.mode === "week" ? addDays(state.cursor, 7 * n) : new Date(state.cursor.getFullYear(), state.cursor.getMonth() + n, 1);
    render();
  };
  const toolbar = h(
    "div",
    { class: "toolbar" },
    h("h2", {}, title),
    h("button", { type: "button", onclick: step(-1), "aria-label": "Previous" }, "‹"),
    h("button", { type: "button", onclick: () => ((state.cursor = startOfDay(new Date())), render()) }, "Today"),
    h("button", { type: "button", onclick: step(1), "aria-label": "Next" }, "›"),
    h("select", { "aria-label": "View", onchange: (e) => ((state.mode = e.target.value), render()) }, h("option", { value: "month", selected: state.mode === "month" }, "Month"), h("option", { value: "week", selected: state.mode === "week" }, "Week")),
    h("span", { class: "spacer" }),
    canWrite() ? h("button", { type: "button", class: "primary", onclick: () => openComposer(null) }, "New post") : null,
  );
  const grid = h("div", { class: `cal ${state.mode}` }, ...["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => h("div", { class: "dow" }, d)));
  for (let i = 0; i < days; i++) {
    const day = addDays(start, i);
    const posts = state.posts.filter((p) => p.scheduledFor && sameDay(new Date(p.scheduledFor), day)).sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor));
    const cell = h(
      "div",
      {
        class: `day${day.getMonth() !== state.cursor.getMonth() && state.mode === "month" ? " other" : ""}${sameDay(day, today) ? " today" : ""}`,
        ondragover: (ev) => {
          if (!state.dragId) return;
          ev.preventDefault();
          cell.classList.add("over");
        },
        ondragleave: () => cell.classList.remove("over"),
        ondrop: (ev) => {
          ev.preventDefault();
          cell.classList.remove("over");
          const id = ev.dataTransfer.getData("text/plain") || state.dragId;
          state.dragId = null;
          dropOn(day, id);
        },
      },
      h("button", { type: "button", class: "num", title: canWrite() ? "New post on this day" : null, onclick: () => canWrite() && openComposer(null, day) }, String(day.getDate())),
      ...posts.map(chip),
    );
    grid.append(cell);
  }
  const drafts = state.posts.filter((p) => !p.scheduledFor);
  const side = h(
    "aside",
    { class: "drafts" },
    h("h3", {}, "Drafts"),
    h("p", { class: "muted small" }, drafts.length ? "Drag one onto a day to schedule it at 9:00." : "Posts saved without a time show up here."),
    ...drafts.map(chip),
    h("p", { class: "muted small" }, "Colors: teal scheduled, amber waiting for approval, green sent, red failed."),
  );
  return h("div", {}, toolbar, h("div", { class: "cal-wrap" }, grid, side));
}

// ── composer ───────────────────────────────────────────────────────────────
function networkOf(channel) {
  return state.networks.find((n) => n.id === channel.network) || { charLimit: 0, name: channel.network, needsTitle: false };
}

function openComposer(post, day) {
  const dlg = $("composer");
  const editable = !post || ["draft", "pending", "scheduled", "failed"].includes(post.status);
  const readOnly = !canWrite() || !editable;
  const picked = new Set(post ? post.targets.map((t) => t.channelId) : state.channels.map((c) => c.id).slice(0, 1));
  let when = post && post.scheduledFor ? new Date(post.scheduledFor) : null;
  if (!post && day) {
    when = new Date(day);
    when.setHours(9, 0, 0, 0);
  }
  if (!post && !day) when = new Date(Date.now() + 3600_000);

  const text = h("textarea", { id: "c-text", "aria-label": "Post text", disabled: readOnly, placeholder: "What do you want to say?" });
  text.value = post ? post.text : "";
  const title = h("input", { id: "c-title", type: "text", placeholder: "Title (blogs and dev.to need one; derived from the text if empty)", disabled: readOnly });
  title.value = (post && post.title) || "";
  const whenInput = h("input", { id: "c-when", type: "datetime-local", disabled: readOnly });
  whenInput.value = when ? localInput(when) : "";
  const counters = h("div", { class: "counters" });
  const titleWrap = h("div", {}, h("label", { for: "c-title" }, "Title"), title);

  const update = () => {
    counters.replaceChildren();
    let needsTitle = false;
    for (const c of state.channels.filter((c) => picked.has(c.id))) {
      const n = networkOf(c);
      needsTitle ||= n.needsTitle;
      const len = [...text.value].length;
      counters.append(h("span", { class: n.charLimit && len > n.charLimit ? "over" : null }, n.charLimit ? `${n.name} ${len}/${n.charLimit}${len > n.charLimit ? " (threaded or cut)" : ""}` : `${n.name} ${len}`));
    }
    titleWrap.hidden = !needsTitle && !title.value;
  };
  text.addEventListener("input", update);

  const targets = h(
    "div",
    { class: "targets" },
    state.channels.length
      ? state.channels.map((c) => {
          const box = h("input", { type: "checkbox", checked: picked.has(c.id), disabled: readOnly, onchange: (e) => (e.target.checked ? picked.add(c.id) : picked.delete(c.id), update()) });
          return h("label", {}, box, `${networkOf(c).name}: ${c.name}`);
        })
      : h("p", { class: "muted" }, "No channels yet. Connect one on the Channels tab first."),
  );

  const results = post && post.targets.some((t) => t.status !== "waiting")
    ? h(
        "div",
        { class: "result" },
        h("label", {}, "Delivery"),
        ...post.targets.map((t) => {
          const c = state.channels.find((x) => x.id === t.channelId);
          const name = c ? `${networkOf(c).name}: ${c.name}` : "removed channel";
          return h("div", {}, `${name}: `, t.url ? h("a", { href: t.url, target: "_blank", rel: "noopener" }, t.status) : h("span", { class: t.status === "failed" ? "err" : null }, t.status), t.error ? h("span", { class: "err" }, ` ${t.error}`) : null, t.likes !== null && t.likes !== undefined ? ` · ${t.likes} likes, ${t.reposts ?? 0} reposts, ${t.replies ?? 0} replies` : "");
        }),
      )
    : null;

  // AI writer
  const brief = h("input", { type: "text", placeholder: "One line: what the post is about", "aria-label": "Brief" });
  const tone = h("input", { type: "text", placeholder: "Tone (optional): friendly, technical, short…", "aria-label": "Tone" });
  const aiOut = h("div");
  const aiBtn = h("button", {
    type: "button",
    onclick: async () => {
      aiBtn.disabled = true;
      aiOut.replaceChildren(h("p", { class: "muted small" }, "Writing on the c0mpute network…"));
      try {
        const nets = [...new Set(state.channels.filter((c) => picked.has(c.id)).map((c) => c.network))];
        const r = await wsApi("/ai/write", { method: "POST", body: { brief: brief.value || text.value, tone: tone.value, networks: nets } });
        const by =
          r.billed && r.billed.by === "fallback"
            ? `Written by ${r.provider} ${r.model} (the c0mpute network was busy); $${Number(r.billed.chargedUsd).toFixed(6)} charged to your c0mpute balance (2x its cost).`
            : `Written on the c0mpute network${r.model ? ` (${r.model})` : ""}; billed at network rates.`;
        aiOut.replaceChildren(
          h("p", { class: "muted small" }, by),
          ...r.drafts.map((d) => h("div", { class: "draft" }, d, h("div", {}, h("button", { type: "button", onclick: () => ((text.value = d), update()) }, "Use this")))),
        );
      } catch (e) {
        aiOut.replaceChildren(h("p", { class: "notice" }, e.message), e.message.includes("balance") ? h("a", { href: `${state.me.c0mputeUrl}/checkout`, target: "_blank", rel: "noopener" }, "Top up your c0mpute balance") : null);
      } finally {
        aiBtn.disabled = false;
      }
    },
  }, "Write 3 drafts with AI");
  const ai = readOnly ? null : h("div", { class: "ai" }, h("b", {}, "AI writer"), h("p", { class: "muted small" }, "Runs on the c0mpute network, billed per draft to your c0mpute balance at network rates. If the network is busy, OpenAI or Anthropic writes it and you pay 2x their cost; each answer says which."), h("div", { class: "row" }, h("div", { class: "grow" }, brief), h("div", { class: "grow" }, tone), aiBtn), aiOut);

  const err = h("p", { class: "notice", hidden: true });
  const save = (mode) => async () => {
    err.hidden = true;
    const body = { text: text.value, title: title.value || null, channels: [...picked] };
    if (mode === "draft") {
      body.draft = true;
      body.scheduledFor = whenInput.value ? new Date(whenInput.value).toISOString() : null;
    } else if (mode === "now") {
      body.scheduledFor = new Date().toISOString();
    } else {
      if (!whenInput.value) {
        err.textContent = "Pick a date and time, or save as a draft.";
        err.hidden = false;
        return;
      }
      body.scheduledFor = new Date(whenInput.value).toISOString();
    }
    try {
      const r = post ? await wsApi(`/posts/${encodeURIComponent(post.id)}`, { method: "PATCH", body }) : await wsApi("/posts", { method: "POST", body });
      dlg.close();
      notice(r.post.status === "pending" ? "Saved. It waits for an owner or admin to approve it." : r.post.status === "draft" ? "Draft saved." : mode === "now" ? "Going out within a minute." : "Scheduled.", true);
      await refreshWorkspace();
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
    }
  };
  const approvals = state.summary.approvalsActive && !canAdmin();
  const actions = h(
    "div",
    { class: "actions" },
    post && !readOnly ? h("button", { type: "button", class: "danger", onclick: async () => { if (!confirm("Delete this post?")) return; try { await wsApi(`/posts/${encodeURIComponent(post.id)}`, { method: "DELETE" }); dlg.close(); await refreshWorkspace(); } catch (e) { err.textContent = e.message; err.hidden = false; } } }, "Delete") : null,
    h("button", { type: "button", onclick: () => dlg.close() }, readOnly ? "Close" : "Cancel"),
    readOnly ? null : h("button", { type: "button", onclick: save("draft") }, "Save draft"),
    readOnly ? null : h("button", { type: "button", onclick: save("now") }, approvals ? "Submit to go out now" : "Post now"),
    readOnly ? null : h("button", { type: "button", class: "primary", onclick: save("schedule") }, approvals ? "Submit for approval" : "Schedule"),
  );

  dlg.replaceChildren(
    h("h2", { id: "composer-title" }, post ? (readOnly ? "Post" : "Edit post") : "New post"),
    post && post.note ? h("p", { class: "notice" }, `Reviewer note: ${post.note}`) : null,
    h("label", {}, "Channels"),
    targets,
    h("label", { for: "c-text" }, "Text"),
    text,
    counters,
    titleWrap,
    h("label", { for: "c-when" }, "When (your time)"),
    whenInput,
    results,
    ai,
    err,
    actions,
  );
  update();
  dlg.showModal();
}

// ── approvals ──────────────────────────────────────────────────────────────
async function drawApprovals() {
  const now = new Date();
  const data = await wsApi(`/posts?from=${encodeURIComponent(addDays(now, -60).toISOString())}&to=${encodeURIComponent(addDays(now, 365).toISOString())}`);
  const pending = data.posts.filter((p) => p.status === "pending");
  const wrap = h("div", {}, h("h2", {}, "Waiting for approval"));
  if (!state.summary.plan.limits.approvals) wrap.append(h("p", { class: "muted" }, "Approvals come with the Team and Agency plans. On them, editors' posts wait here for an owner or admin."));
  else if (!state.summary.approvals) wrap.append(h("p", { class: "muted" }, "Approvals are off for this workspace. Turn them on in the Team tab."));
  if (!pending.length) wrap.append(h("p", { class: "muted" }, "Nothing is waiting."));
  for (const p of pending) {
    const note = h("input", { type: "text", placeholder: "Note for the author (optional)", "aria-label": "Note" });
    const act = (decision) => async () => {
      try {
        await wsApi(`/posts/${encodeURIComponent(p.id)}/review`, { method: "POST", body: { decision, note: note.value } });
        notice(decision === "approve" ? "Approved and scheduled." : "Sent back to drafts.", true);
        await refreshWorkspace();
      } catch (e) {
        notice(e.message);
      }
    };
    wrap.append(
      h(
        "div",
        { class: "card" },
        h("div", { class: "status" }, p.scheduledFor ? new Date(p.scheduledFor).toLocaleString() : "no time"),
        h("p", {}, p.text),
        h("p", { class: "muted small" }, p.targets.map((t) => { const c = state.channels.find((x) => x.id === t.channelId); return c ? `${networkOf(c).name}: ${c.name}` : "?"; }).join(", ")),
        canAdmin() ? h("div", { class: "row" }, h("div", { class: "grow" }, note), h("button", { type: "button", onclick: act("reject") }, "Send back"), h("button", { type: "button", class: "primary", onclick: act("approve") }, "Approve")) : h("p", { class: "muted small" }, "An owner or admin approves this."),
      ),
    );
  }
  return wrap;
}

// ── channels ───────────────────────────────────────────────────────────────
async function drawChannels() {
  const lim = state.summary.plan.limits.channels;
  const wrap = h("div", {}, h("h2", {}, `Channels (${state.channels.length} of ${lim})`));
  for (const c of state.channels) {
    wrap.append(
      h(
        "div",
        { class: "card row" },
        h("div", { class: "grow" }, h("b", {}, networkOf(c).name), " ", c.name, h("div", { class: "muted small" }, `Connected ${new Date(c.addedAt).toLocaleDateString()}`)),
        canAdmin() ? h("button", { type: "button", class: "danger", onclick: async () => { if (!confirm(`Remove ${c.name}? Scheduled posts to it will skip it.`)) return; try { await wsApi(`/channels/${encodeURIComponent(c.id)}`, { method: "DELETE" }); await refreshWorkspace(); } catch (e) { notice(e.message); } } }, "Remove") : null,
      ),
    );
  }
  if (!canAdmin()) return wrap;
  const sel = h("select", { "aria-label": "Network" }, h("option", { value: "" }, "Choose a network…"), ...state.networks.map((n) => h("option", { value: n.id }, n.name)));
  const fields = h("div");
  const err = h("p", { class: "notice", hidden: true });
  sel.addEventListener("change", () => {
    const n = state.networks.find((x) => x.id === sel.value);
    fields.replaceChildren();
    if (!n) return;
    fields.append(h("p", { class: "muted small" }, n.how));
    for (const f of n.fields) {
      fields.append(h("label", { for: `f-${f.key}` }, f.label + (f.optional ? " (optional)" : "")), h("input", { id: `f-${f.key}`, name: f.key, type: f.secret ? "password" : "text", placeholder: f.placeholder || "", autocomplete: "off" }));
      if (f.help) fields.append(h("div", { class: "muted small" }, f.help));
    }
  });
  const add = h("button", {
    type: "button",
    class: "primary",
    onclick: async () => {
      err.hidden = true;
      const n = state.networks.find((x) => x.id === sel.value);
      if (!n) return;
      const values = {};
      for (const input of fields.querySelectorAll("input")) values[input.name] = input.value;
      add.disabled = true;
      try {
        await wsApi("/channels", { method: "POST", body: { network: n.id, fields: values } });
        notice(`${n.name} connected.`, true);
        await refreshWorkspace();
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
        if (e.status === 402) err.append(" ", h("button", { type: "button", class: "linkish", onclick: () => ((state.tab = "plan"), render()) }, "See plans"));
      } finally {
        add.disabled = false;
      }
    },
  }, "Connect");
  wrap.append(h("div", { class: "card" }, h("h3", {}, "Connect a channel"), sel, fields, err, h("div", { class: "actions" }, add), h("p", { class: "muted small" }, "Credentials are checked with the network, then stored encrypted. LinkedIn, Threads, Instagram and YouTube need their own app sign-in and are coming next; the myna CLI already posts to them.")));
  return wrap;
}

// ── team ───────────────────────────────────────────────────────────────────
async function drawTeam() {
  const data = await wsApi("/members");
  const s = state.summary;
  const wrap = h("div", {}, h("h2", {}, `Team (${data.members.length} of ${s.plan.limits.members ?? "unlimited"} seats)`));
  const rows = data.members.map((m) => {
    const roleCell = canAdmin() && m.role !== "owner"
      ? h("select", { "aria-label": `Role for ${m.name}`, onchange: async (e) => { try { await wsApi(`/members/${encodeURIComponent(m.userId)}`, { method: "PATCH", body: { role: e.target.value } }); notice("Role changed.", true); } catch (x) { notice(x.message); } } }, ...["admin", "editor", "viewer"].map((r) => h("option", { value: r, selected: r === m.role }, r)))
      : m.role;
    return h("tr", {}, h("td", {}, m.name), h("td", {}, roleCell), h("td", {}, canAdmin() && m.role !== "owner" ? h("button", { type: "button", class: "danger", onclick: async () => { if (!confirm(`Remove ${m.name}?`)) return; try { await wsApi(`/members/${encodeURIComponent(m.userId)}`, { method: "DELETE" }); await render(); } catch (x) { notice(x.message); } } }, "Remove") : ""));
  });
  wrap.append(h("div", { class: "table-scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Role"), h("th", {}, ""))), h("tbody", {}, ...rows))));
  if (canAdmin()) {
    const role = h("select", { "aria-label": "Invite role" }, ...["editor", "admin", "viewer"].map((r) => h("option", { value: r }, r)));
    const out = h("div");
    wrap.append(
      h(
        "div",
        { class: "card" },
        h("h3", {}, "Invite someone"),
        h("p", { class: "muted small" }, "They sign in with their own c0mpute account through the link. It works once, for 7 days."),
        h("div", { class: "row" }, role, h("button", { type: "button", class: "primary", onclick: async () => { try { const r = await wsApi("/invites", { method: "POST", body: { role: role.value } }); const input = h("input", { type: "text", readonly: true, value: r.url, class: "grow" }); out.replaceChildren(h("div", { class: "row" }, input, h("button", { type: "button", onclick: () => navigator.clipboard && navigator.clipboard.writeText(r.url) }, "Copy"))); input.select(); } catch (e) { out.replaceChildren(h("p", { class: "notice" }, e.message)); } } }, "Make invite link")),
        out,
      ),
    );
    const nameInput = h("input", { type: "text", value: s.name, "aria-label": "Workspace name" });
    const appr = h("input", { type: "checkbox", checked: s.approvals, disabled: !s.plan.limits.approvals });
    wrap.append(
      h(
        "div",
        { class: "card" },
        h("h3", {}, "Workspace"),
        h("label", {}, "Name"),
        nameInput,
        h("label", {}, appr, " Editors' posts need approval", s.plan.limits.approvals ? "" : " (Team and Agency plans)"),
        h("div", { class: "actions" }, h("button", { type: "button", class: "primary", onclick: async () => { try { await wsApi("/", { method: "PATCH", body: { name: nameInput.value, approvals: appr.checked } }); notice("Saved.", true); state.me = await api("/me"); showStudio(); } catch (e) { notice(e.message); } } }, "Save")),
      ),
    );
  }
  return wrap;
}

// ── analytics ──────────────────────────────────────────────────────────────
async function drawAnalytics() {
  const { analytics: a } = await wsApi("/analytics?days=30");
  const sum = (k) => a.perChannel.reduce((n, r) => n + (r[k] || 0), 0);
  const max = Math.max(1, ...a.perDay.map((d) => d.sent + d.failed));
  const refresh = h("button", { type: "button", onclick: async () => { refresh.disabled = true; try { const r = await wsApi("/analytics/refresh", { method: "POST" }); notice(`Updated engagement on ${r.refreshed} post(s).`, true); await render(); } catch (e) { notice(e.message); } finally { refresh.disabled = false; } } }, "Refresh engagement");
  return h(
    "div",
    {},
    h("div", { class: "toolbar" }, h("h2", {}, "Last 30 days"), h("span", { class: "spacer" }), refresh),
    h("div", { class: "kpis" }, ...[["Sent", sum("sent")], ["Failed", sum("failed")], ["Likes", sum("likes")], ["Reposts", sum("reposts")], ["Replies", sum("replies")]].map(([k, v]) => h("div", { class: "kpi" }, h("b", {}, String(v)), k))),
    h("div", { class: "card" }, h("h3", {}, "Sends per day"), a.perDay.length ? h("div", { class: "bars", role: "img", "aria-label": "Sends per day" }, ...a.perDay.map((d) => { const bar = h("span", { title: `${d.day}: ${d.sent} sent, ${d.failed} failed` }); bar.style.height = `${Math.round(((d.sent + d.failed) / max) * 100)}%`; return bar; })) : h("p", { class: "muted" }, "Nothing sent yet.")),
    h("div", { class: "card table-scroll" }, h("h3", {}, "Per channel"), h("table", {}, h("thead", {}, h("tr", {}, ...["Channel", "Sent", "Failed", "Likes", "Reposts", "Replies"].map((t) => h("th", {}, t)))), h("tbody", {}, ...a.perChannel.map((r) => h("tr", {}, h("td", {}, `${r.network}: ${r.handle}`), ...["sent", "failed", "likes", "reposts", "replies"].map((k) => h("td", {}, String(r[k])))))))),
    h("div", { class: "card" }, h("h3", {}, "Top posts"), ...(a.top.length ? a.top.map((t) => h("p", {}, t.url ? h("a", { href: t.url, target: "_blank", rel: "noopener" }, t.network) : t.network, `: ${t.text} · ${t.likes} likes, ${t.reposts} reposts, ${t.replies} replies`)) : [h("p", { class: "muted" }, "Engagement shows up here after a refresh, for networks that report it (Bluesky, Mastodon, Misskey, Lemmy, dev.to).")])),
  );
}

// ── plan and billing ───────────────────────────────────────────────────────
async function drawPlan() {
  const s = state.summary;
  const c0 = state.me.c0mputeUrl;
  const wrap = h("div", {}, h("h2", {}, `${s.name}: ${s.plan.name} plan`));
  wrap.append(
    h(
      "p",
      { class: "muted" },
      s.plan.until && s.plan.id !== "free" ? `Paid through ${new Date(s.plan.until).toLocaleDateString()}. ` : "",
      `Using ${s.usage.channels} of ${s.plan.limits.channels} channels, ${s.usage.members} of ${s.plan.limits.members ?? "unlimited"} seats, ${s.usage.month}${s.plan.limits.postsPerMonth ? ` of ${s.plan.limits.postsPerMonth}` : ""} posts this month.`,
    ),
  );
  if (!state.me.billing && s.role === "owner") wrap.append(h("p", { class: "notice" }, "Your c0mpute sign-in does not include billing yet, so plans cannot be bought from it. Sign out and sign in again to grant it."));
  const out = h("div");
  const cards = state.plans.map((p) => {
    const current = p.id === s.plan.id;
    let action = null;
    if (p.priceUsd && s.role === "owner") {
      const btn = h("button", {
        type: "button",
        class: current ? null : "primary",
        onclick: async () => {
          const switching = s.plan.id !== "free" && s.plan.id !== p.id;
          if (!confirm(`Take $${p.priceUsd} from your c0mpute balance for 30 days of ${p.name}?${switching ? " The days left on your current plan are not carried over." : ""}`)) return;
          btn.disabled = true;
          const nonce = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
          try {
            const r = await wsApi("/plan", { method: "POST", body: { plan: p.id, nonce } });
            if (r.charged) {
              notice(`${p.name} is on until ${new Date(r.until || Date.now()).toLocaleDateString()}.`, true);
              state.me = await api("/me");
              showStudio();
            } else {
              out.replaceChildren(h("div", { class: "notice" }, `Your c0mpute balance${r.balanceUsd !== null && r.balanceUsd !== undefined ? ` ($${Number(r.balanceUsd).toFixed(2)})` : ""} does not cover $${r.priceUsd}. `, h("a", { href: r.topUpUrl, target: "_blank", rel: "noopener" }, "Top it up with CoinPay"), ", then buy again."));
            }
          } catch (e) {
            out.replaceChildren(h("p", { class: "notice" }, e.message));
          } finally {
            btn.disabled = false;
          }
        },
      }, current ? "Extend 30 days" : `Buy 30 days, $${p.priceUsd}`);
      action = btn;
    }
    return planCard(p, { current, action });
  });
  wrap.append(h("div", { class: "plans" }, ...cards), out);
  if (s.role !== "owner") wrap.append(h("p", { class: "muted small" }, "Only the workspace owner can buy a plan."));
  wrap.append(
    h(
      "div",
      { class: "promo" },
      h("h3", {}, "Your c0mpute balance does more"),
      h("p", {}, "The balance that pays for this plan also rents a Linux desktop or shell by the day, runs private AI chat and an OpenAI-compatible API, and hosts apps, all on the c0mpute network."),
      h("div", { class: "row" }, h("a", { class: "button", href: `${c0}/checkout`, target: "_blank", rel: "noopener" }, "Top up"), h("a", { href: `${c0}/rent`, target: "_blank", rel: "noopener" }, "Rent a desktop or shell"), h("a", { href: `${c0}/chat`, target: "_blank", rel: "noopener" }, "AI chat"), h("a", { href: `${c0}/solutions`, target: "_blank", rel: "noopener" }, "Everything c0mpute runs")),
    ),
  );
  return wrap;
}

// ── wiring ─────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => ((state.tab = b.dataset.tab), notice(""), render()));
  $("signout").addEventListener("click", async () => {
    await api("/auth/signout", { method: "POST" }).catch(() => {});
    location.reload();
  });
  $("ws-select").addEventListener("change", async (e) => {
    if (e.target.value === "__new") {
      const name = prompt("Name the new workspace");
      if (!name) return void (e.target.value = state.ws);
      try {
        const r = await api("/workspaces", { method: "POST", body: { name } });
        state.ws = r.id;
        state.me = await api("/me");
        showStudio();
      } catch (x) {
        notice(x.message);
      }
      return;
    }
    state.ws = e.target.value;
    refreshWorkspace().catch((x) => notice(x.message));
  });
  boot().catch((e) => status(e.message));
});
