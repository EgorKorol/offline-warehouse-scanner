import type { SqlTraceEvent } from '@warehouse/shared';
import { useLiveQuery } from 'dexie-react-hooks';
import { useState } from 'react';
import { scannerDb } from './db.js';

interface InspectorDockProps {
  sandboxId: string;
  sqlTraces: SqlTraceEvent[];
}

const OUTCOME_STYLE: Record<SqlTraceEvent['outcome'], string> = {
  COMMITTED: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  IDEMPOTENT_HIT: 'bg-sky-500/20 text-sky-300 border-sky-400/40',
  DLQ_ROUTED: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
  REPLAYED: 'bg-amber-500/20 text-amber-200 border-amber-400/40',
};

export function InspectorDock({ sandboxId, sqlTraces }: InspectorDockProps) {
  const [expanded, setExpanded] = useState(true);

  const idbRows =
    useLiveQuery(
      () =>
        scannerDb.mutationQueue
          .where('sandboxId')
          .equals(sandboxId)
          .reverse()
          .limit(20)
          .toArray(),
      [sandboxId],
    ) ?? [];

  async function clearSynced() {
    const syncedKeys = idbRows
      .filter((r) => r.status === 'synced' && r.localSeq !== undefined)
      .map((r) => r.localSeq as number);
    await scannerDb.mutationQueue.bulkDelete(syncedKeys);
  }

  return (
    <section
      aria-label="Live Database and Offline Engineering Inspector"
      className="rounded-xl border border-zinc-800 bg-zinc-900/90"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3.5 py-1.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex cursor-pointer items-center gap-2 text-xs font-bold tracking-wide text-zinc-200"
        >
          <span className="font-mono text-amber-400">{expanded ? '▼' : '▶'}</span>
          <span>UNDER THE HOOD: LIVE DB &amp; OFFLINE INSPECTOR</span>
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 tabular-nums">
            IDB: {idbRows.length} · PG18 Traces: {sqlTraces.length}
          </span>
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="cursor-pointer rounded-md border border-zinc-700 bg-zinc-800/80 px-2.5 py-1 font-mono text-[11px] font-medium text-zinc-200 transition hover:border-amber-400/50 hover:text-amber-200"
          >
            Reload Page (Test IndexedDB Survival)
          </button>
          <button
            type="button"
            onClick={() => void clearSynced()}
            className="cursor-pointer rounded-md border border-zinc-800 bg-zinc-950/60 px-2 py-1 font-mono text-[11px] text-zinc-400 hover:text-zinc-200"
          >
            Prune Synced
          </button>
        </div>
      </div>

      {expanded && (
        <div className="grid h-44 grid-cols-1 divide-y divide-zinc-800 lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          <div className="overflow-auto p-3">
            <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold text-zinc-400">
              <span>Client IndexedDB (`Dexie.mutationQueue` · UUIDv7 FIFO)</span>
              <span className="font-mono text-[10px] text-zinc-500">
                Write-Ahead Local Store
              </span>
            </div>

            {idbRows.length === 0 ? (
              <div className="py-8 text-center text-xs text-zinc-500">
                Queue empty. Switch link to{' '}
                <strong className="text-zinc-300">Dead-Zone Offline</strong> and scan to
                watch mutations persist locally.
              </div>
            ) : (
              <table className="w-full text-left font-mono text-[11px]">
                <thead>
                  <tr className="border-b border-zinc-800 text-[10px] text-zinc-500">
                    <th className="pb-1">#</th>
                    <th className="pb-1">Operation ID (UUIDv7)</th>
                    <th className="pb-1">Bin / SKU</th>
                    <th className="pb-1">Status</th>
                    <th className="pb-1 text-right">Tries</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {idbRows.map((row) => (
                    <tr key={row.operationId}>
                      <td className="py-1 text-zinc-500 tabular-nums">{row.localSeq}</td>
                      <td className="py-1 text-zinc-300">
                        {row.operationId.slice(0, 18)}…
                      </td>
                      <td className="py-1 text-zinc-300">
                        {row.binCode} · {row.sku}
                      </td>
                      <td className="py-1">
                        <span
                          className={
                            row.status === 'synced'
                              ? 'text-emerald-400'
                              : row.status === 'conflict_dlq'
                                ? 'text-rose-400'
                                : 'text-amber-300'
                          }
                        >
                          {row.idempotentReplay ? 'synced · dedup' : row.status}
                        </span>
                      </td>
                      <td className="py-1 text-right text-zinc-400 tabular-nums">
                        {row.attempts}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="overflow-auto p-3">
            <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold text-zinc-400">
              <span>
                PostgreSQL 18 Transaction &amp; Row-Lock Stream (`SELECT ... FOR UPDATE`)
              </span>
              <span className="font-mono text-[10px] text-zinc-500">
                RETURNING OLD / NEW
              </span>
            </div>

            {sqlTraces.length === 0 ? (
              <div className="py-8 text-center text-xs text-zinc-500">
                Waiting for transactions… Every scan streams real lock wait &amp; SQL steps
                here.
              </div>
            ) : (
              <div className="space-y-1.5">
                {sqlTraces.map((t) => (
                  <div
                    key={t.id}
                    data-testid={`sql-trace-${t.outcome}`}
                    className="rounded-lg border border-zinc-800/90 bg-zinc-950/70 px-2.5 py-1.5 font-mono text-[11px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`rounded border px-1.5 py-0.2 text-[10px] font-bold ${OUTCOME_STYLE[t.outcome]}`}
                        >
                          {t.outcome === 'IDEMPOTENT_HIT'
                            ? 'IDEMPOTENCY HIT · 0 ROWS'
                            : t.outcome}
                        </span>
                        <span className="text-zinc-400">
                          op:{t.operationId.slice(0, 13)}…
                        </span>
                      </div>
                      <div className="text-[10px] text-zinc-400 tabular-nums">
                        tx {t.txDurationMs}ms · lock {t.lockWaitMs}ms
                        {t.prevQty !== null && t.nextQty !== null
                          ? ` · qty ${t.prevQty}→${t.nextQty}`
                          : ''}
                      </div>
                    </div>
                    <div className="mt-1 truncate text-[10px] text-zinc-500">
                      {t.steps.join(' ➔ ')}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
