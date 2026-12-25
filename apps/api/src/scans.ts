import {
  type ApiConflictError,
  type ErrorCode,
  type OrderStatus,
  type ScanRequest,
  type ScanSuccessResponse,
  type SqlTraceEvent,
  uuidv7,
} from '@warehouse/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { AppDb } from './db.js';
import {
  failedOperations,
  inventoryItems,
  orderLines,
  orders,
  scanEvents,
} from './schema.js';
import { ensureSandboxSeeded } from './seed.js';

export type ScanExecutionResult =
  | { status: 200; body: ScanSuccessResponse; trace: SqlTraceEvent }
  | { status: 409; body: ApiConflictError; trace: SqlTraceEvent };

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

// Business conflicts commit into failed_operations instead of throwing, otherwise ROLLBACK would wipe the DLQ record.
export async function processScan(
  db: AppDb,
  sandboxId: string,
  input: ScanRequest,
  options?: { replayOfId?: string },
): Promise<ScanExecutionResult> {
  await ensureSandboxSeeded(db, sandboxId);
  const txStart = performance.now();

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${sandboxId}), hashtext(${input.operationId}))`,
    );

    const [existingScan] = await tx
      .select()
      .from(scanEvents)
      .where(
        and(
          eq(scanEvents.sandboxId, sandboxId),
          eq(scanEvents.operationId, input.operationId),
        ),
      )
      .limit(1);

    if (existingScan?.responseSnapshot) {
      const txDurationMs = roundMs(performance.now() - txStart);
      const body: ScanSuccessResponse = {
        ...existingScan.responseSnapshot,
        idempotentReplay: true,
      };
      return {
        status: 200,
        body,
        trace: {
          id: uuidv7(),
          operationId: input.operationId,
          outcome: 'IDEMPOTENT_HIT',
          txDurationMs,
          lockWaitMs: 0,
          prevQty: body.qtyAvailable,
          nextQty: body.qtyAvailable,
          steps: [
            'BEGIN',
            'SELECT scan_events WHERE operation_id = $1 -> HIT (0 rows mutated)',
            'COMMIT',
          ],
          timestamp: new Date().toISOString(),
        },
      };
    }

    const lockStart = performance.now();
    await tx
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.sandboxId, sandboxId), eq(orders.id, input.orderId)))
      .for('update');

    const [lineRow] = await tx
      .select()
      .from(orderLines)
      .where(
        and(
          eq(orderLines.sandboxId, sandboxId),
          eq(orderLines.orderId, input.orderId),
          eq(orderLines.binCode, input.binCode),
          eq(orderLines.sku, input.sku),
        ),
      )
      .for('update');

    const [invRow] = await tx
      .select()
      .from(inventoryItems)
      .where(
        and(
          eq(inventoryItems.sandboxId, sandboxId),
          eq(inventoryItems.binCode, input.binCode),
          eq(inventoryItems.sku, input.sku),
        ),
      )
      .for('update');
    const lockWaitMs = roundMs(performance.now() - lockStart);

    let conflict: { code: ErrorCode; message: string } | null = null;
    if (!invRow || invRow.barcode !== input.barcode) {
      conflict = {
        code: 'UNKNOWN_BARCODE',
        message: `Barcode ${input.barcode} does not match bin ${input.binCode} / SKU ${input.sku}`,
      };
    } else if (!lineRow || lineRow.qtyPicked + input.qty > lineRow.qtyRequired) {
      conflict = {
        code: 'ORDER_ALREADY_COMPLETED',
        message: `Order line ${input.sku} is already fulfilled`,
      };
    } else if (invRow.qtyAvailable < input.qty) {
      conflict = {
        code: 'INSUFFICIENT_STOCK',
        message: `Bin ${input.binCode} has ${invRow.qtyAvailable} unit(s) of ${input.sku}, requested ${input.qty}`,
      };
    }

    if (conflict) {
      const [dlqRow] = await tx
        .insert(failedOperations)
        .values({
          sandboxId,
          operationId: input.operationId,
          orderId: input.orderId,
          sku: input.sku,
          binCode: input.binCode,
          qty: input.qty,
          payloadJson: input,
          errorCode: conflict.code,
          errorMessage: conflict.message,
          status: 'open',
          resolvedAt: null,
        })
        .onConflictDoUpdate({
          target: [failedOperations.sandboxId, failedOperations.operationId],
          set: {
            errorCode: conflict.code,
            errorMessage: conflict.message,
            status: 'open',
            resolvedAt: null,
          },
        })
        .returning();

      if (!dlqRow) {
        throw new Error('Failed to persist DLQ record');
      }

      const currentQty = invRow ? invRow.qtyAvailable : null;
      const txDurationMs = roundMs(performance.now() - txStart);

      return {
        status: 409,
        body: {
          ok: false,
          code: conflict.code,
          message: conflict.message,
          retryable: false,
          failedOperation: {
            id: dlqRow.id,
            operationId: dlqRow.operationId,
            orderId: dlqRow.orderId,
            sku: dlqRow.sku,
            binCode: dlqRow.binCode,
            qty: dlqRow.qty,
            errorCode: dlqRow.errorCode,
            errorMessage: dlqRow.errorMessage,
            status: dlqRow.status,
            createdAt: dlqRow.createdAt.toISOString(),
            resolvedAt: null,
          },
        },
        trace: {
          id: uuidv7(),
          operationId: input.operationId,
          outcome: 'DLQ_ROUTED',
          txDurationMs,
          lockWaitMs,
          prevQty: currentQty,
          nextQty: currentQty,
          steps: [
            'BEGIN',
            `SELECT inventory_items FOR UPDATE (wait ${lockWaitMs}ms)`,
            `CONFLICT ${conflict.code} (avail=${currentQty ?? 0})`,
            'INSERT INTO failed_operations',
            'COMMIT',
          ],
          timestamp: new Date().toISOString(),
        },
      };
    }

    if (!invRow || !lineRow) {
      throw new Error('Unreachable invariant');
    }

    const updatedStock = await tx.execute<{ prev_qty: number; next_qty: number }>(
      sql`UPDATE inventory_items
          SET qty_available = qty_available - ${input.qty},
              version = version + 1,
              updated_at = NOW()
          WHERE id = ${invRow.id}
          RETURNING OLD.qty_available AS prev_qty, NEW.qty_available AS next_qty`,
    );
    const deltaRow = updatedStock.rows[0];
    const prevQty = deltaRow ? deltaRow.prev_qty : invRow.qtyAvailable;
    const nextQty = deltaRow ? deltaRow.next_qty : invRow.qtyAvailable - input.qty;

    await tx
      .update(orderLines)
      .set({ qtyPicked: lineRow.qtyPicked + input.qty })
      .where(eq(orderLines.id, lineRow.id));

    const allLines = await tx
      .select()
      .from(orderLines)
      .where(eq(orderLines.orderId, input.orderId));

    const nextOrderStatus: OrderStatus = allLines.every(
      (l) => l.qtyPicked >= l.qtyRequired,
    )
      ? 'completed'
      : 'picking';

    await tx
      .update(orders)
      .set({ status: nextOrderStatus, updatedAt: new Date() })
      .where(eq(orders.id, input.orderId));

    if (options?.replayOfId) {
      await tx
        .update(failedOperations)
        .set({ status: 'replayed', resolvedAt: new Date() })
        .where(
          and(
            eq(failedOperations.sandboxId, sandboxId),
            eq(failedOperations.id, options.replayOfId),
          ),
        );
    }

    const scanId = uuidv7();
    const scannedAt = new Date(input.scannedAt);
    const syncedAt = new Date();

    const body: ScanSuccessResponse = {
      ok: true,
      idempotentReplay: false,
      scanEvent: {
        id: scanId,
        operationId: input.operationId,
        orderId: input.orderId,
        sku: input.sku,
        binCode: input.binCode,
        qty: input.qty,
        deviceId: input.deviceId,
        scannedAt: scannedAt.toISOString(),
        syncedAt: syncedAt.toISOString(),
      },
      orderStatus: nextOrderStatus,
      qtyAvailable: nextQty,
    };

    await tx.insert(scanEvents).values({
      id: scanId,
      sandboxId,
      operationId: input.operationId,
      orderId: input.orderId,
      sku: input.sku,
      binCode: input.binCode,
      qty: input.qty,
      deviceId: input.deviceId,
      scannedAt,
      syncedAt,
      responseSnapshot: body,
    });

    const txDurationMs = roundMs(performance.now() - txStart);

    return {
      status: 200,
      body,
      trace: {
        id: uuidv7(),
        operationId: input.operationId,
        outcome: options?.replayOfId ? 'REPLAYED' : 'COMMITTED',
        txDurationMs,
        lockWaitMs,
        prevQty,
        nextQty,
        steps: [
          'BEGIN',
          `SELECT inventory_items FOR UPDATE (wait ${lockWaitMs}ms)`,
          `UPDATE inventory_items RETURNING OLD(${prevQty}) -> NEW(${nextQty})`,
          `INSERT INTO scan_events (wave=${nextOrderStatus})`,
          ...(options?.replayOfId
            ? ["UPDATE failed_operations SET status = 'replayed'"]
            : []),
          'COMMIT',
        ],
        timestamp: new Date().toISOString(),
      },
    };
  });
}

export async function replayFailedOperation(
  db: AppDb,
  sandboxId: string,
  failedOpId: string,
): Promise<ScanExecutionResult | null> {
  const [dlqRow] = await db
    .select()
    .from(failedOperations)
    .where(
      and(
        eq(failedOperations.sandboxId, sandboxId),
        eq(failedOperations.id, failedOpId),
      ),
    )
    .limit(1);

  if (!dlqRow || dlqRow.status !== 'open') {
    return null;
  }

  return processScan(db, sandboxId, dlqRow.payloadJson, { replayOfId: dlqRow.id });
}

export async function adjustInventory(
  db: AppDb,
  sandboxId: string,
  itemId: string,
  delta: number,
): Promise<boolean> {
  const updated = await db
    .update(inventoryItems)
    .set({
      qtyAvailable: sql`GREATEST(0, ${inventoryItems.qtyAvailable} + ${delta})`,
      version: sql`${inventoryItems.version} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(eq(inventoryItems.sandboxId, sandboxId), eq(inventoryItems.id, itemId)),
    )
    .returning({ id: inventoryItems.id });

  return updated.length > 0;
}

export async function simulateRivalPick(
  db: AppDb,
  sandboxId: string,
  binCode: string,
): Promise<boolean> {
  await ensureSandboxSeeded(db, sandboxId);
  const updated = await db
    .update(inventoryItems)
    .set({
      qtyAvailable: 0,
      version: sql`${inventoryItems.version} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(inventoryItems.sandboxId, sandboxId),
        eq(inventoryItems.binCode, binCode),
      ),
    )
    .returning({ id: inventoryItems.id });

  return updated.length > 0;
}
