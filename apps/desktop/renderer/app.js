/**
 * The desktop renderer.
 *
 * No framework and no build step: the whole app is a few hundred lines of DOM.
 * Every call goes through window.myna, which the preload defines; this file has
 * no access to Node, the filesystem or the network.
 */
const api = window.myna;

const state = {
  accounts: [],
  networks: [],
  directories: [],
  targets: new Set(),
  media: [],
  graphicPath: null,
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function status(message, kind = "") {
  const element = $("#status");
  element.textContent = message;
  element.className = `status ${kind}`;
  if (message) setTimeout(() => {
    if (element.textContent === message) element.textContent = "";
  }, 8000);
}

async function guard(fn, busyMessage) {
  try {
    if (busyMessage) status(busyMessage);
    return await fn();
  } catch (error) {
    status(error.message, "error");
    return undefined;
  }
}

/* ---------------------------------------------------------------- navigation */

for (const button of $$(".nav")) {
  button.addEventListener("click", () => {
    for (const other of $$(".nav")) other.removeAttribute("aria-current");
    button.setAttribute("aria-current", "true");
    for (const view of $$(".view")) view.hidden = view.dataset.view !== button.dataset.view;
    refresh(button.dataset.view);
  });
}

function refresh(view) {
  if (view === "accounts") renderAccounts();
  if (view === "directories") renderDirectories();
  if (view === "queue") renderQueue();
  if (view === "history") renderHistory();
  if (view === "settings") renderSettings();
  if (view === "newsletter") renderNewsletter();
  if (view === "upvote") renderUpvote();
}

/* ------------------------------------------------------------------ compose */

const textarea = $("#text");
let previewTimer = null;

textarea.addEventListener("input", () => {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(renderTargets, 180);
});

async function renderTargets() {
  const list = $("#target-list");
  if (!state.accounts.length) {
    list.innerHTML = `<div class="note">No accounts yet. Connect one from the Accounts tab.</div>`;
    return;
  }

  const targets = [...state.targets];
  const preview = await guard(() => api.post.preview({ text: textarea.value, targets }));
  const byAccount = new Map((preview ?? []).map((entry) => [entry.account, entry]));

  list.innerHTML = "";
  for (const account of state.accounts) {
    const row = document.createElement("label");
    row.className = "target";

    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = state.targets.size === 0 || state.targets.has(account.id);
    box.addEventListener("change", () => {
      // An empty set means "everything", so the first change has to materialise it.
      if (!state.targets.size) state.targets = new Set(state.accounts.map((entry) => entry.id));
      if (box.checked) state.targets.add(account.id);
      else state.targets.delete(account.id);
      renderTargets();
    });

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = account.id;
    name.title = account.id;

    const count = document.createElement("span");
    const entry = byAccount.get(account.id);
    if (entry) {
      const over = entry.limit && entry.used > entry.limit;
      count.className = `count${over ? " over" : entry.parts > 1 ? " thread" : ""}`;
      count.textContent = !textarea.value
        ? entry.limit ? `${entry.limit} max` : "no limit"
        : entry.parts > 1
          ? `thread of ${entry.parts}`
          : entry.limit
            ? `${entry.used}/${entry.limit}`
            : `${entry.used}`;
    } else {
      count.className = "count";
      count.textContent = "-";
    }

    row.append(box, name, count);
    list.append(row);
  }
}

$("#btn-all").addEventListener("click", () => {
  state.targets.clear();
  renderTargets();
});
$("#btn-none").addEventListener("click", () => {
  state.targets = new Set(["__none__"]);
  renderTargets();
});

$("#btn-attach").addEventListener("click", async () => {
  const paths = await guard(() => api.media.pick());
  if (paths?.length) {
    state.media.push(...paths);
    renderAttachments();
  }
});

function renderAttachments() {
  $("#attachments").innerHTML = state.media
    .map((path) => `<span class="chip">${escapeHtml(path.split("/").pop())}</span>`)
    .join("");
}

$("#btn-post").addEventListener("click", async () => {
  const text = textarea.value.trim();
  if (!text) return status("Nothing to post.", "error");

  const targets = [...state.targets].filter((id) => id !== "__none__");
  if (state.targets.has("__none__")) return status("No targets selected.", "error");

  $("#btn-post").disabled = true;
  const results = await guard(
    () => api.post.send({ text, title: $("#title").value.trim(), targets, mediaPaths: state.media }),
    "Posting...",
  );
  $("#btn-post").disabled = false;
  if (!results) return;

  const failed = results.filter((result) => !result.ok);
  status(
    failed.length
      ? `${results.length - failed.length}/${results.length} posted. Failed: ${failed.map((r) => r.account).join(", ")}`
      : `Posted to ${results.length} account${results.length === 1 ? "" : "s"}.`,
    failed.length ? "error" : "success",
  );
  if (!failed.length) {
    textarea.value = "";
    $("#title").value = "";
    state.media = [];
    state.graphicPath = null;
    $("#graphic-preview").hidden = true;
    renderAttachments();
    renderTargets();
  }
});

/* ------------------------------------------------------------------- writer */

$("#btn-draft").addEventListener("click", () => runWriter(false));
$("#btn-link").addEventListener("click", () => runWriter(true));

async function runWriter(fromLink) {
  const input = $("#ai-input").value.trim();
  if (!input) return status(fromLink ? "Paste a link first." : "What should it be about?", "error");

  const available = await guard(() => api.ai.available());
  if (!available?.ok) return status(available?.reason ?? "The writer is not configured.", "error");

  const networks = [...new Set(state.accounts
    .filter((account) => state.targets.size === 0 || state.targets.has(account.id))
    .map((account) => account.network))];

  const drafts = await guard(
    () => api.ai.draft(fromLink ? { url: input, networks } : { prompt: input }),
    fromLink ? "Reading the link..." : "Writing...",
  );
  if (!drafts?.length) return;

  const first = drafts[0];
  textarea.value = first.hashtags?.length ? `${first.text}\n\n${first.hashtags.join(" ")}` : first.text;
  $("#ai-note").textContent =
    drafts.length > 1
      ? `Drafted ${drafts.length} per-network variants; showing ${first.network || "the first"}. Edit before posting.`
      : "Drafted. Edit before posting.";
  renderTargets();
  status("Draft ready.", "success");
}

$("#btn-graphic").addEventListener("click", async () => {
  const input = $("#ai-input").value.trim() || textarea.value.trim();
  if (!input) return status("Give it a link or a topic first.", "error");

  const result = await guard(
    () => api.ai.infographic({ input, style: $("#graphic-style").value }),
    "Building the infographic...",
  );
  if (!result) return;

  state.graphicPath = result.path;
  state.media = [result.path];
  renderAttachments();

  const preview = $("#graphic-preview");
  preview.src = result.dataUrl;
  preview.hidden = false;

  if (!textarea.value.trim() && result.copy.caption) {
    const tags = result.copy.hashtags?.length ? `\n\n${result.copy.hashtags.join(" ")}` : "";
    textarea.value = `${result.copy.caption}${tags}`;
    renderTargets();
  }
  status("Infographic attached.", "success");
});

/* ----------------------------------------------------------------- accounts */

async function renderAccounts() {
  state.accounts = (await guard(() => api.accounts.list())) ?? [];
  const list = $("#account-list");

  if (!state.accounts.length) {
    list.innerHTML = `<div class="note">Nothing connected yet. "Connect an account" asks for whatever that network accepts.</div>`;
    return;
  }

  list.innerHTML = "";
  for (const account of state.accounts) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML =
      `<div><div class="title">${escapeHtml(account.id)}</div>` +
      `<div class="sub">${escapeHtml(account.displayName ?? "")}</div></div><div class="spacer"></div>`;

    const remove = document.createElement("button");
    remove.className = "ghost";
    remove.textContent = "Disconnect";
    remove.addEventListener("click", async () => {
      await guard(() => api.accounts.logout(account.id));
      state.targets.delete(account.id);
      await renderAccounts();
      renderTargets();
      status(`Disconnected ${account.id}`, "success");
    });

    card.append(remove);
    list.append(card);
  }
  renderTargets();
}

