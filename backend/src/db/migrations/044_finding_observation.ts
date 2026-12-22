import type { Knex } from 'knex';

// Additive, nullable evidence cache. No lifecycle rewrite during startup.
export async function up(db:Knex) {
  await db.raw("SET LOCAL lock_timeout='2s'");
  await db.raw('ALTER TABLE findings ADD COLUMN observation jsonb');
}
export async function down(db:Knex) {
  await db.raw("SET LOCAL lock_timeout='2s'");
  await db.raw('ALTER TABLE findings DROP COLUMN observation');
}
