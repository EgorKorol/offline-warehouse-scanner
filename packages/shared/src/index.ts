import { z } from 'zod/v4';

let lastMs = 0;
let seq = 0;

// Monotonic sub-millisecond counter ensures strict B-tree sort order during Promise.all bursts.
export function uuidv7(nowMs = Date.now()): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  if (nowMs <= lastMs) {
    seq = (seq + 1) & 0x0fff;
    if (seq === 0) lastMs += 1;
  } else {
    lastMs = nowMs;
    seq = (((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)) & 0x0fff;
  }

  let ts = BigInt(lastMs);
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(ts & 0xffn);
    ts >>= 8n;
  }

  bytes[6] = 0x70 | ((seq >> 8) & 0x0f);
  bytes[7] = seq & 0xff;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const ChaosModeSchema = z.enum(['online', 'offline', 'ack_drop']);
export const OrderStatusSchema = z.enum(['pending', 'picking', 'completed']);
export const DlqStatusSchema = z.enum(['open', 'replayed', 'discarded']);
export const ErrorCodeSchema = z.enum([
  'INSUFFICIENT_STOCK',
  'ORDER_ALREADY_COMPLETED',
  'UNKNOWN_BARCODE',
]);
export const SqlOutcomeSchema = z.enum([
  'COMMITTED',
  'IDEMPOTENT_HIT',
  'DLQ_ROUTED',
  'REPLAYED',
]);

export const OrderLineSchema = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  sku: z.string().min(1),
  title: z.string().min(1),
  binCode: z.string().min(1),
  qtyRequired: z.number().int().positive(),
  qtyPicked: z.number().int().nonnegative(),
});

export const OrderSchema = z.object({
  id: z.uuid(),
  waveCode: z.string().min(1),
  status: OrderStatusSchema,
  lines: z.array(OrderLineSchema),
  updatedAt: z.iso.datetime(),
});

export const InventoryItemSchema = z.object({
  id: z.uuid(),
  binCode: z.string().min(1),
  sku: z.string().min(1),
  title: z.string().min(1),
  barcode: z.string().min(1),
  qtyAvailable: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
});

export const ScanEventSchema = z.object({
  id: z.uuid(),
  operationId: z.uuid({ version: 'v7' }),
  orderId: z.uuid(),
  sku: z.string().min(1),
  binCode: z.string().min(1),
  qty: z.number().int().positive(),
  deviceId: z.string().min(1),
  scannedAt: z.iso.datetime(),
  syncedAt: z.iso.datetime(),
});

export const FailedOperationSchema = z.object({
  id: z.uuid(),
  operationId: z.uuid({ version: 'v7' }),
  orderId: z.uuid(),
  sku: z.string().min(1),
  binCode: z.string().min(1),
  qty: z.number().int().positive(),
  errorCode: ErrorCodeSchema,
  errorMessage: z.string(),
  status: DlqStatusSchema,
  createdAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
});

export const ScanRequestSchema = z.object({
  operationId: z.uuid({ version: 'v7' }),
  orderId: z.uuid(),
  binCode: z.string().min(1),
  sku: z.string().min(1),
  barcode: z.string().min(1),
  qty: z.number().int().positive().default(1),
  deviceId: z.string().min(1),
  scannedAt: z.iso.datetime(),
});

export const ScanSuccessResponseSchema = z.object({
  ok: z.literal(true),
  idempotentReplay: z.boolean(),
  scanEvent: ScanEventSchema,
  orderStatus: OrderStatusSchema,
  qtyAvailable: z.number().int().nonnegative(),
});

export const ApiConflictErrorSchema = z.object({
  ok: z.literal(false),
  code: ErrorCodeSchema,
  message: z.string(),
  retryable: z.literal(false),
  failedOperation: FailedOperationSchema,
});

export const SandboxStateSchema = z.object({
  sandboxId: z.string().min(3),
  orders: z.array(OrderSchema),
  inventory: z.array(InventoryItemSchema),
  failedOperations: z.array(FailedOperationSchema),
  recentScans: z.array(ScanEventSchema),
});

export const SqlTraceEventSchema = z.object({
  id: z.uuid({ version: 'v7' }),
  operationId: z.uuid({ version: 'v7' }),
  outcome: SqlOutcomeSchema,
  txDurationMs: z.number().nonnegative(),
  lockWaitMs: z.number().nonnegative(),
  prevQty: z.number().int().nullable(),
  nextQty: z.number().int().nullable(),
  steps: z.array(z.string()),
  timestamp: z.iso.datetime(),
});

export const SseEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('state.updated'), state: SandboxStateSchema }),
  z.object({ type: z.literal('sql.trace'), trace: SqlTraceEventSchema }),
]);

export type ChaosMode = z.infer<typeof ChaosModeSchema>;
export type OrderStatus = z.infer<typeof OrderStatusSchema>;
export type DlqStatus = z.infer<typeof DlqStatusSchema>;
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;
export type SqlOutcome = z.infer<typeof SqlOutcomeSchema>;
export type OrderLine = z.infer<typeof OrderLineSchema>;
export type Order = z.infer<typeof OrderSchema>;
export type InventoryItem = z.infer<typeof InventoryItemSchema>;
export type ScanEvent = z.infer<typeof ScanEventSchema>;
export type FailedOperation = z.infer<typeof FailedOperationSchema>;
export type ScanRequest = z.infer<typeof ScanRequestSchema>;
export type ScanSuccessResponse = z.infer<typeof ScanSuccessResponseSchema>;
export type ApiConflictError = z.infer<typeof ApiConflictErrorSchema>;
export type SandboxState = z.infer<typeof SandboxStateSchema>;
export type SqlTraceEvent = z.infer<typeof SqlTraceEventSchema>;
export type SseEvent = z.infer<typeof SseEventSchema>;
