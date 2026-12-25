import 'fake-indexeddb/auto';
import { uuidv7 } from '@warehouse/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { setChaosMode } from './chaos.js';
import { createScannerDb } from './db.js';
import { SyncEngine } from './sync.js';
import { createHidBurstDetector } from './useHidScanner.js';

describe('SyncEngine (Dexie 4 offline queue & Head-of-Line guard)', () => {
  beforeEach(() => {
    setChaosMode('online');
  });

  function sampleScan(sku = 'LM-88412', binCode = 'A-04-2') {
    return {
      operationId: uuidv7(),
      orderId: '550e8400-e29b-41d4-a716-446655440000',
      binCode,
      sku,
      barcode: `BIN:${binCode}|SKU:${sku}`,
      qty: 1,
      deviceId: 'tsd-01',
      scannedAt: new Date().toISOString(),
    };
  }

  it('queues scans while offline and flushes strictly FIFO on reconnect', async () => {
    const db = createScannerDb(`test_fifo_${uuidv7()}`);
    const delivered: string[] = [];

    const engine = new SyncEngine({
      db,
      baseBackoffMs: 15,
      transport: (_url, init) => {
        const rawBody = typeof init.body === 'string' ? init.body : '';
        const body = JSON.parse(rawBody) as { operationId: string };
        delivered.push(body.operationId);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              idempotentReplay: false,
              scanEvent: {
                ...body,
                id: uuidv7(),
                syncedAt: new Date().toISOString(),
              },
              orderStatus: 'picking',
              qtyAvailable: 1,
            }),
            { status: 200 },
          ),
        );
      },
    });

    setChaosMode('offline');
    const first = sampleScan('LM-88412', 'A-04-2');
    const second = sampleScan('LM-30910', 'B-01-1');
    await engine.enqueueScan('sbx_1', first);
    await engine.enqueueScan('sbx_1', second);

    expect(delivered).toHaveLength(0);
    const queued = await db.mutationQueue.toArray();
    expect(queued.map((q) => q.status)).toEqual(['queued', 'queued']);

    setChaosMode('online');
    await engine.flush('sbx_1');

    expect(delivered).toEqual([first.operationId, second.operationId]);
    const after = await db.mutationQueue.toArray();
    expect(after.map((q) => q.status)).toEqual(['synced', 'synced']);
  });

  it('retries transient 504 Ack-Drop with identical operationId and records idempotentReplay', async () => {
    const db = createScannerDb(`test_ack_${uuidv7()}`);
    const seenAttempts: Array<{ opId: string; attempt: number }> = [];

    const engine = new SyncEngine({
      db,
      baseBackoffMs: 10,
      transport: (_url, init, attempt) => {
        const rawBody = typeof init.body === 'string' ? init.body : '';
        const body = JSON.parse(rawBody) as { operationId: string };
        seenAttempts.push({ opId: body.operationId, attempt });
        if (attempt === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ ok: false, message: 'Ack lost', retryable: true }),
              { status: 504 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              idempotentReplay: true,
              scanEvent: {
                ...body,
                id: uuidv7(),
                syncedAt: new Date().toISOString(),
              },
              orderStatus: 'picking',
              qtyAvailable: 1,
            }),
            { status: 200 },
          ),
        );
      },
    });

    const scan = sampleScan();
    await engine.enqueueScan('sbx_ack', scan);
    await new Promise((r) => setTimeout(r, 140));

    expect(seenAttempts).toEqual([
      { opId: scan.operationId, attempt: 1 },
      { opId: scan.operationId, attempt: 2 },
    ]);
    const [stored] = await db.mutationQueue.toArray();
    expect(stored?.status).toBe('synced');
    expect(stored?.idempotentReplay).toBe(true);
  });

  it('prevents Head-of-Line blocking when first item hits 409 business conflict', async () => {
    const db = createScannerDb(`test_hol_${uuidv7()}`);

    const engine = new SyncEngine({
      db,
      transport: (_url, init) => {
        const rawBody = typeof init.body === 'string' ? init.body : '';
        const body = JSON.parse(rawBody) as { sku: string; operationId: string };
        if (body.sku === 'LM-88412') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                ok: false,
                code: 'INSUFFICIENT_STOCK',
                message: '0 available',
                retryable: false,
                failedOperation: {
                  id: uuidv7(),
                  operationId: body.operationId,
                  orderId: '550e8400-e29b-41d4-a716-446655440000',
                  sku: body.sku,
                  binCode: 'A-04-2',
                  qty: 1,
                  errorCode: 'INSUFFICIENT_STOCK',
                  errorMessage: '0 available',
                  status: 'open',
                  createdAt: new Date().toISOString(),
                  resolvedAt: null,
                },
              }),
              { status: 409 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              idempotentReplay: false,
              scanEvent: {
                ...body,
                id: uuidv7(),
                syncedAt: new Date().toISOString(),
              },
              orderStatus: 'picking',
              qtyAvailable: 4,
            }),
            { status: 200 },
          ),
        );
      },
    });

    setChaosMode('offline');
    await engine.enqueueScan('sbx_hol', sampleScan('LM-88412', 'A-04-2'));
    await engine.enqueueScan('sbx_hol', sampleScan('LM-30910', 'B-01-1'));

    setChaosMode('online');
    await engine.flush('sbx_hol');

    const rows = await db.mutationQueue.orderBy('localSeq').toArray();
    expect(rows.map((r) => r.status)).toEqual(['conflict_dlq', 'synced']);
  });

  it('recovers orphaned syncing WAL mutations after mid-flight tab crash', async () => {
    const db = createScannerDb(`test_crash_${uuidv7()}`);
    const delivered: string[] = [];
    const scan = sampleScan('LM-88412', 'A-04-2');

    await db.mutationQueue.add({
      ...scan,
      sandboxId: 'sbx_crash',
      status: 'syncing',
      attempts: 1,
      nextRetryAt: null,
      lastError: null,
      idempotentReplay: false,
    });

    const engine = new SyncEngine({
      db,
      transport: (_url, init) => {
        const rawBody = typeof init.body === 'string' ? init.body : '';
        const body = JSON.parse(rawBody) as { operationId: string };
        delivered.push(body.operationId);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              idempotentReplay: true,
              scanEvent: {
                ...body,
                id: uuidv7(),
                syncedAt: new Date().toISOString(),
              },
              orderStatus: 'picking',
              qtyAvailable: 1,
            }),
            { status: 200 },
          ),
        );
      },
    });

    await engine.flush('sbx_crash');

    expect(delivered).toEqual([scan.operationId]);
    const [stored] = await db.mutationQueue.toArray();
    expect(stored?.status).toBe('synced');
    expect(stored?.idempotentReplay).toBe(true);
  });
});

describe('HID hardware barcode burst detector', () => {
  it('captures rapid <35ms scanner bursts and ignores slow human typing', () => {
    const captured: string[] = [];
    const feed = createHidBurstDetector((code) => captured.push(code));

    let t = 1_000;
    for (const ch of 'HUMAN-TYPING') {
      feed(ch, (t += 120), true);
    }
    feed('Enter', (t += 120), true);
    expect(captured).toHaveLength(0);

    for (const ch of 'BIN:A-04-2|SKU:LM-88412') {
      feed(ch, (t += 8), false);
    }
    feed('Enter', t + 8, false);
    expect(captured).toEqual(['BIN:A-04-2|SKU:LM-88412']);
  });
});
