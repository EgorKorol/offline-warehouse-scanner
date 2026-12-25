import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { ScanRequestSchema, SseEventSchema, uuidv7 } from './index.js';
import { uuidv7 as subpathUuidv7 } from './uuid.js';

describe('uuidv7', () => {
  const v7Validator = z.uuid({ version: 'v7' });

  it('produces valid RFC 9562 UUIDv7 strings', () => {
    for (let i = 0; i < 50; i++) {
      expect(v7Validator.safeParse(uuidv7()).success).toBe(true);
    }
    expect(v7Validator.safeParse(subpathUuidv7()).success).toBe(true);
  });

  it('preserves strict lexicographical order within the same millisecond and across time', () => {
    const t0 = 1_765_000_000_000;
    const ids = [
      uuidv7(t0),
      uuidv7(t0),
      uuidv7(t0),
      uuidv7(t0 + 1),
      uuidv7(t0 + 50),
    ];
    expect([...ids].sort()).toEqual(ids);
  });
});

describe('shared Zod v4 contracts', () => {
  it('accepts valid scan requests and rejects non-v7 operationId', () => {
    const valid = ScanRequestSchema.safeParse({
      operationId: uuidv7(),
      orderId: '550e8400-e29b-41d4-a716-446655440000',
      binCode: 'A-04-2',
      sku: 'LM-88412',
      barcode: 'BIN:A-04-2|SKU:LM-88412',
      qty: 1,
      deviceId: 'tsd-01',
      scannedAt: new Date().toISOString(),
    });
    expect(valid.success).toBe(true);

    const invalidV4 = ScanRequestSchema.safeParse({
      operationId: '550e8400-e29b-41d4-a716-446655440000',
      orderId: '550e8400-e29b-41d4-a716-446655440000',
      binCode: 'A-04-2',
      sku: 'LM-88412',
      barcode: 'BIN:A-04-2|SKU:LM-88412',
      qty: 1,
      deviceId: 'tsd-01',
      scannedAt: new Date().toISOString(),
    });
    expect(invalidV4.success).toBe(false);
  });

  it('validates discriminated SSE sql.trace events', () => {
    const parsed = SseEventSchema.safeParse({
      type: 'sql.trace',
      trace: {
        id: uuidv7(),
        operationId: uuidv7(),
        outcome: 'IDEMPOTENT_HIT',
        txDurationMs: 0.7,
        lockWaitMs: 0,
        prevQty: 2,
        nextQty: 2,
        steps: ['BEGIN', 'SELECT scan_events (HIT)', 'COMMIT'],
        timestamp: new Date().toISOString(),
      },
    });
    expect(parsed.success).toBe(true);
  });
});
