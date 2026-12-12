/**
 * The daemon behind `myna run`.
 *
 * One loop, many jobs: the post scheduler, the follow graph, every plugin's
 * tasks and every seed provider. Jobs run one at a time — the vault and the
 * JSON stores are read-modify-write files, and two jobs saving at once would
 * lose one of them — and a job that throws is logged and retried on its next
 * turn rather than taking the loop down.
 */
import { spawn } from "node:child_process";
import { runDuePosts } from "./scheduler.ts";
import { needsPassphrase } from "../store/accounts.ts";
import { summarize } from "./poster.ts";
import { addSeeds, expandSeeds, followNext } from "./graph.ts";
import { effectiveLinks, effectiveRecap, loadSettings } from "../store/settings.ts";
import { pluginTasks, seedProviders } from "../plugins/loader.ts";
import { pluginContext } from "../plugins/context.ts";
import { runEvergreen } from "./evergreen.ts";
import { describeMirrorTurn, runMirrors } from "./mirror.ts";
import { runAutopilot } from "./autopilot.ts";
import { runRecap } from "./recap.ts";
import { runLinks } from "./links.ts";
import { canSync, syncConfigOnce } from "../store/synconfig.ts";
import { brainDaemonTurn } from "./brain.ts";
import { runDueNewsletters, syncAllUnsubscribes, unsubscribePullError } from "./newsletter.ts";
import { readNewsletters } from "../store/newsletters.ts";
import { emailQueueStartupProblems } from "./mail/index.ts";
import { publishDueNewsletters } from "./newsletter-publish.ts";
import { describeOutboxTurn, outboxActive, runOutbox } from "./outbox.ts";
import { markSessionAlerted, refreshSession, session as cloudSession, sessionHealth } from "../store/cloud.ts";

export interface DaemonJob {
  id: string;
  everyMs: number;
  /** Return a line to log, or nothing to stay quiet. */
  run(): Promise<string | void>;
}

export interface DaemonOptions {
  /** How often the loop wakes to see what is due. */
  tickMs?: number;
  log?: (line: string) => void;
  /** Extra jobs beyond the built-in ones. */
  jobs?: DaemonJob[];
  /** Leave out the built-in jobs, for a host that only wants its own. */
  builtins?: boolean;
  /**
   * The ids of every job that registered, once they are known.
   *
   * The CLI used to print its own guess at this list, and the guess went
   * stale every time a job was added: evergreen and the recap both ran
   * without ever being named, which makes a daemon look like it is not
   * doing the thing you just switched on.
   */
  onReady?: (jobIds: string[]) => void;
}

const stamp = (): string => new Date().toISOString();

/**
 * The vault gate. A passphrase-mode vault with no unlock session (and no
 * MYNA_PASSPHRASE) is LOCKED: every job pauses, due posts stay pending (never
 * marked failed), and one alert goes out per lock: an `[alert]` log line, and
 * MYNA_ALERT_CMD (e.g. `alert`) run with the message when it is set.
 */
