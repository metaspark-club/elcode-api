import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
export const DATABASE = Symbol('DATABASE');
export type Db = NodePgDatabase;
export type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbExecutor = Db | Transaction;
