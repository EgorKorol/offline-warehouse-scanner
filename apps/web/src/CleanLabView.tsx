import type {
  ChaosMode,
  FailedOperation,
  InventoryItem,
  SandboxState,
  SqlTraceEvent,
} from '@warehouse/shared';
import { uuidv7 } from '@warehouse/shared/uuid';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  startTransition,
  useEffect,
  useEffectEvent,
  useOptimistic,
  useState,
} from 'react';
import { setChaosMode } from './chaos.js';
import { scannerDb } from './db.js';
import { syncEngine } from './sync.js';
import { useHidBarcodeScanner } from './useHidScanner.js';

interface CleanLabViewProps {
  sandboxId: string;
  state: SandboxState;
  chaosMode: ChaosMode;
  sseConnected: boolean;
  sqlTraces: SqlTraceEvent[];
  onAdjustStock: (itemId: string, delta: number) => Promise<void>;
  onReplayDlq: (failedOpId: string) => Promise<void>;
  onRivalPicker: () => Promise<void>;
  onParallelRace: () => Promise<void>;
  onReset: () => Promise<void>;
  onSwitchToDetailed: () => void;
}

const TRACE_BADGE: Record<SqlTraceEvent['outcome'], { text: string; cls: string }> = {
  COMMITTED: {
    text: 'COMMITTED',
    cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  },
  IDEMPOTENT_HIT: {
    text: 'DEDUP · 0 ROWS',
    cls: 'bg-sky-500/20 text-sky-300 border-sky-400/40',
  },
  DLQ_ROUTED: {
    text: 'LOCKED → DLQ',
    cls: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
  },
  REPLAYED: {
    text: 'REPLAYED',
    cls: 'bg-amber-500/20 text-amber-200 border-amber-400/40',
  },
};

