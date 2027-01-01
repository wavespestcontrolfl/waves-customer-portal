/**
 * association_prospects: every condo association, HOA and community district in Manatee, Sarasota and Charlotte
 * (services/prospects/association-sync.js; owner 2027-01-01, "get all the HOAs in there"). Public records only, no
 * customer data. The weekly read replaces the whole list in one transaction, so nothing typed by a person belongs here.
 *
 * mail_key groups associations whose mail goes to one address: that is nearly always their management company.
 *
 * Additive; down drops the table.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('association_prospects')) return;
  await knex.schema.createTable('association_prospects', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('kind', 10).notNullable(); // condo | hoa | district
    t.string('name', 250).notNullable();
    t.string('county', 20).notNullable();
    t.string('city', 80);
    t.integer('homes');
    t.string('care_of', 200);
    t.string('mail_address', 250);
    t.string('mail_key', 80);
    t.index(['mail_key'], 'association_prospects_mail_key_idx');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('association_prospects');
};
