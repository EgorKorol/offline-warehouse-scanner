import { SandboxStateSchema, uuidv7 } from '@warehouse/shared';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { createDb, runMigrations } from './db.js';
import { inventoryItems } from './schema.js';
import { ensureSandboxSeeded, getSandboxState, resetSandbox } from './seed.js';

describe('PostgreSQL 18 schema & multi-tenant sandbox seeder', () => {
  const { db, pool } = createDb();

  beforeAll(async () => {
    await runMigrations(db);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('generates native PostgreSQL 18 UUIDv7 keys and deduplicates parallel cold seeds', async () => {
    const sandboxId = `sbx_race_${uuidv7().slice(-8)}`;

    await Promise.all(
      Array.from({ length: 6 }, () => ensureSandboxSeeded(db, sandboxId)),
    );

    const state = await getSandboxState(db, sandboxId);
    expect(SandboxStateSchema.safeParse(state).success).toBe(true);
    expect(state.orders).toHaveLength(2);
    expect(state.inventory).toHaveLength(3);

    const v7 = z.uuid({ version: 'v7' });
    for (const order of state.orders) {
      expect(v7.safeParse(order.id).success).toBe(true);
    }
    for (const item of state.inventory) {
      expect(v7.safeParse(item.id).success).toBe(true);
    }
  });

  it('enforces CHECK (qty_available >= 0) at the PostgreSQL engine level', async () => {
    const sandboxId = `sbx_chk_${uuidv7().slice(-8)}`;
    await ensureSandboxSeeded(db, sandboxId);

    await expect(
      db
        .update(inventoryItems)
        .set({ qtyAvailable: -1 })
        .where(
          and(
            eq(inventoryItems.sandboxId, sandboxId),
            eq(inventoryItems.binCode, 'A-04-2'),
          ),
        ),
    ).rejects.toThrow();
  });

  it('isolates sandboxes so resetting one visitor never mutates another', async () => {
    const sbxA = `sbx_a_${uuidv7().slice(-8)}`;
    const sbxB = `sbx_b_${uuidv7().slice(-8)}`;
    await Promise.all([ensureSandboxSeeded(db, sbxA), ensureSandboxSeeded(db, sbxB)]);

    await db
      .update(inventoryItems)
      .set({ qtyAvailable: 0 })
      .where(
        and(eq(inventoryItems.sandboxId, sbxA), eq(inventoryItems.binCode, 'A-04-2')),
      );
    await db
      .update(inventoryItems)
      .set({ qtyAvailable: 99 })
      .where(
        and(eq(inventoryItems.sandboxId, sbxB), eq(inventoryItems.binCode, 'A-04-2')),
      );

    const resetA = await resetSandbox(db, sbxA);
    const untouchedB = await getSandboxState(db, sbxB);

    expect(resetA.inventory.find((i) => i.binCode === 'A-04-2')?.qtyAvailable).toBe(2);
    expect(
      untouchedB.inventory.find((i) => i.binCode === 'A-04-2')?.qtyAvailable,
    ).toBe(99);
  });
});
