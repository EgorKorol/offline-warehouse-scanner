import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ChaosMode,
  SandboxState,
  SqlTraceEvent,
  SseEvent,
} from '@warehouse/shared';
import { uuidv7 } from '@warehouse/shared/uuid';
import {
  startTransition,
  useEffect,
  useEffectEvent,
  useState,
  useSyncExternalStore,
  ViewTransition,
} from 'react';
import { getChaosMode, setChaosMode, subscribeChaosMode } from './chaos.js';
import { CleanLabView } from './CleanLabView.js';
import { scannerDb } from './db.js';
import { InspectorDock } from './InspectorDock.js';
import { OpsPane } from './OpsPane.js';
import { ScannerPane } from './ScannerPane.js';
import { syncEngine } from './sync.js';

type ViewMode = 'split' | 'scanner' | 'ops';

type UiDensity = 'simple' | 'detailed';

function resolveInitialUrlState(): {
  sandboxId: string;
  view: ViewMode;
  ui: UiDensity;
} {
  const params = new URLSearchParams(window.location.search);
  let sandboxId = params.get('sandbox') ?? sessionStorage.getItem('wh_sandbox_id') ?? '';
  if (!/^[a-zA-Z0-9_-]{3,48}$/.test(sandboxId)) {
    sandboxId = `sbx_${uuidv7().slice(-8)}`;
  }
  sessionStorage.setItem('wh_sandbox_id', sandboxId);

  const rawView = params.get('view');
  const view: ViewMode =
    rawView === 'scanner' || rawView === 'ops' ? rawView : 'split';
  const ui: UiDensity = params.get('ui') === 'detailed' ? 'detailed' : 'simple';

  params.set('sandbox', sandboxId);
  params.set('view', view);
  params.set('ui', ui);
  window.history.replaceState(null, '', `?${params.toString()}`);

  return { sandboxId, view, ui };
}

function sandboxQueryOptions(sandboxId: string) {
  return queryOptions({
    queryKey: ['sandbox-state', sandboxId] as const,
    queryFn: async ({ signal }): Promise<SandboxState> => {
      const res = await fetch('/api/state', {
        headers: { 'X-Sandbox-Id': sandboxId },
        signal,
      });
      if (!res.ok) throw new Error(`State fetch failed: ${res.status}`);
      return (await res.json()) as SandboxState;
    },
  });
}

