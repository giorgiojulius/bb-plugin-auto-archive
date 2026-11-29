// bb-plugin-auto-archive — backend entry.
//
// Sweeps inactive root threads and checks every thread in their archive group.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  DAY_MS,
  DEFAULT_INACTIVITY_DAYS,
  canArchive,
  collectArchiveGroup,
  indexArchiveDependents,
  msUntilNextHour,
  parseInactivityDays,
  selectThreadsToArchive,
  sleep,
  type SweepConfig,
  type SweepStats,
} from "./sweep.js";

export interface ResolvedSweepConfig extends SweepConfig {
  /** Log candidates without archiving anything. */
  dryRun: boolean;
}

export interface RunSweepOptions {
  /** Injectable clock for tests. */
  now?: number;
  /** Override the config's dry-run for this sweep (CLI `--dry-run`). */
  dryRun?: boolean;
  /** Abort the sweep between pages/archives when the caller disconnects. */
  signal?: AbortSignal;
}

const PAGE_SIZE = 100;

/** Scan before archiving so writes cannot shift the offset-paginated list. */
export async function runSweep(
  bb: BbPluginApi,
  config: ResolvedSweepConfig,
  options: RunSweepOptions = {},
): Promise<SweepStats> {
  const now = options.now ?? Date.now();
  const dryRun = options.dryRun ?? config.dryRun;
  const stats: SweepStats = {
    scanned: 0,
    candidates: 0,
    archived: 0,
    errors: 0,
    dryRun,
  };

  const live = await listThreads(bb, false, options.signal);
  stats.scanned = live.length;
  const roots = selectThreadsToArchive(live, config, now);
  if (roots.length && !options.signal?.aborted) {
    const archived = await listThreads(bb, true, options.signal);
    const dependents = indexArchiveDependents([...live, ...archived]);
    const cutoff = now - config.inactivityDays * DAY_MS;
    for (const root of roots) {
      if (options.signal?.aborted) break;
      try {
        const group = collectArchiveGroup(root, dependents);
        if (!group.every((thread) => canArchive(thread, config, now))) continue;

        // Inspect history only after cheap eligibility checks. Re-read the
        // group before archiving because a thread can be pinned or receive
        // work while its history is being inspected.
        let eligible = true;
        for (const thread of group) {
          if (await hasRecentActivityOrUnansweredRequest(bb, thread.id, cutoff, options.signal)) {
            eligible = false;
            break;
          }
        }
        if (!eligible || options.signal?.aborted) continue;

        const cascade = await bb.sdk.threads.experimental_listCascade({
          threadIds: [root.id],
          action: "archive",
          signal: options.signal,
        });
        const expected = cascade.threads[0];
        const ids = new Set(group.map((thread) => thread.id));
        if (!expected || expected.cascadeThreadIds.some((id) => !ids.has(id))) continue;

        for (let offset = 0; offset < group.length; offset += PAGE_SIZE) {
          const threadIds = group.slice(offset, offset + PAGE_SIZE).map((thread) => thread.id);
          const current = await bb.sdk.threads.list({
            threadIds,
            includeHidden: true,
            archived: false,
            limit: PAGE_SIZE,
            signal: options.signal,
          });
          if (
            current.length !== threadIds.length ||
            !current.every((thread) =>
              canArchive(thread, config, now) &&
              (thread.id !== root.id || thread.parentThreadId === null)
            )
          ) {
            eligible = false;
            break;
          }
        }
        if (!eligible || options.signal?.aborted) continue;

        stats.candidates += 1;
        if (dryRun) {
          bb.log.info(`[dry-run] would archive ${root.id} — ${threadTitle(root)}`);
          continue;
        }
        const result = await bb.sdk.threads.archive({ threadId: root.id, signal: options.signal });
        if (result.archivedThreadIds.includes(root.id)) {
          stats.archived += 1;
          bb.log.info(`archived ${root.id} — ${threadTitle(root)}`);
        }
      } catch (error) {
        if (options.signal?.aborted) break;
        stats.errors += 1;
        bb.log.error(`failed to evaluate or archive ${root.id} — ${errorMessage(error)}`);
      }
    }
  }

  await bb.storage.kv.set("last-sweep", { at: now, ...stats });
  return stats;
}

