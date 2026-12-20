import type { Knex } from 'knex';

// Start the grace period at the first actual deferral, including for a late scanner.
export async function up(db: Knex): Promise<void> {
  await db.raw('ALTER TABLE analysis_jobs ADD COLUMN first_deferred_at timestamptz');
}
export async function down(db: Knex): Promise<void> {
  await db.raw('ALTER TABLE analysis_jobs DROP COLUMN first_deferred_at');
}
