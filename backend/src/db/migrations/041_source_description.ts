import type { Knex } from 'knex';

export async function up(db: Knex): Promise<void> {
  await db.schema.alterTable('log_sources', table => {
    table.string('description', 2000).nullable();
  });
}

export async function down(db: Knex): Promise<void> {
  await db.schema.alterTable('log_sources', table => {
    table.dropColumn('description');
  });
}
