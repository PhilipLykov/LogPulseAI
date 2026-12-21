import type { Knex } from 'knex';

// Existing windows remain unchanged until explicitly recalculated. Only an
// applied floor has a payload. No backfill, index, or table rewrite.
export async function up(db:Knex):Promise<void> {
  await db.raw("SET LOCAL lock_timeout='2s'");
  await db.raw('ALTER TABLE effective_scores ADD COLUMN impact jsonb');
}

export async function down(db:Knex):Promise<void> {
  await db.raw("SET LOCAL lock_timeout='2s'");
  await db.raw(`UPDATE effective_scores SET effective_value=(impact->>'base')::real,updated_at=now()
    WHERE impact IS NOT NULL AND criterion_id BETWEEN 1 AND 6 AND effective_value::real=(impact->>'floor')::real`);
  await db.raw('ALTER TABLE effective_scores DROP COLUMN impact');
}