$("#btn-add").addEventListener("click", async () => {
  if (!state.networks.length) state.networks = (await guard(() => api.networks())) ?? [];
  renderPicker("");
  $("#picker").showModal();
  $("#picker-filter").value = "";
  $("#picker-filter").focus();
});

$("#picker-filter").addEventListener("input", (event) => renderPicker(event.target.value));

const AUTH_LABEL = {
  password: "username + password",
  token: "paste a token",
  oauth1: "app keys",
  oauth2: "browser sign-in",
  device: "approve a code",
};

function renderPicker(filter) {
  const needle = filter.trim().toLowerCase();
  const list = $("#picker-list");
  list.innerHTML = "";

  for (const network of state.networks) {
    if (needle && !`${network.id} ${network.name} ${network.blurb}`.toLowerCase().includes(needle)) continue;
    const item = document.createElement("button");
    item.className = "picker-item";
    item.innerHTML =
      `<span>${escapeHtml(network.name)}</span>` +
      `<span class="how">${escapeHtml(AUTH_LABEL[network.auth.kind] ?? network.auth.kind)}</span>`;
    item.addEventListener("click", () => {
      $("#picker").close();
      openLogin(network);
    });
    list.append(item);
  }
}

// What the login dialog is currently connecting. A directory logs in exactly
// the way a network does — a few fields, then a call that verifies them — so
// the same dialog serves both, and `kind` decides only where it is saved.
let activeLogin = null;
let activeNetwork = null;

