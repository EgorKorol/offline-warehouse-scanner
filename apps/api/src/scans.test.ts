import http from 'node:http';
import {
  type ApiConflictError,
  type SandboxState,
  type ScanSuccessResponse,
  type SseEvent,
  uuidv7,
} from '@warehouse/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, runMigrations } from './db.js';
import { buildServer } from './server.js';

describe('Fastify 5 + PostgreSQL 18 transactional scan & DLQ core', () => {
  const { db, pool } = createDb();
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeAll(async () => {
    await runMigrations(db);
    app = await buildServer(db);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  async function fetchState(sandboxId: string): Promise<SandboxState> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { 'x-sandbox-id': sandboxId },
    });
    expect(res.statusCode).toBe(200);
    return res.json<SandboxState>();
  }

  it('commits wave scans and deduplicates retries after simulated Ack-Drop', async () => {
    const sandboxId = `sbx_ack_${uuidv7().slice(-8)}`;
    const initial = await fetchState(sandboxId);
    const wave104 = initial.orders.find((o) => o.waveCode === 'W-104');
    expect(wave104).toBeDefined();

    const opId = uuidv7();
    const payload = {
      operationId: opId,
      orderId: wave104?.id ?? '',
      binCode: 'A-04-2',
      sku: 'LM-88412',
      barcode: 'BIN:A-04-2|SKU:LM-88412',
      qty: 1,
      deviceId: 'tsd-01',
      scannedAt: new Date().toISOString(),
    };

    const dropped = await app.inject({
      method: 'POST',
      url: '/api/scans',
      headers: {
        'x-sandbox-id': sandboxId,
        'x-simulate-ack-drop': '1',
      },
      payload,
    });
    expect(dropped.statusCode).toBe(504);

    const retried = await app.inject({
      method: 'POST',
      url: '/api/scans',
      headers: { 'x-sandbox-id': sandboxId },
      payload,
    });
    expect(retried.statusCode).toBe(200);
    const body = retried.json<ScanSuccessResponse>();
    expect(body.idempotentReplay).toBe(true);
    expect(body.qtyAvailable).toBe(1);

    const after = await fetchState(sandboxId);
    expect(after.inventory.find((i) => i.binCode === 'A-04-2')?.qtyAvailable).toBe(1);
    expect(after.recentScans).toHaveLength(1);
  });

  it('serializes 10 concurrent scans via SELECT FOR UPDATE with zero negative stock', async () => {
    const sandboxId = `sbx_lock_${uuidv7().slice(-8)}`;
    const initial = await fetchState(sandboxId);
    const wave104 = initial.orders.find((o) => o.waveCode === 'W-104');
    const drillBin = initial.inventory.find((i) => i.binCode === 'A-04-2');

    // Reduce bin A-04-2 from 2 -> 1 while order W-104 still requires 2, then fire 10 parallel scans.
    await app.inject({
      method: 'PATCH',
      url: `/api/inventory/${drillBin?.id ?? ''}/adjust`,
      headers: { 'x-sandbox-id': sandboxId },
      payload: { delta: -1 },
    });

    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        app.inject({
          method: 'POST',
          url: '/api/scans',
          headers: { 'x-sandbox-id': sandboxId },
          payload: {
            operationId: uuidv7(),
            orderId: wave104?.id ?? '',
            binCode: 'A-04-2',
            sku: 'LM-88412',
            barcode: 'BIN:A-04-2|SKU:LM-88412',
            qty: 1,
            deviceId: `tsd-${idx}`,
            scannedAt: new Date().toISOString(),
          },
        }),
      ),
    );

    const okCount = responses.filter((r) => r.statusCode === 200).length;
    const conflictCount = responses.filter((r) => r.statusCode === 409).length;
    expect(okCount).toBe(1);
    expect(conflictCount).toBe(9);

    const state = await fetchState(sandboxId);
    expect(state.inventory.find((i) => i.binCode === 'A-04-2')?.qtyAvailable).toBe(0);
    expect(state.failedOperations).toHaveLength(9);
    expect(
      state.failedOperations.every((f) => f.errorCode === 'INSUFFICIENT_STOCK'),
    ).toBe(true);
  });

  it('routes rival-picker stock conflicts to DLQ and replays cleanly after restock', async () => {
    const sandboxId = `sbx_dlq_${uuidv7().slice(-8)}`;
    const initial = await fetchState(sandboxId);
    const wave104 = initial.orders.find((o) => o.waveCode === 'W-104');
    const drillBin = initial.inventory.find((i) => i.binCode === 'A-04-2');

    await app.inject({
      method: 'POST',
      url: '/api/chaos/rival-pick',
      headers: { 'x-sandbox-id': sandboxId },
      payload: { binCode: 'A-04-2' },
    });

    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/scans',
      headers: { 'x-sandbox-id': sandboxId },
      payload: {
        operationId: uuidv7(),
        orderId: wave104?.id ?? '',
        binCode: 'A-04-2',
        sku: 'LM-88412',
        barcode: 'BIN:A-04-2|SKU:LM-88412',
        qty: 2,
        deviceId: 'tsd-01',
        scannedAt: new Date().toISOString(),
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    const conflictBody = conflictRes.json<ApiConflictError>();
    expect(conflictBody.code).toBe('INSUFFICIENT_STOCK');

    await app.inject({
      method: 'PATCH',
      url: `/api/inventory/${drillBin?.id ?? ''}/adjust`,
      headers: { 'x-sandbox-id': sandboxId },
      payload: { delta: 5 },
    });

    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/failed-operations/${conflictBody.failedOperation.id}/replay`,
      headers: { 'x-sandbox-id': sandboxId },
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json<ScanSuccessResponse>().qtyAvailable).toBe(3);

    const finalState = await fetchState(sandboxId);
    expect(
      finalState.failedOperations.find(
        (f) => f.id === conflictBody.failedOperation.id,
      )?.status,
    ).toBe('replayed');
  });

  it('streams sql.trace and state.updated events over SSE with X-Accel-Buffering: no', async () => {
    const sandboxId = `sbx_sse_${uuidv7().slice(-8)}`;
    const initial = await fetchState(sandboxId);
    const wave104 = initial.orders.find((o) => o.waveCode === 'W-104');

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const received: SseEvent[] = [];

    await new Promise<void>((resolve, reject) => {
      const req = http.get(`${address}/api/stream?sandboxId=${sandboxId}`, (res) => {
        expect(res.headers['x-accel-buffering']).toBe('no');
        res.setEncoding('utf8');
        let buffer = '';

        res.on('data', (chunk: string) => {
          buffer += chunk;
          if (buffer.includes(': connected') && received.length === 0) {
            void app.inject({
              method: 'POST',
              url: '/api/scans',
              headers: { 'x-sandbox-id': sandboxId },
              payload: {
                operationId: uuidv7(),
                orderId: wave104?.id ?? '',
                binCode: 'B-01-1',
                sku: 'LM-30910',
                barcode: 'BIN:B-01-1|SKU:LM-30910',
                qty: 1,
                deviceId: 'tsd-01',
                scannedAt: new Date().toISOString(),
              },
            });
          }

          const lines = buffer.split('\n\n');
          buffer = lines.pop() ?? '';
          for (const frame of lines) {
            if (frame.startsWith('data: ')) {
              received.push(JSON.parse(frame.slice(6)) as SseEvent);
            }
          }
          if (received.length >= 2) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
    });

    expect(received.some((e) => e.type === 'sql.trace')).toBe(true);
    expect(received.some((e) => e.type === 'state.updated')).toBe(true);
  });

  it('deduplicates 5 simultaneous retries of the same operationId without 23505 race', async () => {
    const sandboxId = `sbx_dup_${uuidv7().slice(-8)}`;
    const initial = await fetchState(sandboxId);
    const wave104 = initial.orders.find((o) => o.waveCode === 'W-104');
    const sharedOpId = uuidv7();

    const payload = {
      operationId: sharedOpId,
      orderId: wave104?.id ?? '',
      binCode: 'A-04-2',
      sku: 'LM-88412',
      barcode: 'BIN:A-04-2|SKU:LM-88412',
      qty: 1,
      deviceId: 'tsd-01',
      scannedAt: new Date().toISOString(),
    };

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/scans',
          headers: { 'x-sandbox-id': sandboxId },
          payload,
        }),
      ),
    );

    expect(responses.every((r) => r.statusCode === 200)).toBe(true);
    const bodies = responses.map((r) => r.json<ScanSuccessResponse>());
    expect(bodies.filter((b) => !b.idempotentReplay)).toHaveLength(1);
    expect(bodies.filter((b) => b.idempotentReplay)).toHaveLength(4);

    const after = await fetchState(sandboxId);
    expect(after.inventory.find((i) => i.binCode === 'A-04-2')?.qtyAvailable).toBe(1);
  });

  it('completes wave deterministically when two pickers finish distinct bins concurrently', async () => {
    const sandboxId = `sbx_wave_${uuidv7().slice(-8)}`;
    const initial = await fetchState(sandboxId);
    const wave104 = initial.orders.find((o) => o.waveCode === 'W-104');
    const orderId = wave104?.id ?? '';

    const first = await app.inject({
      method: 'POST',
      url: '/api/scans',
      headers: { 'x-sandbox-id': sandboxId },
      payload: {
        operationId: uuidv7(),
        orderId,
        binCode: 'A-04-2',
        sku: 'LM-88412',
        barcode: 'BIN:A-04-2|SKU:LM-88412',
        qty: 1,
        deviceId: 'tsd-01',
        scannedAt: new Date().toISOString(),
      },
    });
    expect(first.statusCode).toBe(200);

    const [finishA, finishB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/scans',
        headers: { 'x-sandbox-id': sandboxId },
        payload: {
          operationId: uuidv7(),
          orderId,
          binCode: 'A-04-2',
          sku: 'LM-88412',
          barcode: 'BIN:A-04-2|SKU:LM-88412',
          qty: 1,
          deviceId: 'tsd-01',
          scannedAt: new Date().toISOString(),
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/scans',
        headers: { 'x-sandbox-id': sandboxId },
        payload: {
          operationId: uuidv7(),
          orderId,
          binCode: 'B-01-1',
          sku: 'LM-30910',
          barcode: 'BIN:B-01-1|SKU:LM-30910',
          qty: 1,
          deviceId: 'tsd-02',
          scannedAt: new Date().toISOString(),
        },
      }),
    ]);

    expect(finishA.statusCode).toBe(200);
    expect(finishB.statusCode).toBe(200);

    const finalState = await fetchState(sandboxId);
    expect(finalState.orders.find((o) => o.waveCode === 'W-104')?.status).toBe(
      'completed',
    );
  });

  it('verifies PostgreSQL 18 readiness on GET /api/health', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ status: string }>()).toEqual({ status: 'ok' });
  });
});
