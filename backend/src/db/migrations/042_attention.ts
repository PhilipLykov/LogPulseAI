import type { Knex } from 'knex';

/** Existing Mark as OK rows keep their original behaviour until explicitly edited. */
export async function up(db: Knex): Promise<void> {
  const touch = await db.schema.hasColumn('normal_behavior_templates', 'updated_at')
    ? ', updated_at = clock_timestamp()' : '';
  await db.raw(`ALTER TABLE normal_behavior_templates ADD COLUMN attention_mode text
    CHECK (attention_mode IN ('expected','transient','repeat','important'))`);
  await db.raw(`CREATE TABLE attention_policies (
    rule_id uuid PRIMARY KEY REFERENCES normal_behavior_templates(id) ON DELETE CASCADE,
    mode text NOT NULL CHECK (mode IN ('ignore','expected','transient','repeat','important')),
    grace_seconds integer NOT NULL DEFAULT 120 CHECK (grace_seconds BETWEEN 1 AND 86400),
    repeat_count integer NOT NULL DEFAULT 3 CHECK (repeat_count BETWEEN 2 AND 1000),
    repeat_seconds integer NOT NULL DEFAULT 600 CHECK (repeat_seconds BETWEEN 1 AND 604800)
  )`);

  // Publish the projection inside the policy writer's transaction. Scoring
  // readers lock the original rule and never have to join a second table.
  await db.raw(`CREATE FUNCTION logpulse_project_attention_mode() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE projected text;
    BEGIN
      IF TG_OP = 'DELETE' THEN
        UPDATE normal_behavior_templates SET attention_mode = NULL${touch}
          WHERE id = OLD.rule_id AND attention_mode IS NOT NULL;
        RETURN OLD;
      END IF;
      IF TG_OP = 'UPDATE' AND NEW.rule_id <> OLD.rule_id THEN
        RAISE EXCEPTION 'Attention policy identity cannot be changed';
      END IF;
      projected := NULLIF(NEW.mode, 'ignore');
      UPDATE normal_behavior_templates SET attention_mode = projected${touch}
        WHERE id = NEW.rule_id AND attention_mode IS DISTINCT FROM projected;
      RETURN NEW;
    END $$`);
  await db.raw(`CREATE TRIGGER attention_project AFTER INSERT OR UPDATE OR DELETE ON attention_policies
    FOR EACH ROW EXECUTE FUNCTION logpulse_project_attention_mode()`);
  await db.raw(`CREATE TABLE system_dependencies (
    system_id uuid NOT NULL REFERENCES monitored_systems(id) ON DELETE CASCADE,
    depends_on uuid NOT NULL REFERENCES monitored_systems(id) ON DELETE CASCADE,
    PRIMARY KEY(system_id, depends_on),
    CHECK (system_id <> depends_on)
  )`);
  await db.raw('CREATE INDEX system_dependencies_parent ON system_dependencies(depends_on)');
  await db.raw(`CREATE TABLE attention_windows (
    window_id uuid PRIMARY KEY REFERENCES windows(id) ON DELETE CASCADE,
    processed_at timestamptz NOT NULL DEFAULT now()
  )`);
  await db.raw(`CREATE TABLE attention_incidents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    system_id uuid NOT NULL REFERENCES monitored_systems(id) ON DELETE CASCADE,
    incident_key text NOT NULL,
    resource text NOT NULL,
    kind text NOT NULL,
    level text NOT NULL CHECK (level IN ('action','review','history')),
    state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','acknowledged','resolved')),
    title text NOT NULL,
    detail text NOT NULL DEFAULT '',
    count integer NOT NULL DEFAULT 1 CHECK (count > 0),
    first_seen timestamptz NOT NULL DEFAULT now(),
    last_seen timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    acknowledged_at timestamptz,
    resolved_at timestamptz,
    evidence jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(evidence) = 'array'),
    parent_id uuid REFERENCES attention_incidents(id) ON DELETE SET NULL CHECK (parent_id <> id),
    data jsonb NOT NULL DEFAULT '{}'::jsonb
  )`);
  await db.raw(`CREATE UNIQUE INDEX attention_incidents_active ON attention_incidents(system_id,incident_key)
    WHERE state <> 'resolved'`);
  await db.raw('CREATE INDEX attention_incidents_parent ON attention_incidents(parent_id) WHERE parent_id IS NOT NULL');
  await db.raw(`CREATE INDEX attention_incidents_recent ON attention_incidents(last_seen DESC,id)
    WHERE state='resolved'`);
  // A JS Date preserves milliseconds. A second writer in the same
  // millisecond must still invalidate a previously displayed ACK button.
  await db.raw(`CREATE FUNCTION logpulse_attention_version() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW IS DISTINCT FROM OLD THEN
        NEW.updated_at := greatest(clock_timestamp(), OLD.updated_at + interval '1 millisecond');
      END IF;
      RETURN NEW;
    END $$`);
  await db.raw(`CREATE TRIGGER attention_version BEFORE UPDATE ON attention_incidents
    FOR EACH ROW EXECUTE FUNCTION logpulse_attention_version()`);
}

export async function down(db: Knex): Promise<void> {
  await db.raw('DROP TABLE attention_incidents');
  await db.raw('DROP FUNCTION logpulse_attention_version()');
  await db.raw('DROP TABLE attention_windows');
  await db.raw('DROP TABLE system_dependencies');
  await db.raw('DROP TABLE attention_policies');
  await db.raw('DROP FUNCTION logpulse_project_attention_mode()');
  await db.raw('ALTER TABLE normal_behavior_templates DROP COLUMN attention_mode');
}
