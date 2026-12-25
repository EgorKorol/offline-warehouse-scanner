import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from './schema.js';

export const DEFAULT_DATABASE_URL =
  'postgres://warehouse:warehouse_dev@localhost:5432/warehouse';

export function resolvePoolConfig(connectionString?: string): pg.PoolConfig {
  if (connectionString) {
    return { connectionString, max: 12 };
  }
  if (process.env['DATABASE_URL']) {
    return { connectionString: process.env['DATABASE_URL'], max: 12 };
  }
  if (process.env['PGHOST']) {
    const password = process.env['PGPASSWORD'];
    return {
      host: process.env['PGHOST'],
      port: Number(process.env['PGPORT'] ?? 5432),
      database: process.env['PGDATABASE'] ?? 'warehouse',
      user: process.env['PGUSER'] ?? 'warehouse',
      ...(password !== undefined ? { password } : {}),
      ssl:
        process.env['PGSSLMODE'] === 'disable'
          ? false
          : { rejectUnauthorized: false },
      max: 12,
    };
  }
  return { connectionString: DEFAULT_DATABASE_URL, max: 12 };
}

export function createDb(connectionString?: string) {
  const pool = new pg.Pool(resolvePoolConfig(connectionString));
  const db = drizzle(pool, { schema });
  return { db, pool };
}

export type AppDb = ReturnType<typeof createDb>['db'];

export async function runMigrations(db: AppDb) {
  const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
  await migrate(db, { migrationsFolder });
}