function openLogin(network, kind = "network") {
  activeNetwork = network;
  activeLogin = { kind, target: network };
  $("#login-title").textContent = `Connect ${network.name}`;
  $("#login-note").textContent = network.auth.note ?? "";
  const docs = $("#login-docs");
  docs.textContent = network.auth.docsUrl ? `Get the values here: ${network.auth.docsUrl}` : "";
  docs.href = network.auth.docsUrl ?? "#";
  docs.hidden = !network.auth.docsUrl;
  $("#login-progress").textContent = "";
  $("#login-error").textContent = "";

  const form = $("#login-form");
  form.innerHTML = "";
  for (const field of network.auth.fields) {
    const label = document.createElement("label");
    label.textContent = field.optional ? `${field.label} (optional)` : field.label;

    const input = document.createElement("input");
    input.type = field.secret ? "password" : "text";
    input.name = field.key;
    input.placeholder = field.placeholder ?? "";
    input.value = field.default ?? "";
    label.append(input);

    if (field.help) {
      const help = document.createElement("span");
      help.className = "note help";
      help.textContent = field.help;
      label.append(help);
    }
    form.append(label);
  }

  $("#login").showModal();
  form.querySelector("input")?.focus();
}

$("#login-submit").addEventListener("click", async () => {
  if (!activeNetwork) return;
  const values = {};
  for (const input of $$("#login-form input")) values[input.name] = input.value;

  for (const field of activeNetwork.auth.fields) {
    if (!field.optional && !values[field.key]?.trim()) {
      $("#login-error").textContent = `${field.label} is required.`;
      return;
    }
  }

  $("#login-submit").disabled = true;
  $("#login-error").textContent = "";
  try {
    if (activeLogin?.kind === "directory") {
      const account = await api.directories.login(activeNetwork.id, values);
      $("#login").close();
      await renderDirectories();
      status(`Connected ${account.directory} as ${account.handle}`, "success");
    } else {
      const account = await api.accounts.login(activeNetwork.id, values);
      $("#login").close();
      await renderAccounts();
      status(`Connected ${account.id}`, "success");
    }
  } catch (error) {
    $("#login-error").textContent = error.message;
  } finally {
    $("#login-submit").disabled = false;
  }
});

/**
 * A sign-in that asks something mid-flow: SaaSRow mails a one-time code, a
 * device flow waits for a browser. Until this is answered the sign-in in the
 * main process is still waiting, so closing the box has to cancel it rather
 * than leave it hanging.
 */
let activeAsk = null;

api.onLoginAsk(({ id, prompt }) => {
  activeAsk = id;
  $("#ask-title").textContent = prompt;
  $("#ask-note").textContent = $("#login-progress").textContent.trim().split("\n").slice(-1)[0] ?? "";
  $("#ask-value").value = "";
  $("#askbox").showModal();
  $("#ask-value").focus();
});

function answerAsk(value) {
  if (activeAsk === null) return;
  if (value === null) api.cancelLogin(activeAsk);
  else api.answerLogin(activeAsk, value);
  activeAsk = null;
  $("#askbox").close();
}

