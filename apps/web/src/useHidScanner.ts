import { useEffect, useEffectEvent } from 'react';

// Hardware Zebra/Honeywell HID wedge scanners emit characters at <25ms intervals ending with Enter.
export function createHidBurstDetector(
  onBarcode: (barcode: string) => void,
  maxDeltaMs = 35,
  minLength = 6,
) {
  let buffer = '';
  let lastKeyTime = 0;

  return function feedKey(key: string, timestampMs: number, isInputTarget = false): boolean {
    if (key === 'Enter') {
      const delta = timestampMs - lastKeyTime;
      if (buffer.length >= minLength && delta <= maxDeltaMs * 2) {
        const scanned = buffer;
        buffer = '';
        onBarcode(scanned);
        return true;
      }
      buffer = '';
      return false;
    }

    if (key.length !== 1) return false;

    const delta = timestampMs - lastKeyTime;
    if (buffer.length > 0 && delta > maxDeltaMs) {
      buffer = '';
    }

    if (isInputTarget && buffer.length === 0 && delta > maxDeltaMs) {
      lastKeyTime = timestampMs;
      buffer = key;
      return false;
    }

    buffer += key;
    lastKeyTime = timestampMs;
    return false;
  };
}

export function useHidBarcodeScanner(onBarcode: (barcode: string) => void): void {
  const onScanEvent = useEffectEvent(onBarcode);

  useEffect(() => {
    const feed = createHidBurstDetector((code) => onScanEvent(code));

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      const matched = feed(e.key, performance.now(), isEditable);
      if (matched) {
        e.preventDefault();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
}

export function emitSyntheticHidBurst(barcode: string): void {
  for (const ch of barcode) {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
  }
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}
