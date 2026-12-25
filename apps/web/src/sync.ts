import type {
  ApiConflictError,
  ScanRequest,
  ScanSuccessResponse,
} from '@warehouse/shared';
import { chaosFetch, getChaosMode, subscribeChaosMode } from './chaos.js';
import { type ScannerDexie, scannerDb } from './db.js';

export type SyncTransport = (
  url: string,
  init: RequestInit,
  attempt: number,
) => Promise<Response>;

export interface SyncEngineOptions {
  db?: ScannerDexie;
  transport?: SyncTransport;
  baseBackoffMs?: number;
  isBrowserOnline?: () => boolean;
}

export class SyncEngine {
  private readonly db: ScannerDexie;
  private readonly transport: SyncTransport;
  private readonly baseBackoffMs: number;
  private readonly isBrowserOnline: () => boolean;
  private flushing = false;
  private rerunRequested = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSandboxId = 'sbx_default';
  private readonly recoveredSandboxes = new Set<string>();

  constructor(options: SyncEngineOptions = {}) {
    this.db = options.db ?? scannerDb;
    this.transport = options.transport ?? chaosFetch;
    this.baseBackoffMs = options.baseBackoffMs ?? 650;
    this.isBrowserOnline =
      options.isBrowserOnline ??
      (() =>
        typeof navigator === 'undefined' ||
        !('onLine' in navigator) ||
        navigator.onLine);
  }

  bindLifecycle(sandboxId: string): () => void {
    this.activeSandboxId = sandboxId;
    const trigger = () => {
      if (this.canTransmit()) {
        void this.flush(this.activeSandboxId);
      }
    };

    const unsubChaos = subscribeChaosMode(trigger);
    if (typeof window !== 'undefined') {
      window.addEventListener('online', trigger);
    }
    void this.withSandboxLock(sandboxId, () =>
      this.recoverInterrupted(sandboxId),
    ).then(() => {
      trigger();
    });

    return () => {
      unsubChaos();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', trigger);
      }
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
    };
  }

  async enqueueScan(sandboxId: string, request: ScanRequest): Promise<void> {
    this.activeSandboxId = sandboxId;
    await this.db.mutationQueue.add({
      ...request,
      sandboxId,
      status: 'queued',
      attempts: 0,
      nextRetryAt: null,
      lastError: null,
      idempotentReplay: false,
    });
    void this.flush(sandboxId);
  }

  private canTransmit(): boolean {
    return getChaosMode() !== 'offline' && this.isBrowserOnline();
  }

  private clearRerun(): void {
    this.rerunRequested = false;
  }

  private shouldRerun(): boolean {
    return this.rerunRequested && this.canTransmit();
  }

  private async withSandboxLock(
    sandboxId: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    if (
      typeof navigator !== 'undefined' &&
      'locks' in navigator &&
      Boolean(navigator.locks)
    ) {
      await navigator.locks.request(`wh_sync_${sandboxId}`, fn);
      return;
    }
    await fn();
  }

  private async recoverInterrupted(sandboxId: string): Promise<void> {
    if (this.recoveredSandboxes.has(sandboxId)) return;
    this.recoveredSandboxes.add(sandboxId);
    await this.db.mutationQueue
      .where('[sandboxId+status]')
      .equals([sandboxId, 'syncing'])
      .modify({ status: 'queued' });
  }

  async flush(sandboxId = this.activeSandboxId): Promise<void> {
    if (!this.canTransmit()) return;
    if (this.flushing) {
      this.rerunRequested = true;
      return;
    }

    this.flushing = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    try {
      await this.withSandboxLock(sandboxId, async () => {
        await this.recoverInterrupted(sandboxId);
        do {
          this.clearRerun();
          const rows = await this.db.mutationQueue
            .where('[sandboxId+status]')
            .equals([sandboxId, 'queued'])
            .sortBy('localSeq');

          for (const row of rows) {
            if (!this.canTransmit() || row.localSeq === undefined) return;

            const now = Date.now();
            if (row.nextRetryAt !== null && row.nextRetryAt > now) {
              this.scheduleRetry(sandboxId, row.nextRetryAt - now);
              return;
            }

            const attempt = row.attempts + 1;
            await this.db.mutationQueue.update(row.localSeq, {
              status: 'syncing',
              attempts: attempt,
            });

            const payload: ScanRequest = {
              operationId: row.operationId,
              orderId: row.orderId,
              binCode: row.binCode,
              sku: row.sku,
              barcode: row.barcode,
              qty: row.qty,
              deviceId: row.deviceId,
              scannedAt: row.scannedAt,
            };

            try {
              const res = await this.transport(
                '/api/scans',
                {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'X-Sandbox-Id': sandboxId,
                  },
                  body: JSON.stringify(payload),
                },
                attempt,
              );

              if (res.status === 200) {
                const body = (await res.json()) as ScanSuccessResponse;
                await this.db.mutationQueue.update(row.localSeq, {
                  status: 'synced',
                  nextRetryAt: null,
                  lastError: null,
                  idempotentReplay: body.idempotentReplay,
                });
                continue;
              }

              if (res.status === 409) {
                // Non-retryable business conflict routes to DLQ and advances FIFO queue to prevent Head-of-Line blocking.
                const errBody = (await res.json()) as ApiConflictError;
                await this.db.mutationQueue.update(row.localSeq, {
                  status: 'conflict_dlq',
                  nextRetryAt: null,
                  lastError: `${errBody.code}: ${errBody.message}`,
                });
                continue;
              }

              await this.deferTransientFailure(
                sandboxId,
                row.localSeq,
                attempt,
                `HTTP ${res.status}`,
              );
              return;
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'Network error';
              await this.deferTransientFailure(
                sandboxId,
                row.localSeq,
                attempt,
                msg,
              );
              return;
            }
          }
        } while (this.shouldRerun());
      });
    } finally {
      this.flushing = false;
    }
  }

  private async deferTransientFailure(
    sandboxId: string,
    localSeq: number,
    attempt: number,
    message: string,
  ): Promise<void> {
    const exp = Math.min(this.baseBackoffMs * 2 ** (attempt - 1), 8_000);
    const delayMs = exp + Math.floor(Math.random() * Math.max(5, exp * 0.2));
    await this.db.mutationQueue.update(localSeq, {
      status: 'queued',
      nextRetryAt: Date.now() + delayMs,
      lastError: message,
    });
    this.scheduleRetry(sandboxId, delayMs);
  }

  private scheduleRetry(sandboxId: string, delayMs: number): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush(sandboxId);
    }, delayMs);
  }
}

export const syncEngine = new SyncEngine();