$("#ask-submit").addEventListener("click", () => answerAsk($("#ask-value").value.trim()));
$("#ask-cancel").addEventListener("click", () => answerAsk(null));
$("#ask-value").addEventListener("keydown", (event) => {
  if (event.key === "Enter") answerAsk($("#ask-value").value.trim());
});
// Escape closes a <dialog> without a click, and a cancelled question that is
// never answered leaves the sign-in waiting forever.
$("#askbox").addEventListener("close", () => answerAsk(null));

api.onLoginProgress((message) => {
  const box = $("#login-progress");
  box.textContent += `${message}\n`;
  box.scrollTop = box.scrollHeight;
});

api.onSchedulerRan(({ id, summary }) => status(`Scheduler sent ${id}: ${summary}`, "success"));

/* -------------------------------------------------------------------- queue */

$("#btn-schedule").addEventListener("click", () => {
  if (!textarea.value.trim()) return status("Write the post first.", "error");
  const when = new Date(Date.now() + 3600_000);
  // datetime-local wants a local-time string with no zone suffix.
  const local = new Date(when.getTime() - when.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  $("#schedule-at").value = local;
  $("#schedule").showModal();
});

$("#schedule-submit").addEventListener("click", async () => {
  const at = $("#schedule-at").value;
  if (!at) return;
  const targets = [...state.targets].filter((id) => id !== "__none__");
  const entry = await guard(() =>
    api.queue.add({ text: textarea.value.trim(), title: $("#title").value.trim(), targets, at, mediaPaths: state.media }),
  );
  $("#schedule").close();
  if (entry) {
    textarea.value = "";
    state.media = [];
    renderAttachments();
    renderTargets();
    status(`Queued ${entry.id}`, "success");
  }
});

async function renderQueue() {
  const posts = (await guard(() => api.queue.list())) ?? [];
  const list = $("#queue-list");

  if (!posts.length) {
    list.innerHTML = `<div class="note">Nothing scheduled.</div>`;
    return;
  }

  list.innerHTML = "";
  for (const post of posts) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML =
      `<div><div class="title">${escapeHtml(post.text.slice(0, 70))}</div>` +
      `<div class="sub">${new Date(post.scheduledFor).toLocaleString()} · ${post.status} · ${post.targets.length} account(s)</div></div>` +
      `<div class="spacer"></div>`;

    const remove = document.createElement("button");
    remove.className = "ghost";
    remove.textContent = "Cancel";
    remove.addEventListener("click", async () => {
      await guard(() => api.queue.remove(post.id));
      renderQueue();
    });
    card.append(remove);
    list.append(card);
  }
}

/* ------------------------------------------------------------------ upvoter */

/**
 * The upvoter view.
 *
 * Every row is somebody else's post myna found because it is about what this
 * install posts about. Nothing here has happened yet: the buttons are the
 * same scan and run the daemon does, under the same caps.
 */
async function renderUpvote() {
  const data = await guard(() => api.upvote.overview());
  const list = $("#upvote-list");
  if (!data) return;

  const settings = data.settings;
  $("#upvote-note").textContent =
    `${settings.enabled ? "On: searching every 30 minutes." : "Off."} ` +
    `${data.castToday}/${settings.maxPerDay} cast today per account, ${settings.gapMinutes} min apart. ` +
    `${data.linksToday}/${settings.linkPerDay} replies with a link today. ` +
    (data.manualOnly.length ? `Manual only: ${data.manualOnly.join(", ")}. ` : "") +
    (data.topics.length ? `Topics: ${data.topics.join(", ")}.` : "Nothing posted recently, so no topics yet.");

  if (!data.items.length) {
    list.innerHTML = `<div class="note">Nothing queued. Search now looks for posts about what you post about.</div>`;
    return;
  }

  list.innerHTML = "";
  for (const item of data.items) {
    const does = item.action === "reply" ? "reply + vote" : item.action === "repost" ? "share + vote" : "vote";
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML =
      `<div><div class="title">${escapeHtml(item.text.slice(0, 80))}</div>` +
      `<div class="sub">${escapeHtml(item.handle)} · ${escapeHtml(does)} · match ${item.score}` +
      `${item.matched?.length ? ` · ${escapeHtml(item.matched.join(", "))}` : ""}` +
      ` · ${new Date(item.dueAt).toLocaleString()}</div>` +
      (item.reply ? `<div class="sub">${escapeHtml(item.reply)}</div>` : "") +
      `</div><div class="spacer"></div>`;

    const drop = document.createElement("button");
    drop.className = "ghost";
    drop.textContent = "Skip";
    drop.addEventListener("click", async () => {
      await guard(() => api.upvote.skip(item.id));
      renderUpvote();
    });
    card.append(drop);
    list.append(card);
  }
}

