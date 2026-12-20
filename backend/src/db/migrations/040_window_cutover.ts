import type { Knex } from 'knex';

// The scanner can recreate hours of missing windows after a stalled legacy run.
// Use the original queue installation time even on a subsequent redeploy.
// Unlike live work, these summaries must never page the operator as new alarms.
export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE OR REPLACE FUNCTION logpulse_enqueue_window() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      cutover timestamptz;
      expired boolean;
    BEGIN
      SELECT min(migration_time) INTO cutover FROM knex_migrations
        WHERE name IN ('036_analysis_queue.js','036_analysis_queue.ts');
      expired := NEW.to_ts < now() - interval '7 days';
      INSERT INTO analysis_jobs(window_id, system_id, to_ts, historical, held, problem)
      VALUES (NEW.id, NEW.system_id, NEW.to_ts,
        expired OR COALESCE(NEW.to_ts < cutover, false), expired,
        CASE WHEN expired THEN 'legacy_hold' END)
      ON CONFLICT DO NOTHING;
      RETURN NEW;
    END $$;
  `);
}
export async function down(db: Knex): Promise<void> {
  await db.raw(`
    CREATE OR REPLACE FUNCTION logpulse_enqueue_window() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO analysis_jobs(window_id,system_id,to_ts)
      VALUES(NEW.id,NEW.system_id,NEW.to_ts) ON CONFLICT DO NOTHING;
      RETURN NEW;
    END $$;
  `);
}
