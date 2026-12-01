import { GatewayError } from "./contracts";
import type { ThreadDeletion } from "./contracts";
import { CHAT_IDLE_MS, IMAGE_IDLE_MS, WORKER_IDLE_MS } from "./gateway";
import type { Gateway, GatewayOptions } from "./gateway";
import type { MuseThread } from "./store";

export type DeletedMuseThread = MuseThread & { readonly status: ThreadDeletion };
export interface MuseThreadDeletion {
  readonly key: string;
  readonly threads: readonly DeletedMuseThread[];
}
/** A read-only view of one owned side chat: no full thread id, no credentials. */
export interface MuseThreadView {
  readonly key: string;
  readonly thread: string;
  readonly kind: MuseThread["kind"];
  readonly account: string;
  readonly lastUsed: string;
  readonly failCount: number;
  readonly step: string | null;
  readonly nextRetry: string | null;
}
interface Failure { readonly count: number; readonly nextAt: number; readonly step: string }

const BACKOFF_FIRST_MS = 60_000;
const BACKOFF_MAX_MS = 6 * 3_600_000;
/** 1 min, doubling per consecutive failure, capped at 6 h. */
export function backoffMs(failCount: number): number {
  return Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(0, failCount - 1), BACKOFF_MAX_MS);
}
function threadId(thread: MuseThread): string {
  return [thread.accountId, thread.kind, thread.key, thread.threadId].join("\0");
}
function minutes(ms: number): string {
  return ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 60_000)}m`;
}

/** Idle and explicit cleanup share the same account queue and remote deletion operation. */
export class MuseThreads {
  private readonly sweeping = new Set<string>();
  private readonly deleting = new Map<string, Promise<MuseThreadDeletion>>();
  /** Consecutive remote delete failures; memory only, so a restart simply retries at once. */
  private readonly failures = new Map<string, Failure>();
  constructor(
    private readonly gateway: Gateway,
    private readonly options: GatewayOptions,
    private readonly signal: AbortSignal,
  ) {}

  isDeleting(key: string): boolean { return this.deleting.has(key); }
  private now(): number { return (this.options.now ?? Date.now)(); }

  list(): MuseThreadView[] {
    return this.gateway.store.museThreads().map((thread) => {
      const failure = this.failures.get(threadId(thread));
      return {
        key: thread.key, thread: thread.threadId.slice(0, 8), kind: thread.kind, account: thread.accountId.slice(0, 8),
        lastUsed: new Date(thread.lastUsedAt).toISOString(), failCount: failure?.count ?? 0, step: failure?.step ?? null,
        nextRetry: failure ? new Date(failure.nextAt).toISOString() : null,
      };
    });
  }

  private due(thread: MuseThread): boolean {
    if (this.gateway.store.jobs(-1).some(job => job.accountId === thread.accountId &&
      job.remoteId === thread.threadId && job.pendingTask)) return false;
    if (this.gateway.museEvents.pending().some(job => job.accountId === thread.accountId &&
      (job.remoteId === thread.threadId || job.remoteId === null) &&
      (job.status === "approval_required" || job.status === "running"))) return false;
    const idle = thread.kind === "image" ? this.options.imageIdleMs ?? IMAGE_IDLE_MS
      : thread.key.startsWith("w-") ? this.options.workerIdleMs ?? WORKER_IDLE_MS
      : this.options.chatIdleMs ?? CHAT_IDLE_MS;
    return this.now() - thread.lastUsedAt >= idle;
  }

  async sweep(): Promise<number> {
    const owned = this.gateway.store.museThreads();
    const live = new Set(owned.map(threadId));
    for (const id of this.failures.keys()) if (!live.has(id)) this.failures.delete(id);
    const now = this.now();
    const due = owned.filter((thread) => (this.failures.get(threadId(thread))?.nextAt ?? 0) <= now && this.due(thread));
    const outcomes = await Promise.all(due.map((thread) => {
      const id = threadId(thread);
      if (this.sweeping.has(id)) return undefined;
      this.sweeping.add(id);
      return this.gateway.enqueueMaintenance(thread.accountId, () => this.remove(thread, true))
        .finally(() => this.sweeping.delete(id));
    }));
    return outcomes.filter((outcome) => outcome === "deleted").length;
  }

  deleteKey(key: string): Promise<MuseThreadDeletion> {
    const pending = this.deleting.get(key);
    if (pending) return pending;
    const known = this.gateway.store.museThreads().filter((thread) => thread.key === key);
    // Enqueue on every Muse account before yielding: a queued job may not have created its mapping yet.
    const tasks = this.gateway.store.accounts().filter((account) => account.provider === "muse")
      .map((account) => this.gateway.enqueueMaintenance(account.id, async () => {
        const current = this.gateway.store.museThreads().filter((thread) => thread.key === key);
        const threads = [...new Map([...known, ...current]
          .filter((thread) => thread.accountId === account.id)
          .map((thread) => [`${thread.kind}\0${thread.threadId}`, thread])).values()];
        const results: DeletedMuseThread[] = [];
        for (const thread of threads) {
          results.push({ ...thread, status: await this.remove(thread, false) ?? "gone" });
        }
        return results;
      }));
    const task = Promise.all(tasks).then((threads) => ({ key, threads: threads.flat() }))
      .finally(() => this.deleting.delete(key));
    this.deleting.set(key, task);
    return task;
  }

  private async remove(thread: MuseThread, idle: boolean): Promise<ThreadDeletion | undefined> {
    const { store, adapters } = this.gateway;
    const current = idle ? store.museThreads().find((owned) => owned.accountId === thread.accountId &&
      owned.kind === thread.kind && owned.key === thread.key && owned.threadId === thread.threadId) : thread;
    // A request that renewed the chat while an idle sweep waited in line wins.
    if (!current || (idle && !this.due(current))) return undefined;
    const account = store.account(thread.accountId);
    const adapter = account ? adapters[account.provider] : undefined;
    const label = `kind=${thread.kind} account=${thread.accountId.slice(0, 8)} thread=${current.threadId}`;
    if (this.signal.aborted) return "failed";
    if (!account || !adapter?.deleteThread || !account.enabled || account.status !== "ready") {
      return this.failed(current, `account:${!account ? "missing" : !account.enabled ? "disabled" : account.status}`, label);
    }
    try {
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(120_000)]);
      const credentials = adapter.validate(await this.gateway.credentials(account.id, signal));
      const { outcome, step } = await adapter.deleteThread(credentials, current.threadId, {
        accountId: account.id, dataDir: store.dataDir, signal,
        saveCredentials: (repaired) => { store.saveAccount(this.gateway.account(account.id), repaired); },
      });
      if (outcome === "failed") return this.failed(current, step ?? "unknown", label);
      store.deleteMuseThread(current);
      this.failures.delete(threadId(current));
      console.log(`[muse-threads] ${outcome === "gone" ? "already gone" : "deleted"} ${label}`);
      return outcome;
    } catch (error) { // Remote deletion boundary: retain the mapping for retry without exposing upstream secrets.
      const name = error instanceof Error ? error.name : "unknown";
      return this.failed(current, `error:${error instanceof GatewayError ? `${name}/${error.code}` : name}`, label);
    }
  }

  /** Records one more consecutive failure and schedules the next idle attempt with exponential backoff. */
  private failed(thread: MuseThread, step: string, label: string): "failed" {
    const id = threadId(thread);
    const count = (this.failures.get(id)?.count ?? 0) + 1;
    const wait = backoffMs(count);
    this.failures.set(id, { count, nextAt: this.now() + wait, step });
    console.warn(`[muse-threads] delete failed step=${step} fails=${count} retry_in=${minutes(wait)} ${label}`);
    return "failed";
  }
}