$("#btn-up-scan").addEventListener("click", async () => {
  const result = await guard(() => api.upvote.scan());
  if (result) status(`Read ${result.read}, queued ${result.queued}`, "success");
  renderUpvote();
});

$("#btn-up-dry").addEventListener("click", async () => {
  const result = await guard(() => api.upvote.send({ dryRun: true }));
  if (result) status(`${result.cast} would be cast, nothing sent`, "success");
});

$("#btn-up-send").addEventListener("click", async () => {
  const result = await guard(() => api.upvote.send({}));
  if (result) status(`${result.cast} cast`, "success");
  renderUpvote();
});

/* ------------------------------------------------------------------ history */

async function renderHistory() {
  const entries = (await guard(() => api.history())) ?? [];
  const list = $("#history-list");

  if (!entries.length) {
    list.innerHTML = `<div class="note">Nothing posted yet.</div>`;
    return;
  }

  list.innerHTML = entries
    .map(
      (entry) =>
        `<div class="row ${entry.ok ? "ok" : "fail"}">` +
        `<span class="badge">${entry.ok ? "ok" : "fail"}</span>` +
        `<span class="when">${new Date(entry.at).toLocaleString()}</span>` +
        `<span class="who">${escapeHtml(entry.accountId)}</span>` +
        `<span class="what">${escapeHtml(entry.error ?? entry.text)}</span>` +
        `</div>`,
    )
    .join("");
}

/* ----------------------------------------------------------------- settings */

async function renderSettings() {
  const settings = await guard(() => api.settings.get());
  const doctor = await guard(() => api.doctor());
  if (!settings) return;

  const form = $("#settings-form");
  form.innerHTML = "";

  const fields = [
    { key: "ai.provider", label: "Writer provider", options: ["c0mpute", "anthropic", "openai", "ollama"] },
    { key: "ai.model", label: "Model" },
    { key: "ai.voice", label: "Voice" },
    { key: "ai.maxHashtags", label: "Hashtags per post", type: "number" },
    { key: "signature", label: "Signature appended to every post" },
    { key: "infographic.accent", label: "Infographic accent colour" },
  ];

  for (const field of fields) {
    const label = document.createElement("label");
    label.textContent = field.label;

    const value = field.key.split(".").reduce((object, part) => object?.[part], settings);
    const input = field.options
      ? Object.assign(document.createElement("select"), { innerHTML: field.options.map((option) => `<option${option === value ? " selected" : ""}>${option}</option>`).join("") })
      : Object.assign(document.createElement("input"), { type: field.type ?? "text", value: value ?? "" });

    input.addEventListener("change", async () => {
      const path = field.key.split(".");
      let target = settings;
      for (const part of path.slice(0, -1)) target = target[part];
      const leaf = path[path.length - 1];
      target[leaf] = field.type === "number" ? Number(input.value) : input.value;
      await guard(() => api.settings.set(settings));
      status("Saved.", "success");
    });

    label.append(input);
    form.append(label);
  }

  $("#doctor").textContent = doctor
    ? [
        `config       ${doctor.configDir}`,
        `networks     ${doctor.networks}`,
        `rasterizers  ${doctor.rasterizers.join(", ") || "none found"}`,
        `writer       ${doctor.ai.ok ? "ready" : doctor.ai.reason}`,
      ].join("\n")
    : "";
}

/* -------------------------------------------------------------- directories */

/**
 * Directories list the product; the rest of the app posts about it. They are a
 * separate screen for that reason, and submitting is two steps — read the page,
 * then look at what would be sent — because a listing is public and a person
 * reviews it.
 */
