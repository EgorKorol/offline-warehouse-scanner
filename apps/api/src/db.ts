import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from './schema.js';

export const DEFAULT_DATABASE_URL =
  'postgres://warehouse:warehouse_dev@localhost:5432/warehouse';

export function createDb(connectionString = process.env['DATABASE_URL'] ?? DEFAULT_DATABASE_URL) {
  const pool = new pg.Pool({ connectionString, max: 12 });
  const db = drizzle(pool, { schema });
  return { db, pool };
}

export type AppDb = ReturnType<typeof createDb>['db'];

export async function runMigrations(db: AppDb) {
  const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
  await migrate(db, { migrationsFolder });
}