export function App() {
  const [{ sandboxId, view, ui: uiDensity }, setUrlState] =
    useState(resolveInitialUrlState);
  const [sseConnected, setSseConnected] = useState(false);
  const [sqlTraces, setSqlTraces] = useState<SqlTraceEvent[]>([]);
  const [copiedLink, setCopiedLink] = useState(false);

  const chaosMode = useSyncExternalStore(
    subscribeChaosMode,
    getChaosMode,
    (): ChaosMode => 'online',
  );

  const queryClient = useQueryClient();

  const { data: state } = useQuery(sandboxQueryOptions(sandboxId));

  useEffect(() => {
    const onPopState = () => {
      setUrlState(resolveInitialUrlState());
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, []);

  useEffect(() => syncEngine.bindLifecycle(sandboxId), [sandboxId]);

  const onSseMessage = useEffectEvent((event: SseEvent) => {
    if (event.type === 'state.updated') {
      queryClient.setQueryData(sandboxQueryOptions(sandboxId).queryKey, event.state);
    } else {
      setSqlTraces((prev) => [event.trace, ...prev].slice(0, 25));
    }
  });

  useEffect(() => {
    const source = new EventSource(
      `/api/stream?sandboxId=${encodeURIComponent(sandboxId)}`,
    );
    source.onopen = () => setSseConnected(true);
    source.onerror = () => setSseConnected(false);
    source.onmessage = (msg) => {
      if (typeof msg.data !== 'string') return;
      try {
        const parsed = JSON.parse(msg.data) as SseEvent;
        onSseMessage(parsed);
      } catch {}
    };
    return () => {
      source.close();
      setSseConnected(false);
    };
  }, [sandboxId]);

  function switchUiDensity(nextUi: UiDensity) {
    startTransition(() => {
      const params = new URLSearchParams(window.location.search);
      params.set('ui', nextUi);
      window.history.replaceState(null, '', `?${params.toString()}`);
      setUrlState((prev) => ({ ...prev, ui: nextUi }));
    });
  }

  function switchView(nextView: ViewMode) {
    startTransition(() => {
      const params = new URLSearchParams(window.location.search);
      params.set('view', nextView);
      window.history.replaceState(null, '', `?${params.toString()}`);
      setUrlState((prev) => ({ ...prev, view: nextView }));
    });
  }

  async function adjustStock(itemId: string, delta: number) {
    const res = await fetch(`/api/inventory/${itemId}/adjust`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Sandbox-Id': sandboxId,
      },
      body: JSON.stringify({ delta }),
    });
    if (res.ok) {
      const next = (await res.json()) as SandboxState;
      queryClient.setQueryData(sandboxQueryOptions(sandboxId).queryKey, next);
    }
  }

  async function replayDlq(failedOpId: string) {
    await fetch(`/api/failed-operations/${failedOpId}/replay`, {
      method: 'POST',
      headers: { 'X-Sandbox-Id': sandboxId },
    });
  }

  async function triggerRivalPicker() {
    const res = await fetch('/api/chaos/rival-pick', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sandbox-Id': sandboxId,
      },
      body: JSON.stringify({ binCode: 'A-04-2' }),
    });
    if (res.ok) {
      const next = (await res.json()) as SandboxState;
      queryClient.setQueryData(sandboxQueryOptions(sandboxId).queryKey, next);
    }
  }

  async function fireConcurrentRace() {
    const wave104 = state?.orders.find((o) => o.waveCode === 'W-104');
    if (!wave104) return;

    await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        fetch('/api/scans', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Sandbox-Id': sandboxId,
          },
          body: JSON.stringify({
            operationId: uuidv7(),
            orderId: wave104.id,
            binCode: 'A-04-2',
            sku: 'LM-88412',
            barcode: 'BIN:A-04-2|SKU:LM-88412',
            qty: 1,
            deviceId: `RACE-TSD-0${idx + 1}`,
            scannedAt: new Date().toISOString(),
          }),
        }),
      ),
    );
  }

  async function handleResetSandbox() {
    setChaosMode('online');
    await scannerDb.mutationQueue.where('sandboxId').equals(sandboxId).delete();
    setSqlTraces([]);
    const res = await fetch('/api/sandbox/reset', {
      method: 'POST',
      headers: { 'X-Sandbox-Id': sandboxId },
    });
    if (res.ok) {
      const next = (await res.json()) as SandboxState;
      queryClient.setQueryData(sandboxQueryOptions(sandboxId).queryKey, next);
    }
  }

  if (uiDensity === 'simple' && state) {
    return (
      <ViewTransition>
        <CleanLabView
          sandboxId={sandboxId}
          state={state}
          chaosMode={chaosMode}
          sseConnected={sseConnected}
          sqlTraces={sqlTraces}
          onAdjustStock={adjustStock}
          onReplayDlq={replayDlq}
          onRivalPicker={triggerRivalPicker}
          onParallelRace={fireConcurrentRace}
          onReset={handleResetSandbox}
          onSwitchToDetailed={() => switchUiDensity('detailed')}
        />
      </ViewTransition>
    );
  }

  return (
    <div className="mx-auto flex min-h-screen max-w-[1520px] flex-col gap-2 p-2.5 lg:px-4 lg:py-2.5">
      <header className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/90 px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-sm bg-amber-400" />
            <span className="font-mono text-xs font-extrabold tracking-wider text-zinc-100">
              WAREHOUSE SYNC LAB
            </span>
          </div>

          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(window.location.href);
              setCopiedLink(true);
              setTimeout(() => setCopiedLink(false), 1500);
            }}
            title="Copy shared sandbox link (open on phone to scan remotely)"
            className="cursor-pointer rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
          >
            {copiedLink ? 'Copied URL!' : `sandbox: ${sandboxId}`}
          </button>

          <div className="flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 text-[11px]">
            {(['split', 'scanner', 'ops'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => switchView(m)}
                className={`cursor-pointer rounded-md px-2.5 py-1 font-medium capitalize transition ${
                  view === m
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {m === 'split' ? 'Split Lab' : m}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Scanner Network Chaos Mode"
            className="flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5 font-mono text-[11px]"
          >
            {(
              [
                { id: 'online', label: 'Online' },
                { id: 'offline', label: 'Dead-Zone Offline' },
                { id: 'ack_drop', label: 'Flaky Wi-Fi (Ack Drop)' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                data-testid={`chaos-${opt.id}`}
                onClick={() => setChaosMode(opt.id)}
                className={`cursor-pointer rounded-md px-2.5 py-1 font-semibold transition ${
                  chaosMode === opt.id
                    ? opt.id === 'online'
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : opt.id === 'offline'
                        ? 'bg-rose-500/25 text-rose-200'
                        : 'bg-amber-500/25 text-amber-200'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            data-testid="rival-picker-btn"
            onClick={() => void triggerRivalPicker()}
            className="cursor-pointer rounded-lg border border-zinc-700 bg-zinc-800/80 px-2.5 py-1.5 font-mono text-[11px] font-medium text-zinc-200 transition hover:border-rose-500/50 hover:text-rose-200"
          >
            Rival Picker (Zero A-04-2)
          </button>

          <button
            type="button"
            data-testid="race-5x-btn"
            onClick={() => void fireConcurrentRace()}
            className="cursor-pointer rounded-lg border border-zinc-700 bg-zinc-800/80 px-2.5 py-1.5 font-mono text-[11px] font-medium text-zinc-200 transition hover:border-amber-400/50 hover:text-amber-200"
          >
            5x Parallel Race
          </button>

          <button
            type="button"
            data-testid="reset-sandbox-btn"
            onClick={() => void handleResetSandbox()}
            className="cursor-pointer rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-zinc-300 transition hover:bg-zinc-800"
          >
            Reset Demo
          </button>

          <div className="flex rounded-lg border border-zinc-700/80 bg-zinc-950 p-0.5 text-[11px]">
            <button
              type="button"
              data-testid="ui-simple-btn"
              onClick={() => switchUiDensity('simple')}
              className="cursor-pointer rounded-md px-2.5 py-1 font-medium text-zinc-400 hover:text-zinc-200"
            >
              Simple
            </button>
            <span className="rounded-md bg-amber-400 px-2.5 py-1 font-bold text-zinc-950">
              Detailed
            </span>
          </div>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-3 py-1 text-[11px] text-zinc-400">
        <span className="font-mono text-[11px] font-semibold text-amber-400">
          30s TRY IT:
        </span>
        <span>
          1) Click <strong className="text-zinc-200">Dead-Zone Offline</strong> &amp; pull{' '}
          <strong className="text-zinc-200">Trigger Laser Scan</strong> 2×
        </span>
        <span className="text-zinc-700">·</span>
        <span>
          2) Click <strong className="text-zinc-200">Rival Picker</strong> to drain server
          stock while offline
        </span>
        <span className="text-zinc-700">·</span>
        <span>
          3) Switch back to <strong className="text-zinc-200">Online</strong> ➔ inspect{' '}
          <strong className="text-zinc-200">DLQ Replay</strong> &amp;{' '}
          <strong className="text-zinc-200">SQL Row Locks</strong> below
        </span>
      </div>

      {state ? (
        <ViewTransition>
          <main className="flex flex-col gap-2.5 lg:flex-row">
            {(view === 'split' || view === 'scanner') && (
              <ScannerPane
                sandboxId={sandboxId}
                orders={state.orders}
                chaosMode={chaosMode}
              />
            )}
            {(view === 'split' || view === 'ops') && (
              <OpsPane
                state={state}
                sseConnected={sseConnected}
                onAdjustStock={adjustStock}
                onReplayDlq={replayDlq}
              />
            )}
          </main>
        </ViewTransition>
      ) : (
        <div className="flex flex-1 items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/40 p-12 font-mono text-xs text-zinc-400">
          Initializing isolated PostgreSQL 18 warehouse sandbox…
        </div>
      )}

      <InspectorDock sandboxId={sandboxId} sqlTraces={sqlTraces} />
    </div>
  );
}
