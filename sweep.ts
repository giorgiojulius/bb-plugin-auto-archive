// Pure sweep logic for bb-plugin-auto-archive.
//
// Kept free of the plugin API so it is unit-testable without a bb server.
// The factory in server.ts wires these functions to settings, the background
// sweeper, and the CLI.

export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;
export const DEFAULT_INACTIVITY_DAYS = 30;

/** Thread fields the sweep reads. Structurally compatible with bb's thread
 * list entries, so full entries satisfy this shape. */
export interface ThreadActivitySnapshot {
  id: string;
  archivedAt: number | null;
  pinnedAt: number | null;
  deletedAt: number | null;
  visibility: "visible" | "hidden";
  status: "pending" | "error" | "stopping" | "idle" | "starting" | "active";
  parentThreadId: string | null;
  lifecycleOwnerThreadId: string | null;
  sourceThreadId: string | null;
  latestAttentionAt: number;
  hasPendingInteraction: boolean;
  queuedWork: "none" | "waiting" | "failed";
}

export interface SweepConfig {
  /** Days of inactivity before a thread becomes a candidate. */
  inactivityDays: number;
  /** Also archive pinned threads that meet the threshold. */
  archivePinned: boolean;
  /** Also archive hidden (background-worker) threads. */
  archiveHidden: boolean;
  /** Also archive threads with work in flight (starting/active/stopping). */
  archiveRunning: boolean;
  /**
   * Epoch ms of the initial install. Threads whose last activity predates
   * this (i.e. a pre-existing backlog that was already idle when the plugin
   * was installed) are never auto-archived. 0 disables the guard.
   */
  sinceInstallAt: number;
}

export interface SweepStats {
  scanned: number;
  candidates: number;
  archived: number;
  errors: number;
  dryRun: boolean;
}

/** Roots are selected independently. Cascading archives must also check every
 * live thread that bb would archive with the root. */
export function selectThreadsToArchive<T extends ThreadActivitySnapshot>(
  threads: readonly T[],
  config: SweepConfig,
  now: number,
): T[] {
  return threads.filter(
    (thread) => thread.parentThreadId === null && canArchive(thread, config, now),
  );
}

export function canArchive(
  thread: ThreadActivitySnapshot,
  config: SweepConfig,
  now: number,
): boolean {
  return (
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    (thread.visibility === "visible" || config.archiveHidden) &&
    (thread.pinnedAt === null || config.archivePinned) &&
    thread.status !== "pending" &&
    (thread.status === "idle" || thread.status === "error" || config.archiveRunning) &&
    !thread.hasPendingInteraction &&
    thread.queuedWork === "none" &&
    thread.latestAttentionAt >= config.sinceInstallAt &&
    thread.latestAttentionAt <= now - config.inactivityDays * DAY_MS
  );
}

/** bb archives assigned children, lifecycle dependents, and hidden forks.
 * Archived intermediaries can still have live descendants. */
export function indexArchiveDependents<T extends ThreadActivitySnapshot>(
  threads: readonly T[],
): Map<string, T[]> {
  const dependents = new Map<string, T[]>();
  for (const thread of threads) {
    const owners = new Set([
      thread.parentThreadId,
      thread.lifecycleOwnerThreadId,
      thread.visibility === "hidden" ? thread.sourceThreadId : null,
    ]);
    for (const owner of owners) {
      if (owner === null) continue;
      const existing = dependents.get(owner);
      if (existing) existing.push(thread);
      else dependents.set(owner, [thread]);
    }
  }
  return dependents;
}

export function collectArchiveGroup<T extends ThreadActivitySnapshot>(
  root: T,
  dependents: ReadonlyMap<string, T[]>,
): T[] {
  const pending = [root];
  const visited = new Set<string>();
  const live: T[] = [];
  for (let thread = pending.pop(); thread; thread = pending.pop()) {
    if (visited.has(thread.id)) continue;
    visited.add(thread.id);
    if (thread.archivedAt === null) live.push(thread);
    pending.push(...(dependents.get(thread.id) ?? []));
  }
  return live;
}

/** Parse the configured threshold, falling back to the default for invalid values. */
export function parseInactivityDays(raw: string): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_INACTIVITY_DAYS;
}

/** Milliseconds until the next top-of-hour; exactly on the hour → a full hour. */
export function msUntilNextHour(now: Date = new Date()): number {
  return (
    (60 - now.getMinutes()) * 60_000 - now.getSeconds() * 1000 - now.getMilliseconds()
  );
}

/** Abort-aware sleep: resolves early (without clearing the caller's timer
 * state) when `signal` aborts, so services stop promptly on reload. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) {
      clearTimeout(timer);
      resolve();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