async function renderDirectories() {
  state.directories = (await guard(() => api.directories.list())) ?? [];
  const list = $("#directory-list");
  list.innerHTML = "";

  for (const directory of state.directories) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML =
      `<div><div class="title">${escapeHtml(directory.name)}</div>` +
      `<div class="sub">${escapeHtml(directory.connected ? directory.handle : directory.blurb)}</div></div>` +
      `<div class="spacer"></div>`;

    const button = document.createElement("button");
    button.className = directory.connected ? "ghost" : "primary";
    button.textContent = directory.connected ? "Disconnect" : "Connect";
    button.addEventListener("click", async () => {
      if (!directory.connected) {
        openLogin(directory, "directory");
        return;
      }
      await guard(() => api.directories.logout(directory.id));
      await renderDirectories();
      status(`Forgot ${directory.id}`, "success");
    });

    card.append(button);
    list.append(card);
  }

  await renderListings();
}

async function renderListings() {
  const list = $("#listing-list");
  const connected = (state.directories ?? []).some((directory) => directory.connected);
  if (!connected) {
    list.innerHTML = `<div class="note">Connect a directory to submit a product to it.</div>`;
    return;
  }

  const listings = (await guard(() => api.directories.listings())) ?? [];
  if (!listings.length) {
    list.innerHTML = `<div class="note">Nothing listed yet. Paste the product's URL above.</div>`;
    return;
  }

  list.innerHTML = "";
  for (const listing of listings) {
    const row = document.createElement("div");
    row.className = "row";
    row.innerHTML =
      `<div class="title">${escapeHtml(listing.name)}</div>` +
      `<div class="sub">${escapeHtml(listing.directory)} · ${escapeHtml(listing.status ?? "listed")} · ` +
      `${escapeHtml(listing.url ?? listing.website)}</div>`;
    list.append(row);
  }
}

/** The listing fields shown before anything is sent, and edited in place. */
const LISTING_FIELDS = [
  { key: "name", label: "Name" },
  { key: "website", label: "Website" },
  { key: "category", label: "Category" },
  { key: "tags", label: "Tags", list: true },
  { key: "description", label: "Description", area: true },
];

let pendingListing = null;

$("#btn-directory-preview").addEventListener("click", async () => {
  const url = $("#directory-url").value.trim();
  if (!url) return status("Paste the product's URL first.", "error");

  const connected = (state.directories ?? []).filter((directory) => directory.connected);
  if (!connected.length) return status("Connect a directory first.", "error");
  // One connected directory is the common case; more than one is a choice, and
  // the first is a poor guess to make silently.
  const directory = connected[0];

  const built = await guard(() => api.directories.preview(directory.id, url), `Reading ${url}…`);
  if (!built) return;

  pendingListing = { directory: directory.id, listing: built.listing };
  $("#listing-title").textContent = `Submit to ${directory.name}?`;
  $("#listing-note").textContent =
    built.describedBy === "ai"
      ? "Written by myna's writer from the page. Edit anything that is wrong."
      : "Taken from the page's own metadata. Edit anything that is wrong.";
  $("#listing-error").textContent = "";

  const form = $("#listing-form");
  form.innerHTML = "";
  for (const field of LISTING_FIELDS) {
    const label = document.createElement("label");
    label.textContent = field.label;
    const input = document.createElement(field.area ? "textarea" : "input");
    input.name = field.key;
    const value = built.listing[field.key];
    input.value = Array.isArray(value) ? value.join(", ") : (value ?? "");
    label.append(input);
    form.append(label);
  }

  $("#listingbox").showModal();
});

$("#listing-submit").addEventListener("click", async () => {
  if (!pendingListing) return;
  const listing = { ...pendingListing.listing };
  for (const input of $$("#listing-form input, #listing-form textarea")) {
    const field = LISTING_FIELDS.find((entry) => entry.key === input.name);
    const value = input.value.trim();
    if (field?.list) listing[input.name] = value ? value.split(",").map((entry) => entry.trim()).filter(Boolean) : undefined;
    else listing[input.name] = value || undefined;
  }

  $("#listing-submit").disabled = true;
  $("#listing-error").textContent = "";
  try {
    const submitted = await api.directories.submit(pendingListing.directory, listing);
    $("#listingbox").close();
    $("#directory-url").value = "";
    pendingListing = null;
    await renderListings();
    status(`Submitted ${submitted.name}`, "success");
  } catch (error) {
    $("#listing-error").textContent = error.message;
  } finally {
    $("#listing-submit").disabled = false;
  }
});

/* -------------------------------------------------------------------- misc */

