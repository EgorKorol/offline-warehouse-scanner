import Dexie, { type EntityTable } from 'dexie';

export type QueuedMutationStatus = 'queued' | 'syncing' | 'synced' | 'conflict_dlq';

export interface QueuedMutation {
  localSeq?: number;
  operationId: string;
  sandboxId: string;
  orderId: string;
  binCode: string;
  sku: string;
  barcode: string;
  qty: number;
  deviceId: string;
  scannedAt: string;
  status: QueuedMutationStatus;
  attempts: number;
  nextRetryAt: number | null;
  lastError: string | null;
  idempotentReplay: boolean;
}

export type ScannerDexie = Dexie & {
  mutationQueue: EntityTable<QueuedMutation, 'localSeq'>;
};

export function createScannerDb(name = 'WarehouseScannerDB'): ScannerDexie {
  const db = new Dexie(name) as ScannerDexie;
  db.version(1).stores({
    mutationQueue: '++localSeq, &operationId, [sandboxId+status], sandboxId',
  });
  return db;
}

export const scannerDb = createScannerDb();
