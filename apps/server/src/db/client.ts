import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { getConfig } from '../config.js';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema>;

let poolInstance: Pool | null = null;
let dbInstance: Database | null = null;

export function getPool(databaseUrl?: string): Pool {
  if (!poolInstance) {
    const connStr = databaseUrl ?? getConfig().DATABASE_URL;
    poolInstance = new Pool({
      connectionString: connStr,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });
    poolInstance.on('error', (err) => {
      console.error('Unexpected PostgreSQL pool error:', err);
    });
  }
  return poolInstance;
}

export function getDb(databaseUrl?: string): Database {
  if (!dbInstance) {
    dbInstance = drizzle(getPool(databaseUrl), { schema });
  }
  return dbInstance;
}

export async function closeDb(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
    dbInstance = null;
  }
}

export function createIsolatedDb(
  databaseUrl: string,
  options?: { searchPath?: string },
): { pool: Pool; db: Database } {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
    ...(options?.searchPath ? { options: `-c search_path=${options.searchPath}` } : {}),
  });
  pool.on('error', (err) => {
    console.error('Unexpected isolated PostgreSQL pool error:', err);
  });
  const db = drizzle(pool, { schema });
  return { pool, db };
}
