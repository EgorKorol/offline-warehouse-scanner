import type {
  DlqStatus,
  ErrorCode,
  OrderStatus,
  ScanRequest,
  ScanSuccessResponse,
} from '@warehouse/shared';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const orders = pgTable(
  'orders',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuidv7()`),
    sandboxId: text('sandbox_id').notNull(),
    waveCode: text('wave_code').notNull(),
    status: text('status').$type<OrderStatus>().notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('orders_sandbox_idx').on(t.sandboxId),
    uniqueIndex('orders_sandbox_wave_uidx').on(t.sandboxId, t.waveCode),
  ],
);

export const orderLines = pgTable(
  'order_lines',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuidv7()`),
    sandboxId: text('sandbox_id').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    sku: text('sku').notNull(),
    title: text('title').notNull(),
    binCode: text('bin_code').notNull(),
    qtyRequired: integer('qty_required').notNull(),
    qtyPicked: integer('qty_picked').notNull().default(0),
  },
  (t) => [
    index('order_lines_sandbox_idx').on(t.sandboxId),
    uniqueIndex('order_lines_order_sku_bin_uidx').on(
      t.orderId,
      t.sku,
      t.binCode,
    ),
    check(
      'order_lines_qty_bounds',
      sql`${t.qtyRequired} > 0 AND ${t.qtyPicked} >= 0 AND ${t.qtyPicked} <= ${t.qtyRequired}`,
    ),
  ],
);

export const inventoryItems = pgTable(
  'inventory_items',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuidv7()`),
    sandboxId: text('sandbox_id').notNull(),
    binCode: text('bin_code').notNull(),
    sku: text('sku').notNull(),
    title: text('title').notNull(),
    barcode: text('barcode').notNull(),
    qtyAvailable: integer('qty_available').notNull(),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('inventory_sandbox_bin_sku_uidx').on(
      t.sandboxId,
      t.binCode,
      t.sku,
    ),
    check('inventory_qty_nonnegative', sql`${t.qtyAvailable} >= 0`),
  ],
);

export const scanEvents = pgTable(
  'scan_events',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuidv7()`),
    sandboxId: text('sandbox_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    sku: text('sku').notNull(),
    binCode: text('bin_code').notNull(),
    qty: integer('qty').notNull(),
    deviceId: text('device_id').notNull(),
    scannedAt: timestamp('scanned_at', { withTimezone: true }).notNull(),
    syncedAt: timestamp('synced_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    responseSnapshot: jsonb('response_snapshot').$type<ScanSuccessResponse>(),
  },
  (t) => [
    index('scan_events_sandbox_synced_idx').on(t.sandboxId, t.syncedAt),
    uniqueIndex('scan_events_sandbox_op_uidx').on(t.sandboxId, t.operationId),
    check('scan_events_qty_positive', sql`${t.qty} > 0`),
  ],
);

export const failedOperations = pgTable(
  'failed_operations',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`uuidv7()`),
    sandboxId: text('sandbox_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    sku: text('sku').notNull(),
    binCode: text('bin_code').notNull(),
    qty: integer('qty').notNull(),
    payloadJson: jsonb('payload_json').$type<ScanRequest>().notNull(),
    errorCode: text('error_code').$type<ErrorCode>().notNull(),
    errorMessage: text('error_message').notNull(),
    status: text('status').$type<DlqStatus>().notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    index('failed_ops_sandbox_status_idx').on(t.sandboxId, t.status),
    uniqueIndex('failed_ops_sandbox_op_uidx').on(t.sandboxId, t.operationId),
  ],
);
