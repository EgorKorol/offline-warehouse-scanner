import type { FailedOperation, InventoryItem, SandboxState } from '@warehouse/shared';
import { startTransition, useOptimistic, useState } from 'react';

interface OpsPaneProps {
  state: SandboxState;
  sseConnected: boolean;
  onAdjustStock: (itemId: string, delta: number) => Promise<void>;
  onReplayDlq: (failedOpId: string) => Promise<void>;
}

export function OpsPane({
  state,
  sseConnected,
  onAdjustStock,
  onReplayDlq,
}: OpsPaneProps) {
  const [tab, setTab] = useState<'inventory' | 'dlq'>('inventory');

  const [optimisticInventory, applyOptimisticStock] = useOptimistic(
    state.inventory,
    (current: InventoryItem[], update: { itemId: string; delta: number }) =>
      current.map((item) =>
        item.id === update.itemId
          ? {
              ...item,
              qtyAvailable: Math.max(0, item.qtyAvailable + update.delta),
              version: item.version + 1,
            }
          : item,
      ),
  );

  const [optimisticDlq, applyOptimisticReplay] = useOptimistic(
    state.failedOperations,
    (current: FailedOperation[], replayedId: string) =>
      current.map((op) =>
        op.id === replayedId ? { ...op, status: 'replayed' as const } : op,
      ),
  );

  const openDlq = optimisticDlq.filter((f) => f.status === 'open');
  const totalAvailable = optimisticInventory.reduce((s, i) => s + i.qtyAvailable, 0);
  const completedWaves = state.orders.filter((o) => o.status === 'completed').length;

  function handleRestock(itemId: string, delta: number) {
    startTransition(async () => {
      applyOptimisticStock({ itemId, delta });
      await onAdjustStock(itemId, delta);
    });
  }

  function handleReplay(failedOpId: string) {
    startTransition(async () => {
      applyOptimisticReplay(failedOpId);
      await onReplayDlq(failedOpId);
    });
  }

  return (
    <section
      aria-label="Operations and Replay Console"
      className="flex min-w-0 flex-1 flex-col rounded-xl border border-zinc-800 bg-zinc-900/75 p-3"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
        <div>
          <h2 className="text-sm font-bold tracking-tight text-zinc-100">
            OPS &amp; DLQ REPLAY CONSOLE
          </h2>
          <p className="text-xs text-zinc-400">
            Real-time warehouse state streamed from PostgreSQL 18 over Server-Sent Events
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] ${
              sseConnected
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-zinc-700 bg-zinc-800 text-zinc-400'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                sseConnected ? 'bg-emerald-400' : 'bg-zinc-500'
              }`}
            />
            {sseConnected ? 'SSE LIVE' : 'CONNECTING'}
          </span>
        </div>
      </div>

      <div className="mb-3 grid grid-cols-3 gap-2.5">
        <div className="rounded-xl border border-zinc-800/90 bg-zinc-950/70 px-3 py-2">
          <div className="text-[11px] text-zinc-400">Waves Fulfilled</div>
          <div className="font-mono text-lg font-bold text-zinc-100 tabular-nums">
            {completedWaves} / {state.orders.length}
          </div>
        </div>
        <div className="rounded-xl border border-zinc-800/90 bg-zinc-950/70 px-3 py-2">
          <div className="text-[11px] text-zinc-400">Total Bin Stock</div>
          <div className="font-mono text-lg font-bold text-zinc-100 tabular-nums">
            {totalAvailable} units
          </div>
        </div>
        <button
          type="button"
          onClick={() => setTab('dlq')}
          className={`cursor-pointer rounded-xl border px-3 py-2 text-left transition ${
            openDlq.length > 0
              ? 'border-rose-500/50 bg-rose-500/10 text-rose-200'
              : 'border-zinc-800/90 bg-zinc-950/70 text-zinc-200'
          }`}
        >
          <div className="text-[11px] opacity-80">Open DLQ Conflicts</div>
          <div className="font-mono text-lg font-bold tabular-nums">
            {openDlq.length} open
          </div>
        </button>
      </div>

      <div className="mb-2.5 flex items-center gap-2">
        <button
          type="button"
          onClick={() => setTab('inventory')}
          className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
            tab === 'inventory'
              ? 'bg-zinc-100 text-zinc-950'
              : 'bg-zinc-800/70 text-zinc-300 hover:bg-zinc-800'
          }`}
        >
          Bins &amp; Wave Progress
        </button>
        <button
          type="button"
          data-testid="dlq-tab-btn"
          onClick={() => setTab('dlq')}
          className={`flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
            tab === 'dlq'
              ? 'bg-zinc-100 text-zinc-950'
              : 'bg-zinc-800/70 text-zinc-300 hover:bg-zinc-800'
          }`}
        >
          <span>Failed Operations / Replay</span>
          {openDlq.length > 0 && (
            <span className="rounded-full bg-rose-500 px-1.5 py-0.2 font-mono text-[10px] font-bold text-white tabular-nums">
              {openDlq.length}
            </span>
          )}
        </button>
      </div>

      {tab === 'inventory' ? (
        <div className="flex flex-1 flex-col gap-3 overflow-auto">
          <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/60">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/70 text-[11px] uppercase tracking-wider text-zinc-400">
                  <th className="px-3 py-2">Bin</th>
                  <th className="px-3 py-2">SKU / Item</th>
                  <th className="px-3 py-2 text-right">Available</th>
                  <th className="px-3 py-2 text-right">Row Ver</th>
                  <th className="px-3 py-2 text-right">Operator Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/70">
                {optimisticInventory.map((item) => (
                  <tr key={item.id} className="hover:bg-zinc-900/40">
                    <td className="px-3 py-2.5 font-mono font-bold text-amber-300">
                      {item.binCode}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-zinc-100">{item.title}</div>
                      <div className="font-mono text-[11px] text-zinc-400">{item.sku}</div>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-sm font-bold tabular-nums">
                      <span
                        data-testid={`bin-qty-${item.binCode}`}
                        className={
                          item.qtyAvailable === 0 ? 'text-rose-400' : 'text-emerald-400'
                        }
                      >
                        {item.qtyAvailable}
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-zinc-400 tabular-nums">
                      v{item.version}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => handleRestock(item.id, 5)}
                        className="cursor-pointer rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 font-mono text-[11px] font-medium text-zinc-200 transition hover:border-emerald-500/50 hover:text-emerald-300"
                      >
                        +5 Restock
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {state.orders.map((order) => (
              <div
                key={order.id}
                className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3"
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-mono text-xs font-bold text-zinc-100">
                    Wave {order.waveCode}
                  </span>
                  <span
                    data-testid={`wave-status-${order.waveCode}`}
                    className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                      order.status === 'completed'
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : order.status === 'picking'
                          ? 'bg-amber-500/15 text-amber-300'
                          : 'bg-zinc-800 text-zinc-400'
                    }`}
                  >
                    {order.status}
                  </span>
                </div>
                <ul className="space-y-1 text-xs">
                  {order.lines.map((line) => (
                    <li
                      key={line.id}
                      className="flex items-center justify-between font-mono text-[11px] text-zinc-300"
                    >
                      <span>
                        {line.binCode} · {line.sku}
                      </span>
                      <span className="tabular-nums">
                        {line.qtyPicked}/{line.qtyRequired}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-auto rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
          {optimisticDlq.length === 0 ? (
            <div className="py-10 text-center text-xs text-zinc-500">
              DLQ is clean. Trigger <strong className="text-zinc-300">Rival Picker</strong>{' '}
              or <strong className="text-zinc-300">5x Parallel Race</strong> above to
              inspect conflict resolution.
            </div>
          ) : (
            <div className="space-y-2">
              {optimisticDlq.map((op) => {
                const matchingBin = optimisticInventory.find(
                  (i) => i.binCode === op.binCode && i.sku === op.sku,
                );
                return (
                  <div
                    key={op.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/80 px-3 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                            op.status === 'replayed'
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-rose-500/20 text-rose-300'
                          }`}
                        >
                          {op.status === 'replayed' ? 'REPLAYED' : op.errorCode}
                        </span>
                        <span className="font-mono text-xs font-semibold text-zinc-200">
                          {op.binCode} · {op.sku} (qty {op.qty})
                        </span>
                        <span className="font-mono text-[10px] text-zinc-500">
                          op:{op.operationId.slice(0, 13)}…
                        </span>
                      </div>
                      <div className="mt-0.5 text-xs text-zinc-400">{op.errorMessage}</div>
                    </div>

                    {op.status === 'open' && (
                      <div className="flex items-center gap-1.5">
                        {matchingBin && op.errorCode === 'INSUFFICIENT_STOCK' && (
                          <button
                            type="button"
                            data-testid={`dlq-restock-${op.id}`}
                            onClick={() => handleRestock(matchingBin.id, 5)}
                            className="cursor-pointer rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-zinc-200 hover:border-emerald-500/50 hover:text-emerald-300"
                          >
                            +5 Restock {op.binCode}
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid={`dlq-replay-${op.id}`}
                          onClick={() => handleReplay(op.id)}
                          className="cursor-pointer rounded-md bg-amber-400 px-3 py-1.5 font-mono text-[11px] font-bold text-zinc-950 hover:bg-amber-300"
                        >
                          Replay Operation
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
