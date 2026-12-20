import type { Knex } from 'knex';

/** Keep the one-active-window-per-system test proportional to in-flight work. */
export async function up(db: Knex): Promise<void> {
  await db.raw(`CREATE INDEX analysis_jobs_busy ON analysis_jobs(system_id, available_at)
    WHERE NOT held AND lease_id IS NOT NULL`);
}

export async function down(db: Knex): Promise<void> {
  await db.raw('DROP INDEX IF EXISTS analysis_jobs_busy');
}
