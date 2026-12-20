import type { Knex } from 'knex';

/** Observation order belongs to the signal. Delivery history can be pruned independently. */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE alert_state (
      rule_id uuid NOT NULL REFERENCES notification_rules ON DELETE CASCADE,
      system_id uuid NOT NULL REFERENCES monitored_systems ON DELETE CASCADE,
      criterion_id integer NOT NULL REFERENCES criteria,
      observed_until timestamptz NOT NULL,
      state text NOT NULL CHECK (state IN ('firing', 'resolved')),
      last_firing_at timestamptz,
      PRIMARY KEY (rule_id, system_id, criterion_id)
    )
  `);

  // Do not carry over recoveries that were inferred from another system's window.
  // No window / no valid same-system history means the first low is just a baseline.
  await knex.raw(`
    INSERT INTO alert_state (rule_id, system_id, criterion_id, observed_until, state, last_firing_at)
    SELECT DISTINCT ON (h.rule_id, h.system_id, h.criterion_id)
      h.rule_id, h.system_id, h.criterion_id, w.to_ts, h.state,
      CASE WHEN h.state = 'firing' THEN h.created_at END
    FROM alert_history h JOIN windows w ON w.id = h.window_id AND w.system_id = h.system_id
    WHERE h.criterion_id IS NOT NULL AND h.state IN ('firing', 'resolved')
    ORDER BY h.rule_id, h.system_id, h.criterion_id, w.to_ts DESC, h.created_at DESC, h.id DESC
  `);

  // Only outstanding deliveries live here. The stable id becomes alert_history.id on success.
  await knex.raw(`
    CREATE TABLE alert_outbox (
      id uuid PRIMARY KEY,
      rule_id uuid NOT NULL,
      system_id uuid NOT NULL,
      criterion_id integer NOT NULL,
      channel_id uuid NOT NULL REFERENCES notification_channels ON DELETE CASCADE,
      window_id uuid REFERENCES windows ON DELETE SET NULL,
      window_end timestamptz NOT NULL,
      state text NOT NULL CHECK (state IN ('firing', 'resolved')),
      score double precision NOT NULL,
      threshold double precision NOT NULL,
      due_at timestamptz NOT NULL DEFAULT now(),
      attempts integer NOT NULL DEFAULT 0,
      FOREIGN KEY (rule_id, system_id, criterion_id)
        REFERENCES alert_state ON DELETE CASCADE,
      UNIQUE (rule_id, system_id, criterion_id, window_end)
    )
  `);
  await knex.raw('CREATE INDEX alert_outbox_due ON alert_outbox (due_at, window_end)');
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable('alert_outbox');
  await knex.schema.dropTable('alert_state');
}
