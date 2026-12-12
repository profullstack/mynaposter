/**
 * `myna outbox`: posts connected apps queued for you on myna cloud
 * (OpenConnection scope post:queue), posted from this machine with your own
 * accounts.
 *
 *   myna outbox [list] [--json]   What this machine has handed to the pacer, and what came of it
 *   myna outbox pull [--json]     Pull what is ready now and hand it to the pacer (the daemon does this every 5 minutes)
 *   myna outbox on | off          The daemon's switch (on by default once signed in to myna cloud)
 *
 * Needs a cloud session (`myna cloud login`); the daemon (`myna run`) does
 * the pulling on its own.
 */
import { loadSettings, runOutbox, describeOutboxTurn, setOutboxEnabled, readOutboxLedger, settleOutbox, listQueue, cloud } from "@profullstack/myna-core";
import { out } from "./io.ts";

type Flags = Record<string, unknown>;

export async function runOutboxCommand(positional: string[], flags: Flags, unlock: () => Promise<void>): Promise<number> {
  const [sub = "list"] = positional;
  const json = flags.json === true;

  switch (sub) {
    case "on":
    case "off": {
      setOutboxEnabled(sub === "on");
      out(sub === "on" ? "The daemon pulls queued app posts every few minutes while signed in to myna cloud." : "Off. Apps can still queue posts on myna cloud; nothing is pulled until myna outbox on.");
      return 0;
    }

    case "pull":
    case "now":
    case "sync": {
      cloud.requireSession();
      await unlock();
      const turn = await runOutbox({ log: json ? undefined : (line) => out(line) });
      if (json) {
        out(JSON.stringify(turn, null, 2));
        return 0;
      }
      out(describeOutboxTurn(turn) ?? "Nothing waiting in the outbox.");
      return 0;
    }

    case "list":
    case "ls":
    case "status": {
      const settings = loadSettings();
      const ledger = readOutboxLedger();
      const queue = listQueue();
      const rows = Object.entries(ledger.items)
        .map(([id, entry]) => ({ id, ...entry, now: settleOutbox(entry, queue) }))
        .sort((a, b) => b.at.localeCompare(a.at));
      if (json) {
        out(JSON.stringify({ enabled: settings.outbox.enabled, signedIn: Boolean(cloud.session()?.token), items: rows }, null, 2));
        return 0;
      }
      out(`outbox ${settings.outbox.enabled ? "on" : "off"}; ${cloud.session()?.token ? `signed in as ${cloud.session()?.email}` : "not signed in to myna cloud (myna cloud login)"}`);
      if (!rows.length) {
        out("Nothing pulled yet. An app with post:queue (mynaposter.com/connect) queues posts; the daemon pulls them every few minutes.");
        return 0;
      }
      for (const row of rows) {
        const state = row.acked ?? "handed over";
        const where = row.queueIds.length ? `queue ${row.queueIds.join(",")}` : row.sentNow ? `${row.sentNow} sent at once` : "nothing queued";
        out(`${row.id}  ${state.padEnd(8)}  ${row.at.slice(0, 16).replace("T", " ")}  ${row.app ?? "(app)"}  ${where}${row.error ? `  ${row.error}` : ""}`);
      }
      return 0;
    }

    default:
      throw new Error(`Unknown outbox command: ${sub}. Try: list, pull, on, off.`);
  }
}
