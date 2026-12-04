import type { SandboxState } from '@warehouse/shared';
import { asc, desc, eq, lt, sql } from 'drizzle-orm';
import type { AppDb } from './db.js';
import {
  failedOperations,
  inventoryItems,
  orderLines,
  orders,
  scanEvents,
} from './schema.js';

async function insertSeedRows(
  tx: Parameters<Parameters<AppDb['transaction']>[0]>[0],
  sandboxId: string,
) {
  await tx.insert(inventoryItems).values([
    {
      sandboxId,
      binCode: 'A-04-2',
      sku: 'LM-88412',
      title: 'Cordless Impact Drill 18V',
      barcode: 'BIN:A-04-2|SKU:LM-88412',
      qtyAvailable: 2,
    },
    {
      sandboxId,
      binCode: 'B-01-1',
      sku: 'LM-30910',
      title: 'Cross-Line Laser Level',
      barcode: 'BIN:B-01-1|SKU:LM-30910',
      qtyAvailable: 5,
    },
    {
      sandboxId,
      binCode: 'C-02-4',
      sku: 'LM-55104',
      title: 'Heavy-Duty Torque Wrench',
      barcode: 'BIN:C-02-4|SKU:LM-55104',
      qtyAvailable: 4,
    },
  ]);

  const insertedOrders = await tx
    .insert(orders)
    .values([
      { sandboxId, waveCode: 'W-104', status: 'pending' },
      { sandboxId, waveCode: 'W-105', status: 'pending' },
    ])
    .returning({ id: orders.id, waveCode: orders.waveCode });

  const wave104 = insertedOrders.find((o) => o.waveCode === 'W-104');
  const wave105 = insertedOrders.find((o) => o.waveCode === 'W-105');
  if (!wave104 || !wave105) {
    throw new Error('Failed to seed initial wave orders');
  }

  await tx.insert(orderLines).values([
    {
      sandboxId,
      orderId: wave104.id,
      sku: 'LM-88412',
      title: 'Cordless Impact Drill 18V',
      binCode: 'A-04-2',
      qtyRequired: 2,
      qtyPicked: 0,
    },
    {
      sandboxId,
      orderId: wave104.id,
      sku: 'LM-30910',
      title: 'Cross-Line Laser Level',
      binCode: 'B-01-1',
      qtyRequired: 1,
      qtyPicked: 0,
    },
    {
      sandboxId,
      orderId: wave105.id,
      sku: 'LM-55104',
      title: 'Heavy-Duty Torque Wrench',
      binCode: 'C-02-4',
      qtyRequired: 2,
      qtyPicked: 0,
    },
    {
      sandboxId,
      orderId: wave105.id,
      sku: 'LM-30910',
      title: 'Cross-Line Laser Level',
      binCode: 'B-01-1',
      qtyRequired: 2,
      qtyPicked: 0,
    },
  ]);
}

// Per-sandbox advisory xact lock prevents duplicate seeding when /api/state and /api/stream race on cold load.
export async function ensureSandboxSeeded(db: AppDb, sandboxId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${sandboxId}))`);
    const existing = await tx
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.sandboxId, sandboxId))
      .limit(1);
    if (existing.length > 0) return;
    await insertSeedRows(tx, sandboxId);
  });
}

export async function resetSandbox(db: AppDb, sandboxId: string): Promise<SandboxState> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${sandboxId}))`);
    await tx.delete(failedOperations).where(eq(failedOperations.sandboxId, sandboxId));
    await tx.delete(scanEvents).where(eq(scanEvents.sandboxId, sandboxId));
    await tx.delete(orders).where(eq(orders.sandboxId, sandboxId));
    await tx.delete(inventoryItems).where(eq(inventoryItems.sandboxId, sandboxId));
    await insertSeedRows(tx, sandboxId);
  });
  return getSandboxState(db, sandboxId);
}

export async function getSandboxState(db: AppDb, sandboxId: string): Promise<SandboxState> {
  await ensureSandboxSeeded(db, sandboxId);

  const [orderRows, lineRows, itemRows, dlqRows, scanRows] = await Promise.all([
    db
      .select()
      .from(orders)
      .where(eq(orders.sandboxId, sandboxId))
      .orderBy(asc(orders.waveCode)),
    db
      .select()
      .from(orderLines)
      .where(eq(orderLines.sandboxId, sandboxId))
      .orderBy(asc(orderLines.binCode)),
    db
      .select()
      .from(inventoryItems)
      .where(eq(inventoryItems.sandboxId, sandboxId))
      .orderBy(asc(inventoryItems.binCode)),
    db
      .select()
      .from(failedOperations)
      .where(eq(failedOperations.sandboxId, sandboxId))
      .orderBy(desc(failedOperations.createdAt)),
    db
      .select()
      .from(scanEvents)
      .where(eq(scanEvents.sandboxId, sandboxId))
      .orderBy(desc(scanEvents.syncedAt))
      .limit(20),
  ]);

  return {
    sandboxId,
    orders: orderRows.map((o) => ({
      id: o.id,
      waveCode: o.waveCode,
      status: o.status,
      updatedAt: o.updatedAt.toISOString(),
      lines: lineRows
        .filter((l) => l.orderId === o.id)
        .map((l) => ({
          id: l.id,
          orderId: l.orderId,
          sku: l.sku,
          title: l.title,
          binCode: l.binCode,
          qtyRequired: l.qtyRequired,
          qtyPicked: l.qtyPicked,
        })),
    })),
    inventory: itemRows.map((i) => ({
      id: i.id,
      binCode: i.binCode,
      sku: i.sku,
      title: i.title,
      barcode: i.barcode,
      qtyAvailable: i.qtyAvailable,
      version: i.version,
      updatedAt: i.updatedAt.toISOString(),
    })),
    failedOperations: dlqRows.map((f) => ({
      id: f.id,
      operationId: f.operationId,
      orderId: f.orderId,
      sku: f.sku,
      binCode: f.binCode,
      qty: f.qty,
      errorCode: f.errorCode,
      errorMessage: f.errorMessage,
      status: f.status,
      createdAt: f.createdAt.toISOString(),
      resolvedAt: f.resolvedAt ? f.resolvedAt.toISOString() : null,
    })),
    recentScans: scanRows.map((s) => ({
      id: s.id,
      operationId: s.operationId,
      orderId: s.orderId,
      sku: s.sku,
      binCode: s.binCode,
      qty: s.qty,
      deviceId: s.deviceId,
      scannedAt: s.scannedAt.toISOString(),
      syncedAt: s.syncedAt.toISOString(),
    })),
  };
}

export async function pruneExpiredSandboxes(db: AppDb, ttlHours = 24): Promise<void> {
  const cutoff = new Date(Date.now() - ttlHours * 3_600_000);
  await db.delete(failedOperations).where(lt(failedOperations.createdAt, cutoff));
  await db.delete(scanEvents).where(lt(scanEvents.syncedAt, cutoff));
  await db.delete(orders).where(lt(orders.createdAt, cutoff));
  await db.delete(inventoryItems).where(lt(inventoryItems.updatedAt, cutoff));
}
