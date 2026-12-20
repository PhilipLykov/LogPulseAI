import type { Knex } from 'knex';

/** Durable work only; a completed job leaves no permanent queue row. */
export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE analysis_jobs (
      window_id uuid PRIMARY KEY REFERENCES windows(id) ON DELETE CASCADE,
      system_id uuid NOT NULL REFERENCES monitored_systems(id) ON DELETE CASCADE,
      to_ts timestamptz NOT NULL,
      available_at timestamptz NOT NULL DEFAULT now(),
      lease_id uuid,
      attempts integer NOT NULL DEFAULT 0,
      problem text,
      held boolean NOT NULL DEFAULT false,
      historical boolean NOT NULL DEFAULT false
    );
    CREATE INDEX analysis_jobs_system_time ON analysis_jobs(system_id, to_ts, window_id) WHERE NOT held;
    CREATE INDEX analysis_jobs_due ON analysis_jobs(available_at) WHERE NOT held;
    CREATE TABLE analysis_turns (
      system_id uuid PRIMARY KEY REFERENCES monitored_systems(id) ON DELETE CASCADE,
      last_claim timestamptz NOT NULL
    );

    CREATE TABLE window_scan_cursors (
      system_id uuid PRIMARY KEY REFERENCES monitored_systems(id) ON DELETE CASCADE,
      scanned_until timestamptz NOT NULL
    );

    CREATE FUNCTION logpulse_enqueue_window() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO analysis_jobs(window_id,system_id,to_ts)
      VALUES(NEW.id,NEW.system_id,NEW.to_ts) ON CONFLICT DO NOTHING;
      RETURN NEW;
    END $$;
    CREATE TRIGGER logpulse_enqueue AFTER INSERT ON windows
    FOR EACH ROW WHEN (NEW.trigger = 'time') EXECUTE FUNCTION logpulse_enqueue_window();

    -- Keep older backlog visible, without triggering a surprise paid replay.
    INSERT INTO analysis_jobs(window_id,system_id,to_ts,held,historical,problem)
      SELECT w.id,w.system_id,w.to_ts,w.to_ts < now()-interval '7 days',true,
        CASE WHEN w.to_ts < now()-interval '7 days' THEN 'legacy_hold' END
      FROM windows w WHERE w.trigger='time'
        AND NOT EXISTS(SELECT 1 FROM meta_results m WHERE m.window_id=w.id)
      ON CONFLICT DO NOTHING;
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.raw(`
    DROP TRIGGER IF EXISTS logpulse_enqueue ON windows;
    DROP FUNCTION IF EXISTS logpulse_enqueue_window();
    DROP TABLE IF EXISTS analysis_jobs, analysis_turns, window_scan_cursors;
  `);
}
