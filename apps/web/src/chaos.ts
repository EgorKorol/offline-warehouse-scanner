import type { ChaosMode } from '@warehouse/shared';

const STORAGE_KEY = 'wh_chaos_mode';
const listeners = new Set<() => void>();

function readInitialMode(): ChaosMode {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw === 'online' || raw === 'offline' || raw === 'ack_drop'
      ? raw
      : 'online';
  } catch {
    return 'online';
  }
}

let currentMode: ChaosMode = readInitialMode();

export function getChaosMode(): ChaosMode {
  return currentMode;
}

export function setChaosMode(next: ChaosMode): void {
  if (currentMode === next) return;
  currentMode = next;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, next);
  } catch {
    // Ignore storage quota errors in restricted sandboxes.
  }
  for (const listener of listeners) listener();
}

export function subscribeChaosMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function chaosFetch(
  url: string,
  init: RequestInit,
  attempt: number,
): Promise<Response> {
  const mode = getChaosMode();
  if (
    mode === 'offline' ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  ) {
    throw new TypeError('Dead-zone offline: outbound scanner link disconnected');
  }

  const headers = new Headers(init.headers);
  if (mode === 'ack_drop' && attempt === 1) {
    headers.set('X-Simulate-Ack-Drop', '1');
    await new Promise((r) => setTimeout(r, 280));
  }

  return fetch(url, { ...init, headers });
}
