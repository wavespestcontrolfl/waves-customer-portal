/**
 * Certificates and course hours per technician (Compliance > Licenses). Owner 2026-12-21.
 *
 * technician_certificates: one row per technician, kind and county ('' for a kind with no county). Dates are nullable:
 * an unknown date stays unknown and reads "not entered".
 * technician_course_hours: one row per technician, date, credit and subject. A course that gives core and category hours
 * is two rows.
 * A proof file is a Staff > Documents file (company_documents), so there is one private file store.
 *
 * Deleting a technician is refused while records exist: Rule 5E-14.1421 keeps training records 2 years.
 * A pushed migration is frozen. The down drops only what this file added.
 */
const KINDS = ['certified_operator', 'fertilizer', 'county_fertilizer', 'wdo_training'];
const CREDITS = ['Core', 'GHP', 'L&O', 'Termite/WDO', 'Fumigation', 'Fertilizer'];
// DDL cannot take bind parameters; the values are the fixed lists above.
const sqlList = (values) => values.map((value) => `'${value}'`).join(', ');

function sharedColumns(knex, t) {
  t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
  t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('RESTRICT');
  t.uuid('proof_document_id').nullable().references('id').inTable('company_documents').onDelete('SET NULL');
  t.uuid('created_by').nullable();
  t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('technician_certificates'))) {
    await knex.schema.createTable('technician_certificates', (t) => {
      sharedColumns(knex, t);
      t.text('kind').notNullable();
      t.text('county').notNullable().defaultTo('');
      t.jsonb('categories').notNullable().defaultTo('[]');
      t.date('issued_on').nullable();
      t.date('expires_on').nullable();
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.unique(['technician_id', 'kind', 'county'], { indexName: 'technician_certificates_kind_uniq' });
    });
    await knex.raw(`ALTER TABLE technician_certificates ADD CONSTRAINT technician_certificates_kind_check CHECK (kind IN (${sqlList(KINDS)}))`);
    await knex.raw("ALTER TABLE technician_certificates ADD CONSTRAINT technician_certificates_county_check CHECK ((kind = 'county_fertilizer') = (county <> ''))");
  }
  if (!(await knex.schema.hasTable('technician_course_hours'))) {
    await knex.schema.createTable('technician_course_hours', (t) => {
      sharedColumns(knex, t);
      t.date('course_date').notNullable();
      t.text('provider').notNullable();
      t.text('subject').notNullable();
      t.text('credit').notNullable();
      t.decimal('hours', 4, 2).notNullable();
      t.unique(['technician_id', 'course_date', 'credit', 'subject'], { indexName: 'technician_course_hours_uniq' });
    });
    await knex.raw(`ALTER TABLE technician_course_hours ADD CONSTRAINT technician_course_hours_credit_check CHECK (credit IN (${sqlList(CREDITS)}))`);
    await knex.raw('ALTER TABLE technician_course_hours ADD CONSTRAINT technician_course_hours_hours_check CHECK (hours > 0 AND hours <= 16)');
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('technician_course_hours');
  await knex.schema.dropTableIfExists('technician_certificates');
};