for (const button of $$("[data-close]")) {
  button.addEventListener("click", (event) => {
    event.preventDefault();
    button.closest("dialog").close();
  });
}

/* --------------------------------------------------------------- newsletter */

const nl = (id) => $(`#nl-${id}`);

function nlForm() {
  return {
    subject: nl("subject").value.trim(),
    subjectB: nl("subject-b").value.trim(),
    list: nl("list").value.trim(),
    body: nl("body").value,
    at: nl("at").value || null,
  };
}

function nlLoad(issue) {
  nl("id").value = issue?.id ?? "";
  nl("subject").value = issue?.subject ?? "";
  nl("subject-b").value = issue?.subjectB ?? "";
  nl("list").value = issue?.list ?? nl("list").value;
  nl("body").value = issue?.body ?? "";
  nl("at").value = issue?.scheduledFor ? issue.scheduledFor.slice(0, 16) : "";
  nl("report").textContent = issue ? `${issue.id}: ${issue.status}` : "";
}

function nlReport(report) {
  const lines = [
    `${report.id} to ${report.list}: ${report.audience} on the list, ${report.alreadySent} already have it.`,
    report.wouldSend?.length ? `Would go now: ${report.wouldSend.length}` : "",
    report.sent?.length ? `Sent: ${report.sent.length}` : "",
    report.failed?.length ? `Failed: ${report.failed.map((f) => `${f.to} (${f.error})`).join(", ")}` : "",
    report.remaining ? `Left for a later run (daily cap): ${report.remaining}` : "",
    report.status ? `Status: ${report.status}` : "",
  ];
  nl("report").textContent = lines.filter(Boolean).join("\n");
}

/** Save the form first, so what is sent is what is on screen. */
async function nlSaved() {
  const form = nlForm();
  const id = nl("id").value;
  const saved = id ? await api.newsletter.update(id, form) : await api.newsletter.create(form);
  nl("id").value = saved.id;
  return saved;
}

async function renderNewsletter() {
  const view = (await guard(() => api.newsletter.overview())) ?? { issues: [], lists: [] };
  const setup = [];
  if (!view.address) setup.push("No postal address yet: myna config newsletter.address \"…\" (nothing sends without it).");
  if (!view.smtp?.length) setup.push("No SMTP server: myna smtp add <id> --host … --user … --from …");
  setup.push(view.tracking ? `Tracking through crawlproof (${view.tracking}).` : "Tracking off.");
  nl("setup").textContent = setup.join(" ");

  const issues = nl("issues");
  issues.innerHTML = view.issues.length ? "" : `<div class="note">No issues yet.</div>`;
  for (const issue of view.issues) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML =
      `<div><div class="title">${escapeHtml(issue.subject)}</div>` +
      `<div class="sub">${escapeHtml(issue.id)} · ${issue.status} · ${escapeHtml(issue.list)} · ${issue.deliveries.sent} sent${issue.deliveries.failed ? `, ${issue.deliveries.failed} failed` : ""}</div></div>` +
      `<div class="spacer"></div>`;
    const open = document.createElement("button");
    open.className = "ghost";
    open.textContent = "Open";
    open.addEventListener("click", () => nlLoad(issue));
    const stats = document.createElement("button");
    stats.className = "ghost";
    stats.textContent = "Stats";
    stats.disabled = !view.tracking;
    stats.addEventListener("click", async () => {
      const result = await guard(() => api.newsletter.stats(issue.id), "Reading crawlproof…");
      if (!result) return;
      nl("report").textContent = [
        "Variant  Sent  Opens  Clicks  CTR    Unsubs",
        ...result.rows.map((r) => `${r.variant.padEnd(8)} ${String(r.sent).padEnd(5)} ${String(r.opens).padEnd(6)} ${String(r.clicks).padEnd(7)} ${(r.ctr * 100).toFixed(1)}%  ${r.unsubscribes}`),
        result.leader ? `Leader: ${result.leader} (by ${result.basis})` : "No leader yet.",
      ].join("\n");
    });
    const remove = document.createElement("button");
    remove.className = "ghost";
    remove.textContent = "Delete";
    remove.addEventListener("click", async () => {
      if (!confirm(`Delete ${issue.id}? Its delivery ledger goes with it.`)) return;
      await guard(() => api.newsletter.remove(issue.id));
      if (nl("id").value === issue.id) nlLoad(null);
      renderNewsletter();
    });
    card.append(open, stats, remove);
    issues.append(card);
  }

  const lists = nl("lists");
  lists.innerHTML = view.lists.length ? "" : `<div class="note">No lists yet. Put a list name above and subscribe someone.</div>`;
  for (const list of view.lists) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = `<div><div class="title">${escapeHtml(list.name)}</div><div class="sub">${list.active} can be mailed of ${list.total}</div></div>`;
    card.addEventListener("click", () => {
      nl("list").value = list.name;
    });
    lists.append(card);
  }
}

