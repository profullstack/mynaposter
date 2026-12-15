// mynaposter.com/dashboard, "Connected accounts": the social accounts the hosted
// myna (ChatGPT, Claude, any MCP client) posts with.
//
// Credentials are sealed under a key vault only the person can open (their
// passphrase or the recovery key shown once). The server keeps the vault's key
// in memory while it is unlocked; locking, the timer running out or a server
// restart closes it. dashboard.js owns sign-in and tells this script with the
// myna:signed-in / myna:signed-out events. Nothing is kept in web storage.
(() => {
  const section = document.getElementById("connections");
  if (!section) return;
  const main = document.querySelector("main.dash");
  const api = (main && main.dataset.api) || "/api";
  const byId = (name) => document.getElementById(name);

  const note = byId("conn-note");
  const vaultCreate = byId("vault-create-form");
  const vaultUnlock = byId("vault-unlock-form");
  const vaultOpen = byId("vault-open");
  const vaultUntil = byId("vault-until");
  const recoveryBox = byId("vault-recovery");
  const list = byId("conn-list");
  const empty = byId("conn-empty");
  const addForm = byId("conn-form");
  const networkSelect = byId("conn-network");
  const fieldsBox = byId("conn-fields");
  const howLine = byId("conn-how");
  const formNote = byId("conn-form-note");

  const params = new URLSearchParams(location.search);
  const wanted = (params.get("connect") || "").toLowerCase();

  let networks = [];
  let loaded = false;

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const call = async (path, options = {}) => {
    const headers = { accept: "application/json" };
    if (options.body) headers["content-type"] = "application/json";
    const reply = await fetch(api + path, {
      method: options.method || (options.body ? "POST" : "GET"),
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      credentials: "same-origin",
      cache: "no-store",
    });
    const data = await reply.json().catch(() => ({}));
    if (!reply.ok || data.ok === false) {
      const error = new Error(data.error || "HTTP " + reply.status);
      error.status = reply.status;
      throw error;
    }
    return data;
  };

  const until = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  };

  function paintVault(vault) {
    vaultCreate.hidden = vault.exists;
    vaultUnlock.hidden = !vault.exists || vault.unlocked;
    vaultOpen.hidden = !vault.unlocked;
    addForm.hidden = !vault.unlocked;
    if (vault.unlocked) vaultUntil.textContent = "Unlocked until " + until(vault.expiresAt) + ". ChatGPT and Claude can post with your accounts until then.";
  }

  function paintList(connections) {
    list.textContent = "";
    empty.hidden = connections.length > 0;
    for (const c of connections) {
      const item = el("li", "hcard conn");
      const line = el("div", "line");
      line.appendChild(el("span", "place", c.network));
      line.appendChild(el("span", "title", c.display_name ? c.display_name + " (" + c.handle + ")" : c.handle));
      item.appendChild(line);
      item.appendChild(el("p", "fineprint", (c.last_used_at ? "Last posted " + until(c.last_used_at) : "Not used yet") + ". Id " + c.id));
      const actions = el("div", "actions");
      const remove = el("button", "quiet", "Disconnect");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        if (!confirm("Disconnect " + c.network + ":" + c.handle + "? Its sealed credentials are deleted.")) return;
        remove.disabled = true;
        try {
          await call("/v1/cloud/connections/" + encodeURIComponent(c.id), { method: "DELETE" });
          note.textContent = "Disconnected " + c.network + ":" + c.handle + ".";
          await load();
        } catch (error) {
          note.textContent = error.message;
          remove.disabled = false;
        }
      });
      actions.appendChild(remove);
      item.appendChild(actions);
      list.appendChild(item);
    }
  }

  function paintFields() {
    const net = networks.find((n) => n.id === networkSelect.value);
    fieldsBox.textContent = "";
    howLine.textContent = net ? net.how : "";
    if (!net) return;
    for (const f of net.fields) {
      const id = "conn-field-" + f.key;
      const label = el("label", null, f.label + (f.optional ? " (optional)" : ""));
      label.htmlFor = id;
      const input = el("input");
      input.id = id;
      input.name = f.key;
      input.type = f.secret ? "password" : "text";
      input.autocomplete = f.secret ? "new-password" : "off";
      input.spellcheck = false;
      if (f.placeholder) input.placeholder = f.placeholder;
      if (!f.optional) input.required = true;
      fieldsBox.appendChild(label);
      fieldsBox.appendChild(input);
      if (f.help) fieldsBox.appendChild(el("p", "fineprint", f.help));
    }
  }

  async function load() {
    const data = await call("/v1/cloud/connections");
    if (!loaded) {
      networks = data.networks || [];
      networkSelect.textContent = "";
      for (const n of networks) {
        const option = el("option", null, n.name);
        option.value = n.id;
        networkSelect.appendChild(option);
      }
      if (wanted && networks.some((n) => n.id === wanted)) networkSelect.value = wanted;
      paintFields();
      loaded = true;
    }
    paintVault(data.vault);
    paintList(data.connections || []);
    return data;
  }

  document.addEventListener("myna:signed-in", async () => {
    section.hidden = false;
    try {
      await load();
      if (params.has("connect")) section.scrollIntoView({ block: "start" });
    } catch (error) {
      note.textContent = "Connections are unavailable: " + error.message;
    }
  });
  document.addEventListener("myna:signed-out", () => {
    section.hidden = true;
    list.textContent = "";
    recoveryBox.hidden = true;
  });

  networkSelect.addEventListener("change", paintFields);

  byId("vault-create-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const pass = byId("vault-pass").value;
    if (pass !== byId("vault-pass-again").value) {
      note.textContent = "The two passphrases differ.";
      return;
    }
    try {
      const data = await call("/v1/cloud/vault", { body: { passphrase: pass, ttl: byId("vault-ttl").value } });
      byId("vault-pass").value = "";
      byId("vault-pass-again").value = "";
      byId("vault-recovery-key").textContent = data.recoveryKey;
      recoveryBox.hidden = false;
      note.textContent = "Vault created and unlocked.";
      await load();
    } catch (error) {
      note.textContent = error.message;
    }
  });

  byId("vault-recovery-hide").addEventListener("click", () => {
    byId("vault-recovery-key").textContent = "";
    recoveryBox.hidden = true;
  });

  byId("vault-unlock-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const recovery = byId("vault-recovery-input").value.trim();
    const body = recovery
      ? { recoveryKey: recovery, newPassphrase: byId("vault-unlock-pass").value, ttl: byId("vault-unlock-ttl").value }
      : { passphrase: byId("vault-unlock-pass").value, ttl: byId("vault-unlock-ttl").value };
    try {
      await call("/v1/cloud/vault/unlock", { body });
      byId("vault-unlock-pass").value = "";
      byId("vault-recovery-input").value = "";
      note.textContent = recovery ? "Unlocked with the recovery key; the new passphrase is set." : "Unlocked.";
      await load();
    } catch (error) {
      note.textContent = error.message;
    }
  });

  byId("vault-lock").addEventListener("click", async () => {
    try {
      await call("/v1/cloud/vault/lock", { body: {} });
      note.textContent = "Locked. myna cannot post with your accounts until you unlock again.";
      await load();
    } catch (error) {
      note.textContent = error.message;
    }
  });

  addForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const fields = {};
    for (const input of fieldsBox.querySelectorAll("input")) fields[input.name] = input.value;
    const button = byId("conn-add");
    button.disabled = true;
    formNote.textContent = "Checking with the network...";
    try {
      const data = await call("/v1/cloud/connections", { body: { network: networkSelect.value, fields } });
      for (const input of fieldsBox.querySelectorAll("input")) input.value = "";
      formNote.textContent = "Connected " + data.connection.network + ":" + data.connection.handle + ".";
      await load();
    } catch (error) {
      formNote.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
})();
