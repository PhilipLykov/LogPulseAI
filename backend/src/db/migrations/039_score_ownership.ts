import type { Knex } from 'knex';

// The metadata PK starts with system_id. Ownership checks must find the
// same external ID across all systems, including when no ES row matches.
export async function up(db: Knex): Promise<void> {
  await db.raw('CREATE INDEX idx_es_meta_event_owner ON es_event_metadata (es_event_id, system_id)');
}
export async function down(db: Knex): Promise<void> {
  await db.raw('DROP INDEX idx_es_meta_event_owner');
}
