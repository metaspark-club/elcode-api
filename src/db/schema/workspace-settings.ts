import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text } from 'drizzle-orm/pg-core';
import { timestamps } from './columns.js';
export const workspaceSettings = pgTable(
  'workspace_settings',
  {
    id: text('id').primaryKey().default('workspace'),
    timezone: text('timezone').notNull(),
    defaultCustomerAction: text('default_customer_action').notNull(),
    revision: integer('revision').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    check('workspace_settings_singleton_check', sql`${t.id} = 'workspace'`),
    check(
      'workspace_settings_customer_action_check',
      sql`${t.defaultCustomerAction} in ('book', 'call', 'message', 'visit', 'none')`,
    ),
    check('workspace_settings_revision_check', sql`${t.revision} >= 1`),
  ],
);