export function createVaultGate(
  log: (line: string) => void,
  options: { locked?: () => boolean; alertCmd?: string | undefined } = {},
) {
  const locked = options.locked ?? needsPassphrase;
  const alertCmd = options.alertCmd ?? process.env.MYNA_ALERT_CMD;
  let alerted = false;
  return {
    /** True when jobs may run. */
    open(): boolean {
      if (!locked()) {
        if (alerted) log("vault unlocked, resuming");
        alerted = false;
        return true;
      }
      if (!alerted) {
        alerted = true;
        const message = "myna: operator keys locked, unlock to resume (myna unlock)";
        log(`[alert] ${message}`);
        if (alertCmd) {
          try {
            spawn(alertCmd, [message], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
          } catch {
            // the log line is the fallback
          }
        }
      }
      return false;
    },
  };
}

/** Keep cloud sign-in fresh and make a revoked account visible to the operator. */
async function monitorCloudSession(log: (line: string) => void): Promise<void> {
  const before = sessionHealth();
  if (before.state === "signed-out") return;
  let health = before;
  try {
    health = await refreshSession();
  } catch (error) {
    // A temporary network failure is not a revoked session; jobs that need
    // cloud data report their own failure and the next monitor turn retries.
    log(`cloud session check failed: ${(error as Error).message}`);
    return;
  }
  if (health.state !== "expired") return;
  const current = cloudSession();
  if (current?.sessionAlertedAt) return;
  markSessionAlerted();
  const message = `myna cloud sign-in${health.email ? ` for ${health.email}` : ""} expired; run myna cloud login`;
  log(`[alert] ${message}`);
  const alertCmd = process.env.MYNA_ALERT_CMD;
  if (alertCmd) {
    try {
      spawn(alertCmd, [message], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
    } catch {
      // The daemon log is the fallback when no alert command is configured.
    }
  }
}

/** The jobs myna itself runs, given the current settings. */
export function builtinJobs(log: (line: string) => void, tickMs: number): DaemonJob[] {
  const settings = loadSettings();
  const jobs: DaemonJob[] = [
    {
      id: "posts",
      everyMs: tickMs,
      async run() {
        const runs = await runDuePosts();
        for (const run of runs) log(`${run.post.id}  ${summarize(run.results)}`);
      },
    },
  ];

  // Mirror accounts (`myna account mirror`): always registered, and a no-op
  // with none set up, so turning one on needs no daemon restart. The source
  // is read every five minutes (runMirrors owns that); each turn sends at
  // most one repost/like per mirror account.
  jobs.push({
    id: "mirror",
    everyMs: Math.max(tickMs, 60_000),
    async run() {
      return describeMirrorTurn(await runMirrors({ log }));
    },
  });

  jobs.push({
    id: "newsletter",
    // Scheduled issues go out when due, and one the daily cap cut short
    // carries on the next day. Unsubscribes are pulled on the same turn so
    // a scheduled send never reaches someone who left since.
    everyMs: 600_000,
    async run() {
      await monitorCloudSession(log);
      if (!readNewsletters().newsletters.some((entry) => entry.scheduledFor && entry.status !== "sent")) {
        const synced = await syncAllUnsubscribes();
        if (synced.errors.length) throw unsubscribePullError(synced.errors);
        const out = synced.cloud.optedOut.length + (synced.tracking?.optedOut.length ?? 0);
        if (out || synced.cloud.resubscribed.length) return `${out} unsubscribed, ${synced.cloud.resubscribed.length} re-subscribed`;
        return;
      }
      const reports = await runDueNewsletters(new Date(), { log, paceMs: loadSettings().newsletter.paceMs });
      const lines = reports
        .filter((report) => report.sent.length || report.failed.length)
        .map((report) => `${report.id}: ${report.sent.length} sent, ${report.failed.length} failed, ${report.remaining} left (${report.status})`);
      if (lines.length) return lines.join("; ");
    },
  });

  jobs.push({
    id: "newsletter-publish",
    // An issue that has gone out also goes up on the web (settings
    // newsletter.publishTo), once per account; a failed post is retried here.
    everyMs: 600_000,
    async run() {
      if (!Object.keys(loadSettings().newsletter.publishTo).length) return;
      const lines = await publishDueNewsletters(new Date());
      if (lines.length) return lines.join("; ");
    },
  });

  if (settings.evergreen.enabled) {
    jobs.push({
      id: "evergreen",
      // Look every hour; runEvergreen itself waits out `every`.
      everyMs: 3_600_000,
      async run() {
        const turn = await runEvergreen({ log });
        if (turn.page) return `evergreen: ${turn.page.url}`;
      },
    });
  }
  if (settings.synconfig.auto && canSync()) {
    jobs.push({
      id: "synconfig",
      // Pull what another machine saved, then push what changed here. Never
      // forced: a crossing edit is logged, and the person decides.
      everyMs: Math.max(30_000, settings.synconfig.everyMinutes * 60_000),
      run: () => syncConfigOnce(),
    });
  }
  // The outbox: posts connected apps queued on myna cloud (OpenConnection
  // post:queue), pulled and handed to the pacer so they go out from here with
  // this person's own accounts. Always registered, the switch read every turn
  // (`myna outbox off` needs no restart); idle until signed in to myna cloud.
  jobs.push({
    id: "outbox",
    everyMs: Math.max(60_000, settings.outbox.everyMinutes * 60_000),
    async run() {
      if (!outboxActive().ok) return;
      return describeOutboxTurn(await runOutbox({ log }));
    },
  });

  // The linked brain repo: pulled at most hourly (brainDaemonTurn reads
  // settings.brain.lastPull, so a restart does not pull again). A failed pull
  // is a log line, never a crash; no brain linked is a no-op.
  jobs.push({
    id: "brain",
    everyMs: 600_000,
    async run() {
      return brainDaemonTurn();
    },
  });

  // Always registered, and the switch is read on every tick: the nightly
  // summary is on by default, and `myna recap off` (or on) has to take effect
  // without anybody restarting the daemon.
  jobs.push({
    id: "recap",
    // Look every ten minutes. `runRecap` owns the "is it due" question, so
    // the tick rate only decides how close to `at` the mail lands.
    everyMs: 600_000,
    async run() {
      const recap = effectiveRecap();
      if (!recap.enabled) return;
      const turn = await runRecap(recap);
      if (turn.idle || !turn.result) return;
      return turn.result.sent ? `sent to ${recap.to}` : `not sent: ${turn.result.error}`;
    },
  });

  // The live-links report, read the same way: off by default, and `myna links
  // on` takes effect on the next tick without a restart.
  jobs.push({
    id: "links",
    everyMs: 600_000,
    async run() {
      const links = effectiveLinks();
      if (!links.enabled) return;
      const turn = await runLinks(links);
      if (turn.idle || !turn.result) return;
      return turn.result.sent ? `sent ${turn.result.count} link(s) to ${links.to}` : `not sent: ${turn.result.error}`;
    },
  });

  // Always registered, and the switch is read on every tick, for the same
  // reason the recap is: `myna autopilot on` has to take effect without
  // anybody restarting the daemon. It books at most one post an hour, and
  // does nothing at all while you are meeting your own cadence.
  jobs.push({
    id: "autopilot",
    everyMs: 3_600_000,
    async run() {
      const turn = await runAutopilot({ log });
      if (turn.idle) return;
      return turn.reason;
    },
  });

  if (settings.graph.enabled) {
    jobs.push(
      {
        id: "graph.expand",
        // Look for stale seeds every hour; the staleness rule is what decides.
        everyMs: 3_600_000,
        async run() {
          const result = await expandSeeds({ maxSeeds: 5, log });
          if (result.expanded || result.failed.length) {
            return `expanded ${result.expanded} seed${result.expanded === 1 ? "" : "s"}, ${result.discovered} new candidate${result.discovered === 1 ? "" : "s"}` +
              (result.failed.length ? `, ${result.failed.length} failed` : "");
          }
        },
      },
      {
        id: "graph.follow",
        // Spread the hourly budget over the hour rather than sending it all at
        // once: a burst of follows is what gets an account flagged.
        everyMs: Math.max(tickMs, Math.floor(3_600_000 / Math.max(1, settings.graph.followsPerHour))),
        async run() {
          const sent = await followNext({ limit: 1, log });
          if (!sent.length) return;
        },
      },
    );
  }

  for (const { plugin, task } of pluginTasks()) {
    jobs.push({
      id: `${plugin.id}.${task.id}`,
      everyMs: task.everyMs,
      run: () => task.run(pluginContext(plugin, { log: (line) => log(`${plugin.id}  ${line}`) })),
    });
  }

  for (const { plugin, provider } of seedProviders()) {
    jobs.push({
      id: `${plugin.id}.seeds.${provider.id}`,
      everyMs: provider.everyMs ?? 6 * 3_600_000,
      async run() {
        const seeds = await provider.fetch(pluginContext(plugin, { log: (line) => log(`${plugin.id}  ${line}`) }));
        const result = addSeeds(seeds);
        if (seeds.length) return `${seeds.length} seeds from ${plugin.id}: ${result.added} new, ${result.updated} refreshed`;
      },
    });
  }

  return jobs;
}

/** Start the loop. Returns a function that stops it. */
export function startDaemon(options: DaemonOptions = {}): () => void {
  const tickMs = options.tickMs ?? 30_000;
  const log = options.log ?? ((line: string) => process.stdout.write(`${stamp()}  ${line}\n`));
  const jobs = [...(options.builtins === false ? [] : builtinJobs(log, tickMs)), ...(options.jobs ?? [])];
  options.onReady?.(jobs.map((job) => job.id));
  // Say so at startup, not on the first recipient of the next newsletter.
  for (const problem of emailQueueStartupProblems()) log(`email-queue  ${problem}`);
  const lastRun = new Map<string, number>();
  let running = false;
  let stopped = false;
  const gate = createVaultGate(log);

  const tick = async () => {
    if (running || stopped) return;
    if (!gate.open()) return;
    running = true;
    try {
      for (const job of jobs) {
        if (stopped) break;
        const last = lastRun.get(job.id) ?? 0;
        if (Date.now() - last < job.everyMs) continue;
        lastRun.set(job.id, Date.now());
        try {
          const line = await job.run();
          if (line) log(`${job.id}  ${line}`);
        } catch (error) {
          log(`${job.id}  failed: ${(error as Error).message}`);
        }
      }
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), tickMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** One pass over every job, for `myna run --once=true` and for tests. */
export async function runDaemonOnce(options: Omit<DaemonOptions, "tickMs"> = {}): Promise<string[]> {
  const lines: string[] = [];
  const log = (line: string) => {
    lines.push(line);
    options.log?.(line);
  };
  if (!createVaultGate(log).open()) return lines;
  const jobs = [...(options.builtins === false ? [] : builtinJobs(log, 0)), ...(options.jobs ?? [])];
  for (const job of jobs) {
    try {
      const line = await job.run();
      if (line) log(`${job.id}  ${line}`);
    } catch (error) {
      log(`${job.id}  failed: ${(error as Error).message}`);
    }
  }
  return lines;
}
