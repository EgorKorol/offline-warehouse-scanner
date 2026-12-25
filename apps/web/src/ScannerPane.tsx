import type { ChaosMode, Order, OrderLine } from '@warehouse/shared';
import { uuidv7 } from '@warehouse/shared/uuid';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useEffectEvent, useState } from 'react';
import { scannerDb } from './db.js';
import { syncEngine } from './sync.js';
import { emitSyntheticHidBurst, useHidBarcodeScanner } from './useHidScanner.js';

interface ScannerPaneProps {
  sandboxId: string;
  orders: Order[];
  chaosMode: ChaosMode;
}

const LINK_BADGE: Record<ChaosMode, { label: string; dot: string; ring: string }> = {
  online: {
    label: 'WIFI OK · 18ms',
    dot: 'bg-emerald-400',
    ring: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  },
  offline: {
    label: 'DEAD ZONE · OFFLINE',
    dot: 'bg-rose-400 animate-pulse',
    ring: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
  },
  ack_drop: {
    label: 'FLAKY WIFI · ACK DROP',
    dot: 'bg-amber-400 animate-pulse',
    ring: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
  },
};

export function ScannerPane({ sandboxId, orders, chaosMode }: ScannerPaneProps) {
  const [selectedOrderId, setSelectedOrderId] = useState<string>('');
  const [selectedLineId, setSelectedLineId] = useState<string>('');
  const [laserSweepKey, setLaserSweepKey] = useState(0);
  const [lastToast, setLastToast] = useState<string | null>(null);

  const queueItems =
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
    queueItems.filter(
      (q) =>
        q.orderId === orderId &&
        q.binCode === binCode &&
        q.sku === sku &&
        (q.status === 'queued' || q.status === 'syncing'),
    ).length;

  const activeOrder =
    orders.find((o) => o.id === selectedOrderId) ??
    orders.find((o) =>
      o.lines.some(
        (l) => l.qtyPicked + pendingByLine(o.id, l.binCode, l.sku) < l.qtyRequired,
      ),
    ) ??
    orders.find((o) => o.status !== 'completed') ??
    orders[0];

  const activeLine: OrderLine | undefined =
    activeOrder?.lines.find((l) => l.id === selectedLineId) ??
    activeOrder?.lines.find(
      (l) =>
        l.qtyPicked + pendingByLine(activeOrder.id, l.binCode, l.sku) < l.qtyRequired,
    ) ??
    activeOrder?.lines[0];

  const activeEffectivePicked =
    activeOrder && activeLine
      ? Math.min(
          activeLine.qtyRequired,
          activeLine.qtyPicked +
            pendingByLine(activeOrder.id, activeLine.binCode, activeLine.sku),
        )
      : 0;

  const pendingCount = queueItems.filter(
    (q) => q.status === 'queued' || q.status === 'syncing',
  ).length;

  async function fireScan(barcodeOverride?: string) {
    if (!activeOrder || !activeLine) return;
    const barcode =
      barcodeOverride ?? `BIN:${activeLine.binCode}|SKU:${activeLine.sku}`;
    setLaserSweepKey((k) => k + 1);
    setLastToast(barcode);

    await syncEngine.enqueueScan(sandboxId, {
      operationId: uuidv7(),
      orderId: activeOrder.id,
      binCode: activeLine.binCode,
      sku: activeLine.sku,
      barcode,
      qty: 1,
      deviceId: 'ZEBRA-TC52-01',
      scannedAt: new Date().toISOString(),
    });
  }

  useHidBarcodeScanner((scannedBarcode) => {
    void fireScan(scannedBarcode);
  });

  const onSpaceScan = useEffectEvent(() => {
    void fireScan();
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

  const linkMeta = LINK_BADGE[chaosMode];

  return (
    <section
      aria-label="Handheld Scanner Terminal"
      className="flex w-full max-w-[400px] shrink-0 flex-col rounded-xl border-2 border-zinc-800 bg-zinc-900/95 p-3 shadow-2xl"
    >
      <div className="mb-2 flex items-center justify-between border-b border-zinc-800 pb-2">
        <div className="flex items-center gap-2">
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] font-semibold tracking-wider text-zinc-300">
            TC52 · TSD-01
          </span>
          {pendingCount > 0 && (
            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-300 tabular-nums">
              {pendingCount} QUEUED
            </span>
          )}
        </div>
        <div
          className={`flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium ${linkMeta.ring}`}
        >
          <span className={`h-2 w-2 rounded-full ${linkMeta.dot}`} />
          {linkMeta.label}
        </div>
      </div>

      <div className="mb-3 flex gap-1.5">
        {orders.map((order) => {
          const picked = order.lines.reduce((acc, l) => acc + l.qtyPicked, 0);
          const req = order.lines.reduce((acc, l) => acc + l.qtyRequired, 0);
          const selected = activeOrder?.id === order.id;
          return (
            <button
              key={order.id}
              type="button"
              onClick={() => {
                setSelectedOrderId(order.id);
                setSelectedLineId('');
              }}
              className={`flex flex-1 items-center justify-between rounded-lg border px-2.5 py-2 text-left transition ${
                selected
                  ? 'border-amber-400/70 bg-amber-400/10 text-zinc-100'
                  : 'border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700'
              }`}
            >
              <div>
                <div className="font-mono text-xs font-bold">{order.waveCode}</div>
                <div className="text-[11px] capitalize text-zinc-400">
                  {order.status}
                </div>
              </div>
              <span className="font-mono text-xs font-semibold tabular-nums">
                {picked}/{req}
              </span>
            </button>
          );
        })}
      </div>

      {activeOrder && activeLine ? (
        <div className="relative mb-3 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 p-3.5">
          {laserSweepKey > 0 && (
            <div
              key={laserSweepKey}
              className="animate-laser pointer-events-none absolute inset-x-0 top-2 h-0.5 bg-rose-500 shadow-[0_0_12px_2px_rgba(244,63,94,0.85)]"
            />
          )}

          <div className="mb-2 flex items-baseline justify-between">
            <div>
              <span className="text-[10px] font-semibold uppercase tracking-widest text-zinc-500">
                Target Bin
              </span>
              <div className="font-mono text-2xl font-bold tracking-tight text-amber-400">
                {activeLine.binCode}
              </div>
            </div>
            <div className="text-right">
              <span className="text-[10px] font-semibold uppercase tracking-widest text-zinc-500">
                Line Progress
              </span>
              <div className="font-mono text-xl font-bold text-zinc-100 tabular-nums">
                {activeEffectivePicked}{' '}
                <span className="text-sm text-zinc-500">/ {activeLine.qtyRequired}</span>
              </div>
            </div>
          </div>

          <div className="mb-2.5">
            <div className="text-sm font-semibold text-zinc-100">{activeLine.title}</div>
            <div className="font-mono text-xs text-zinc-400">
              SKU: {activeLine.sku} · GS1: BIN:{activeLine.binCode}|SKU:{activeLine.sku}
            </div>
          </div>

          <div className="flex gap-1.5">
            {activeOrder.lines.map((line) => {
              const isCurrent = line.id === activeLine.id;
              const lineEffectivePicked = Math.min(
                line.qtyRequired,
                line.qtyPicked + pendingByLine(activeOrder.id, line.binCode, line.sku),
              );
              const done = lineEffectivePicked >= line.qtyRequired;
              return (
                <button
                  key={line.id}
                  type="button"
                  onClick={() => setSelectedLineId(line.id)}
                  className={`flex-1 rounded-md border px-2 py-1 font-mono text-[11px] transition ${
                    isCurrent
                      ? 'border-zinc-500 bg-zinc-800 text-zinc-100'
                      : 'border-zinc-800/90 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {line.binCode} ({lineEffectivePicked}/{line.qtyRequired})
                  {done ? ' ✓' : ''}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <button
        type="button"
        data-testid="scan-trigger-btn"
        onClick={() => void fireScan()}
        className="mb-2 flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-amber-400 px-4 py-2.5 text-sm font-extrabold tracking-wide text-zinc-950 shadow-lg shadow-amber-500/10 transition hover:bg-amber-300 active:scale-[0.99]"
      >
        <span>TRIGGER LASER SCAN</span>
        <kbd className="rounded bg-zinc-950/20 px-1.5 py-0.5 font-mono text-[11px] font-bold">
          Space
        </kbd>
      </button>

      <div className="mb-3 grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => {
            if (!activeLine) return;
            emitSyntheticHidBurst(`BIN:${activeLine.binCode}|SKU:${activeLine.sku}`);
          }}
          className="cursor-pointer rounded-lg border border-zinc-700/80 bg-zinc-800/70 px-2.5 py-2 font-mono text-[11px] font-medium text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800"
        >
          HID Wedge Burst (&lt;8ms)
        </button>
        <button
          type="button"
          onClick={() => void fireScan('BIN:Z-99-9|SKU:UNKNOWN-999')}
          className="cursor-pointer rounded-lg border border-zinc-700/80 bg-zinc-800/70 px-2.5 py-2 font-mono text-[11px] font-medium text-zinc-300 transition hover:border-rose-500/50 hover:text-rose-200"
        >
          Scan Invalid Barcode
        </button>
      </div>

      <div className="flex-1 rounded-xl border border-zinc-800/90 bg-zinc-950/70 p-2.5">
        <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-zinc-400">
          <span>Device Local Log (IndexedDB)</span>
          {lastToast && (
            <span className="truncate font-mono text-[10px] text-zinc-500">
              {lastToast}
            </span>
          )}
        </div>
        {queueItems.length === 0 ? (
          <div className="py-4 text-center text-xs text-zinc-500">
            No local scans yet — pull the yellow trigger above.
          </div>
        ) : (
          <ul className="space-y-1">
            {queueItems.slice(0, 6).map((item) => (
              <li
                key={item.operationId}
                className="flex items-center justify-between rounded-md bg-zinc-900/90 px-2 py-1 font-mono text-[11px]"
              >
                <span className="text-zinc-300">
                  {item.binCode} · {item.sku}
                </span>
                <span
                  className={
                    item.status === 'synced'
                      ? 'text-emerald-400'
                      : item.status === 'conflict_dlq'
                        ? 'text-rose-400'
                        : 'text-amber-300'
                  }
                >
                  {item.idempotentReplay ? 'synced (dedup)' : item.status}
                  {item.attempts > 1 ? ` #${item.attempts}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