export function CleanLabView({
  sandboxId,
  state,
  chaosMode,
  sseConnected,
  sqlTraces,
  onAdjustStock,
  onReplayDlq,
  onRivalPicker,
  onParallelRace,
  onReset,
  onSwitchToDetailed,
}: CleanLabViewProps) {
  const [laserFlash, setLaserFlash] = useState(0);
  const [selectedBinCode, setSelectedBinCode] = useState<string | null>(null);

  const idbQueue =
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

  const pendingByLine = (orderId: string, binCode: string, sku: string) =>
    idbQueue.filter(
      (q) =>
        q.orderId === orderId &&
        q.binCode === binCode &&
        q.sku === sku &&
        (q.status === 'queued' || q.status === 'syncing'),
    ).length;

  const findTargetForBin = (binCode: string) => {
    for (const order of state.orders) {
      const incomplete = order.lines.find(
        (l) =>
          l.binCode === binCode &&
          l.qtyPicked + pendingByLine(order.id, l.binCode, l.sku) < l.qtyRequired,
      );
      if (incomplete) return { order, line: incomplete };
    }
    for (const order of state.orders) {
      const anyLine = order.lines.find((l) => l.binCode === binCode);
      if (anyLine) return { order, line: anyLine };
    }
    return null;
  };

  const manualTarget = selectedBinCode ? findTargetForBin(selectedBinCode) : null;

  const autoOrder =
    state.orders.find((o) =>
      o.lines.some(
        (l) => l.qtyPicked + pendingByLine(o.id, l.binCode, l.sku) < l.qtyRequired,
      ),
    ) ??
    state.orders.find((o) => o.status !== 'completed') ??
    state.orders[0];

  const autoLine =
    autoOrder?.lines.find(
      (l) =>
        l.qtyPicked + pendingByLine(autoOrder.id, l.binCode, l.sku) < l.qtyRequired,
    ) ?? autoOrder?.lines[0];

  const activeOrder = manualTarget?.order ?? autoOrder;
  const activeLine = manualTarget?.line ?? autoLine;

  const activeEffectivePicked =
    activeOrder && activeLine
      ? Math.min(
          activeLine.qtyRequired,
          activeLine.qtyPicked +
            pendingByLine(activeOrder.id, activeLine.binCode, activeLine.sku),
        )
      : 0;

  const [optimisticInventory, applyStock] = useOptimistic(
    state.inventory,
    (items: InventoryItem[], upd: { id: string; delta: number }) =>
      items.map((i) =>
        i.id === upd.id
          ? { ...i, qtyAvailable: Math.max(0, i.qtyAvailable + upd.delta) }
          : i,
      ),
  );

  const [optimisticDlq, markReplayed] = useOptimistic(
    state.failedOperations,
    (ops: FailedOperation[], id: string) =>
      ops.map((o) => (o.id === id ? { ...o, status: 'replayed' as const } : o)),
  );

  const openDlq = optimisticDlq.filter((f) => f.status === 'open');

  const unsyncedCount = idbQueue.filter(
    (q) => q.status === 'queued' || q.status === 'syncing',
  ).length;

  async function scanCurrentItem(barcodeOverride?: string) {
    if (!activeOrder || !activeLine) return;
    setLaserFlash((n) => n + 1);
    const willCompleteLine = activeEffectivePicked + 1 >= activeLine.qtyRequired;
    await syncEngine.enqueueScan(sandboxId, {
      operationId: uuidv7(),
      orderId: activeOrder.id,
      binCode: activeLine.binCode,
      sku: activeLine.sku,
      barcode: barcodeOverride ?? `BIN:${activeLine.binCode}|SKU:${activeLine.sku}`,
      qty: 1,
      deviceId: 'TSD-01',
      scannedAt: new Date().toISOString(),
    });
    if (selectedBinCode && willCompleteLine) {
      setSelectedBinCode(null);
    }
  }

  useHidBarcodeScanner((barcode) => {
    void scanCurrentItem(barcode);
  });

  const onSpaceScan = useEffectEvent(() => {
    void scanCurrentItem();
  });

  useEffect(() => {
    const onSpace = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'BUTTON' ||
        tag === 'SELECT' ||
        target?.isContentEditable
      ) {
        return;
      }
      e.preventDefault();
      onSpaceScan();
    };
    window.addEventListener('keydown', onSpace);
    return () => window.removeEventListener('keydown', onSpace);
  }, []);

  function restockAndReplay(op: FailedOperation) {
    const bin = optimisticInventory.find(
      (i) => i.binCode === op.binCode && i.sku === op.sku,
    );
    startTransition(async () => {
      if (bin && bin.qtyAvailable < op.qty) {
        applyStock({ id: bin.id, delta: 5 });
        await onAdjustStock(bin.id, 5);
      }
      markReplayed(op.id);
      await onReplayDlq(op.id);
    });
  }

  const allOrdersDone = state.orders.every((o) => o.status === 'completed');

  return (
    <div className="mx-auto flex h-screen max-w-[1380px] flex-col gap-3 overflow-hidden p-3 lg:p-4">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800/90 bg-zinc-900/80 px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <span className="h-2.5 w-2.5 rounded-full bg-amber-400" />
          <span className="text-sm font-bold tracking-tight text-zinc-100">
            Warehouse Scanner
          </span>
          <span className="hidden text-xs text-zinc-500 sm:inline">
            Offline-First Sync &amp; PostgreSQL Locks
          </span>
        </div>

        <div className="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-1 text-xs">
          {(
            [
              { id: 'online', label: 'Wi-Fi Online', dot: 'bg-emerald-400' },
              { id: 'offline', label: 'Offline', dot: 'bg-rose-400' },
              { id: 'ack_drop', label: 'Flaky Wi-Fi (Drop Ack)', dot: 'bg-amber-400' },
            ] as const
          ).map((m) => (
            <button
              key={m.id}
              type="button"
              data-testid={`chaos-${m.id}`}
              onClick={() => setChaosMode(m.id)}
              className={`flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1 font-medium transition ${
                chaosMode === m.id
                  ? 'bg-zinc-800 text-zinc-100 shadow-sm'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <span className={`h-2 w-2 rounded-full ${m.dot}`} />
              {m.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="reset-sandbox-btn"
            onClick={() => {
              setSelectedBinCode(null);
              void onReset();
            }}
            className="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
          >
            Reset
          </button>
          <div className="flex rounded-lg border border-zinc-700/80 bg-zinc-950 p-0.5 text-[11px]">
            <span className="rounded-md bg-amber-400 px-2.5 py-1 font-bold text-zinc-950">
              Simple
            </span>
            <button
              type="button"
              data-testid="ui-detailed-btn"
              onClick={onSwitchToDetailed}
              className="cursor-pointer rounded-md px-2.5 py-1 font-medium text-zinc-400 hover:text-zinc-200"
            >
              Detailed
            </button>
          </div>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-12">
        <section className="flex flex-col justify-between rounded-2xl border border-zinc-800 bg-zinc-900/90 p-5 lg:col-span-4">
          <div>
            <div className="mb-4 flex items-center justify-between">
              <span className="font-mono text-xs font-semibold uppercase tracking-wider text-zinc-400">
                1. Handheld Terminal
              </span>
              <span
                className={`rounded-full px-2.5 py-0.5 font-mono text-[11px] font-semibold ${
                  chaosMode === 'online'
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : chaosMode === 'offline'
                      ? 'bg-rose-500/20 text-rose-300'
                      : 'bg-amber-500/20 text-amber-200'
                }`}
              >
                {chaosMode === 'online'
                  ? 'Online'
                  : chaosMode === 'offline'
                    ? `Offline (${unsyncedCount} queued)`
                    : 'Drop HTTP Ack'}
              </span>
            </div>

            {allOrdersDone ? (
              <div
                data-testid="all-waves-done"
                className="my-6 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-6 text-center"
              >
                <div className="text-base font-bold text-emerald-300">
                  All Waves Picked
                </div>
                <p className="mt-1 text-xs text-zinc-400">
                  Click Reset in the top bar to run another scenario.
                </p>
              </div>
            ) : activeOrder && activeLine ? (
              <div className="relative overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 p-5">
                {laserFlash > 0 && (
                  <div
                    key={laserFlash}
                    className="animate-laser pointer-events-none absolute inset-x-0 top-3 h-0.5 bg-rose-500 shadow-[0_0_12px_2px_rgba(244,63,94,0.85)]"
                  />
                )}
                <div className="flex items-start justify-between">
                  <div>
                    <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                      Go to Bin
                    </div>
                    <div
                      data-testid="active-bin-code"
                      className="mt-0.5 font-mono text-4xl font-extrabold tracking-tight text-amber-400"
                    >
                      {activeLine.binCode}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                      Wave {activeOrder.waveCode}
                    </div>
                    <div className="mt-1 font-mono text-2xl font-bold text-zinc-100 tabular-nums">
                      {activeEffectivePicked}
                      <span className="text-base text-zinc-500">
                        /{activeLine.qtyRequired}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="mt-4 border-t border-zinc-800/80 pt-3">
                  <div className="text-base font-semibold text-zinc-100">
                    {activeLine.title}
                  </div>
                  <div className="mt-0.5 font-mono text-xs text-zinc-500">
                    {activeLine.sku}
                  </div>
                </div>
              </div>
            ) : null}

            <button
              type="button"
              data-testid="scan-trigger-btn"
              disabled={allOrdersDone}
              onClick={() => void scanCurrentItem()}
              className="mt-4 flex min-h-14 w-full cursor-pointer items-center justify-center gap-2.5 rounded-xl bg-amber-400 px-5 py-3.5 text-base font-bold text-zinc-950 shadow-lg shadow-amber-500/10 transition hover:bg-amber-300 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span>Scan Barcode</span>
              <kbd className="rounded bg-zinc-950/15 px-2 py-0.5 font-mono text-xs font-semibold">
                Space
              </kbd>
            </button>
          </div>

          <div className="mt-4 border-t border-zinc-800/80 pt-3">
            <div className="mb-2 text-[11px] font-medium text-zinc-500">
              Simulate Warehouse Edge Cases
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                data-testid="rival-picker-btn"
                onClick={() => void onRivalPicker()}
                className="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-medium text-zinc-300 transition hover:border-rose-500/40 hover:text-rose-200"
              >
                Zero Bin A-04-2
              </button>
              <button
                type="button"
                data-testid="race-5x-btn"
                onClick={() => void onParallelRace()}
                className="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-medium text-zinc-300 transition hover:border-amber-400/40 hover:text-amber-200"
              >
                Fire 5× Race Test
              </button>
            </div>
          </div>
        </section>

        <div className="flex min-h-0 flex-col gap-3 lg:col-span-8">
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900/75 p-4">
            <div className="mb-3 flex items-center justify-between">
              <span className="font-mono text-xs font-semibold uppercase tracking-wider text-zinc-400">
                2. Live Warehouse Stock (Server · PostgreSQL 18)
              </span>
              <span className="flex items-center gap-1.5 font-mono text-[11px] text-emerald-400">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    sseConnected ? 'bg-emerald-400' : 'bg-zinc-500'
                  }`}
                />
                {sseConnected ? 'SSE Connected' : 'Reconnecting'}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {optimisticInventory.map((item) => {
                const isTarget = activeLine?.binCode === item.binCode;
                return (
                  <div
                    key={item.id}
                    data-testid={`select-bin-${item.binCode}`}
                    onClick={() => setSelectedBinCode(item.binCode)}
                    className={`flex cursor-pointer items-center justify-between rounded-xl border px-3.5 py-2.5 transition ${
                      isTarget
                        ? 'border-amber-400/60 bg-zinc-950 ring-1 ring-amber-400/20'
                        : 'border-zinc-800/80 bg-zinc-950/60 hover:border-zinc-600 hover:bg-zinc-950'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedBinCode(item.binCode);
                      }}
                      className="min-w-0 flex-1 cursor-pointer text-left"
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-bold text-zinc-100">
                          {item.binCode}
                        </span>
                        <span className="font-mono text-[11px] text-zinc-500">
                          {item.sku}
                        </span>
                      </div>
                      <div className="truncate text-xs text-zinc-400">{item.title}</div>
                    </button>
                    <div className="ml-3 text-right">
                      <div
                        data-testid={`bin-qty-${item.binCode}`}
                        className={`font-mono text-xl font-extrabold tabular-nums ${
                          item.qtyAvailable === 0 ? 'text-rose-400' : 'text-emerald-400'
                        }`}
                      >
                        {item.qtyAvailable}
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          startTransition(async () => {
                            applyStock({ id: item.id, delta: 5 });
                            await onAdjustStock(item.id, 5);
                          });
                        }}
                        className="cursor-pointer font-mono text-[10px] text-zinc-400 hover:text-zinc-200"
                      >
                        +5 stock
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {openDlq.length > 0 && (
              <div className="mt-3 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-bold text-rose-200">
                    Sync Conflict Caught in DLQ ({openDlq.length}) — Queue Not Blocked
                  </span>
                </div>
                <div className="space-y-1.5">
                  {openDlq.slice(0, 3).map((op) => (
                    <div
                      key={op.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-950/80 px-3 py-2 text-xs"
                    >
                      <span className="font-mono text-zinc-300">
                        <strong className="text-rose-300">{op.errorCode}</strong> ·{' '}
                        {op.binCode} ({op.sku})
                      </span>
                      {op.errorCode === 'INSUFFICIENT_STOCK' ? (
                        <button
                          type="button"
                          data-testid={`dlq-restock-replay-${op.id}`}
                          onClick={() => restockAndReplay(op)}
                          className="cursor-pointer rounded-md bg-amber-400 px-2.5 py-1 font-mono text-[11px] font-bold text-zinc-950 hover:bg-amber-300"
                        >
                          +5 Restock &amp; Replay
                        </button>
                      ) : (
                        <span className="font-mono text-[11px] text-zinc-500">
                          Duplicate / Overpick Ignored
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2">
            <section className="flex min-h-0 flex-col rounded-2xl border border-zinc-800 bg-zinc-900/75 p-4">
              <div className="mb-2.5 flex items-center justify-between">
                  <span className="font-mono text-xs font-semibold uppercase tracking-wider text-zinc-400">
                    3. Browser IndexedDB (Dexie)
                  </span>
                <button
                  type="button"
                  data-testid="reload-page-btn"
                  onClick={() => window.location.reload()}
                  className="cursor-pointer rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-300 hover:border-zinc-700"
                >
                  Reload Page
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-auto">
                {idbQueue.length === 0 ? (
                  <div className="flex h-full items-center justify-center text-center text-xs text-zinc-500">
                    Switch to Offline above and press Scan to watch local persistence.
                  </div>
                ) : (
                  <ul data-testid="idb-queue-list" className="space-y-1.5 font-mono text-xs">
                    {idbQueue.map((row) => (
                      <li
                        key={row.operationId}
                        className="flex items-center justify-between rounded-lg border border-zinc-800/70 bg-zinc-950/70 px-3 py-1.5"
                      >
                        <span className="text-zinc-300">
                          {row.binCode} · {row.sku}
                        </span>
                        <span
                          className={
                            row.status === 'synced'
                              ? 'text-emerald-400'
                              : row.status === 'conflict_dlq'
                                ? 'text-rose-400'
                                : 'text-amber-300'
                          }
                        >
                          {row.idempotentReplay ? 'synced (dedup)' : row.status}
                          {row.attempts > 1 ? ` · try #${row.attempts}` : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            <section className="flex min-h-0 flex-col rounded-2xl border border-zinc-800 bg-zinc-900/75 p-4">
              <div className="mb-2.5 flex items-center justify-between">
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  4. PostgreSQL 18 Row Locks
                </span>
                <span className="font-mono text-[11px] text-zinc-500">
                  SELECT … FOR UPDATE
                </span>
              </div>

              <div className="min-h-0 flex-1 overflow-auto">
                {sqlTraces.length === 0 ? (
                  <div className="flex h-full items-center justify-center text-center text-xs text-zinc-500">
                    Every server transaction &amp; row-lock timing streams here live.
                  </div>
                ) : (
                  <ul data-testid="sql-trace-list" className="space-y-1.5 font-mono text-xs">
                    {sqlTraces.map((t) => {
                      const badge = TRACE_BADGE[t.outcome];
                      return (
                        <li
                          key={t.id}
                          data-testid={`sql-trace-${t.outcome}`}
                          className="flex items-center justify-between rounded-lg border border-zinc-800/70 bg-zinc-950/70 px-3 py-1.5"
                        >
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-bold ${badge.cls}`}
                          >
                            {badge.text}
                          </span>
                          <span className="text-[11px] text-zinc-300 tabular-nums">
                            {t.prevQty !== null && t.nextQty !== null
                              ? `qty ${t.prevQty}→${t.nextQty} · `
                              : ''}
                            {t.txDurationMs}ms
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