async function listThreads(bb: BbPluginApi, archived: boolean, signal?: AbortSignal) {
  const threads = [];
  while (!signal?.aborted) {
    const page = await bb.sdk.threads.list({
      archived,
      includeHidden: true,
      limit: PAGE_SIZE,
      offset: threads.length,
      signal,
    });
    threads.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return threads;
}

async function hasRecentActivityOrUnansweredRequest(
  bb: BbPluginApi,
  threadId: string,
  cutoff: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const pending = new Set<string>();
  const retries = new Map<string, string>();
  const acceptedByTurn = new Map<string, string[]>();
  let afterSeq: string | undefined;
  while (!signal?.aborted) {
    const page = await bb.sdk.threads.events.list({
      threadId,
      afterSeq,
      order: "asc",
      limit: String(PAGE_SIZE),
      types: ["client/turn/requested", "turn/input/accepted", "turn/completed"],
      signal,
    });
    for (const event of page) {
      // Completion and incoming messages can be newer than the stored
      // attention timestamp, especially on child threads.
      if (event.createdAt > cutoff) return true;
      if (event.type === "client/turn/requested") {
        const { requestId, retryOfRequestId, senderThreadId, initiator } = event.data;
        if (retryOfRequestId) {
          retries.set(requestId, retries.get(retryOfRequestId) ?? retryOfRequestId);
        }
        if (initiator === "agent" && senderThreadId && senderThreadId !== threadId) {
          pending.add(retries.get(requestId) ?? requestId);
        }
      } else if (event.type === "turn/input/accepted" && event.scope.kind === "turn") {
        const { clientRequestId } = event.data;
        if (clientRequestId) {
          const { turnId } = event.scope;
          const accepted = acceptedByTurn.get(turnId) ?? [];
          accepted.push(retries.get(clientRequestId) ?? clientRequestId);
          acceptedByTurn.set(turnId, accepted);
        }
      } else if (event.type === "turn/completed" && event.scope.kind === "turn") {
        const { turnId } = event.scope;
        if (event.data.status === "completed") {
          for (const id of acceptedByTurn.get(turnId) ?? []) pending.delete(id);
        }
        acceptedByTurn.delete(turnId);
      }
    }
    if (page.length < PAGE_SIZE) return pending.size > 0;
    afterSeq = String(page[page.length - 1].seq);
  }
  return true;
}

export function threadTitle(thread: {
  title: string | null;
  titleFallback: string | null;
}): string {
  return thread.title ?? thread.titleFallback ?? "untitled";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  const settings = bb.settings.define({
    inactivityDays: {
      type: "string",
      label: "Inactivity threshold (days)",
      description: "Archive eligible threads after this many full days without activity.",
      default: String(DEFAULT_INACTIVITY_DAYS),
    },
    archivePreexisting: {
      type: "boolean",
      label: "Archive threads inactive before install",
      description:
        "Apply the inactivity threshold to threads that were already idle when the plugin was installed.",
      default: false,
    },
    archivePinned: {
      type: "boolean",
      label: "Archive pinned threads",
      description:
        "Also archive pinned threads that meet the inactivity threshold.",
      default: false,
    },
    archiveHidden: {
      type: "boolean",
      label: "Archive hidden threads",
      description:
        "Also archive hidden background-worker threads. Off by default — " +
        "their owners manage their lifecycle.",
      default: false,
    },
    archiveRunning: {
      type: "boolean",
      label: "Archive threads with work in flight",
      description:
        "Also archive threads that are starting, active, or stopping. " +
        "Archiving stops running work, so this is off by default.",
      default: false,
    },
    dryRun: {
      type: "boolean",
      label: "Dry run",
      description:
        "Report what would be archived without archiving anything.",
      default: false,
    },
  });

  async function resolveConfig(): Promise<ResolvedSweepConfig> {
    const values = await settings.get();
    const installedAt = await ensureInstalledAt(bb);
    return {
      inactivityDays: parseInactivityDays(values.inactivityDays),
      archivePinned: values.archivePinned,
      archiveHidden: values.archiveHidden,
      archiveRunning: values.archiveRunning,
      dryRun: values.dryRun,
      sinceInstallAt: values.archivePreexisting ? 0 : installedAt,
    };
  }

  // Sweep once on load, then at the top of every hour. Settings are re-read
  // per sweep so a `bb plugin config` change applies on the next run.
  bb.background.service("sweeper", {
    async start(signal) {
      while (!signal.aborted) {
        const config = await resolveConfig();
        try {
          const stats = await runSweep(bb, config, { signal });
          bb.log.info(
            `sweep complete — scanned ${stats.scanned}, archived ${stats.archived}, ` +
              `errors ${stats.errors}${stats.dryRun ? " (dry run)" : ""}`,
          );
        } catch (error) {
          bb.log.error(`sweep failed: ${errorMessage(error)}`);
        }
        await sleep(msUntilNextHour(), signal);
      }
    },
  });

  bb.cli.register({
    name: "auto-archive",
    summary: "Auto-archive threads with no recent activity",
    commands: [
      {
        name: "run",
        summary: "Run an archive sweep now",
        usage: "bb auto-archive run [--dry-run]",
      },
      {
        name: "status",
        summary: "Show the last sweep result and current configuration",
        usage: "bb auto-archive status",
      },
    ],
    async run(argv, ctx) {
      const [sub, ...rest] = argv;
      if (sub === "run") {
        const config = await resolveConfig();
        const stats = await runSweep(
          bb,
          {
            ...config,
            dryRun: rest.includes("--dry-run") ? true : config.dryRun,
          },
          { signal: ctx.signal },
        );
        return {
          exitCode: 0,
          stdout: formatStats(stats),
        };
      }
      if (sub === "status") {
        const config = await resolveConfig();
        const last = await bb.storage.kv.get<
          SweepStats & { at: number }
        >("last-sweep");
        const lines = [
          `threshold: ${config.inactivityDays} day(s)`,
          `archive pinned: ${config.archivePinned}`,
          `archive pre-existing: ${config.sinceInstallAt === 0}`,
          `archive hidden: ${config.archiveHidden}`,
          `archive running: ${config.archiveRunning}`,
          `dry run: ${config.dryRun}`,
          `installed: ${new Date(await ensureInstalledAt(bb)).toISOString()}`,
        ];
        if (last) {
          lines.push(
            `last sweep: ${new Date(last.at).toISOString()}`,
            formatStats(last),
          );
        } else {
          lines.push("last sweep: never");
        }
        return { exitCode: 0, stdout: lines.join("\n") };
      }
      return {
        exitCode: 2,
        stderr: "usage: bb auto-archive <run|status>",
      };
    },
  });
}

function formatStats(stats: SweepStats): string {
  const suffix = stats.dryRun ? " (dry run)" : "";
  return (
    `scanned ${stats.scanned}, candidates ${stats.candidates}, ` +
    `archived ${stats.archived}, errors ${stats.errors}${suffix}`
  );
}

const INSTALLED_AT_KEY = "installed-at";

/**
 * Return the epoch ms the plugin was first installed, recording it on first
 * load. The timestamp persists across updates, so a pre-install backlog stays
 * protected even after the plugin is upgraded.
 */
async function ensureInstalledAt(bb: BbPluginApi): Promise<number> {
  const existing = await bb.storage.kv.get<number>(INSTALLED_AT_KEY);
  if (typeof existing === "number") {
    return existing;
  }
  const now = Date.now();
  await bb.storage.kv.set(INSTALLED_AT_KEY, now);
  bb.log.info(
    `first run — recording install time ${new Date(now).toISOString()}; ` +
      "the pre-install backlog is protected by default",
  );
  return now;
}