$("#btn-nl-new").addEventListener("click", () => nlLoad(null));

$("#btn-nl-save").addEventListener("click", async () => {
  const saved = await guard(nlSaved, "Saving…");
  if (saved) {
    status(`Saved ${saved.id} (${saved.status})`, "success");
    renderNewsletter();
  }
});

$("#btn-nl-dry").addEventListener("click", async () => {
  const saved = await guard(nlSaved);
  if (!saved) return;
  const report = await guard(() => api.newsletter.dry(saved.id));
  if (report) nlReport(report);
});

$("#btn-nl-test").addEventListener("click", async () => {
  const to = nl("test-to").value.trim();
  if (!to) return status("Put your address in first.", "error");
  const saved = await guard(nlSaved);
  if (!saved) return;
  const report = await guard(() => api.newsletter.test(saved.id, to), `Sending a test to ${to}…`);
  if (report) status(report.failed.length ? `Test failed: ${report.failed[0].error}` : `Test copy sent to ${to}`, report.failed.length ? "error" : "success");
});

$("#btn-nl-send").addEventListener("click", async () => {
  const saved = await guard(nlSaved);
  if (!saved) return;
  const dry = await guard(() => api.newsletter.dry(saved.id));
  if (!dry) return;
  if (!confirm(`Send "${saved.subject}" to ${dry.wouldSend.length} on ${saved.list} now?${dry.remaining ? ` ${dry.remaining} more go on later runs (daily cap).` : ""}`)) return;
  const report = await guard(() => api.newsletter.send(saved.id), `Sending ${saved.id}…`);
  if (report) {
    nlReport(report);
    status(`${report.sent.length} sent`, report.failed.length ? "error" : "success");
  }
  renderNewsletter();
});

$("#btn-nl-sub").addEventListener("click", async () => {
  const list = nl("list").value.trim();
  const emails = nl("sub-emails").value.split(/[\s,;]+/).filter(Boolean);
  if (!list || !emails.length) return status("A list name and at least one email.", "error");
  const result = await guard(() => api.newsletter.subscribe(list, emails));
  if (result) {
    status(`${result.added.length} added to ${list}${result.optedOut.length ? `, ${result.optedOut.length} opted out before and stay out` : ""}${result.invalid.length ? `, ${result.invalid.length} not an address` : ""}.`, "success");
    nl("sub-emails").value = "";
  }
  renderNewsletter();
});

$("#btn-nl-import").addEventListener("click", async () => {
  const list = nl("list").value.trim();
  if (!list) return status("Put the list name in first.", "error");
  const result = await guard(() => api.newsletter.import(list));
  if (result) status(`${result.added.length} added to ${list}, ${result.already.length} already on it, ${result.optedOut.length} opted out, ${result.invalid.length} invalid.`, "success");
  renderNewsletter();
});

$("#btn-nl-track").addEventListener("click", async () => {
  const site = nl("track-site").value.trim();
  if (!site) return status("Name the CrawlProof project, e.g. moshcode.sh.", "error");
  const connected = await guard(() => api.newsletter.track(site), `Connecting ${site}…`);
  if (connected) status(`Tracking on for ${connected.site} (${connected.trackingId}).`, "success");
  renderNewsletter();
});

$("#btn-nl-unsub").addEventListener("click", async () => {
  const who = nl("unsub").value.trim();
  if (!who) return;
  const result = await guard(() => api.newsletter.unsubscribe(who));
  status(result ? `${result.id} is opted out for good.` : `No subscriber ${who}.`, result ? "success" : "error");
  nl("unsub").value = "";
  renderNewsletter();
});

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );
}

(async function init() {
  state.networks = (await guard(() => api.networks())) ?? [];
  await renderAccounts();
})();
