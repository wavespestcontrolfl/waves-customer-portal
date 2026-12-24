/**
 * The approved generic pairs, moved from the client list
 * (client/src/lib/approved-product-generics.js) to a table the server reads.
 * Owner rulings: 2026-11-26 (Navigator for Taurus), 2026-12-02 ("update cards", the list),
 * 2026-12-18 (Strobe Pro for Headway). A pair is only ever added after the owner approves it.
 *
 * product_name is the catalog or protocol name the pair belongs to. product_id is set only when
 * exactly one active product has that name: some protocol names (TriTek 1%) are not products.
 * former_name marks a rename of the same product, which is never a cheaper alternative.
 */
const TABLE = 'approved_product_generics';
const LIST_DAY = '2026-12-02';
const PAIRS = [
  ['Taurus SC', 'Navigator SC', '2026-11-26'],
  ['LESCO 90/10 Nonionic Surfactant', 'Surf-AC 910'],
  ['Atticus Antapex WSG', 'Alpine WSG', LIST_DAY, true],
  ['Advion Evolution Cockroach Gel Bait', 'Atticus Savitri Cockroach Gel Bait'],
  ['Delta Dust', 'D-Fense Dust'],
  ['Contrac Blox', 'JT Eaton Bait Block 2G'],
  ['Acelepryn Insecticide', 'Atticus Asenra SC'],
  ['Distance IGR', 'Atticus Defiance 0.86 EC'],
  ['Merit 2F', 'LESCO Bandit 2F'],
  ['Reliant Systemic Fungicide', 'Verdesian Fungi-Phite'],
  ['Avid Insecticide', 'Quali-Pro Abamectin 0.15 EC'],
  ['TriTek 1%', 'SuffOil-X'],
  ['TriTek 1.5%', 'SuffOil-X'],
  ['SuffOil-X Spray Oil Emulsion', 'BRANDT TriTek'],
  ['LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', 'Quali-Pro Prodiamine 4L'],
  ['Barricade 4FL', 'Quali-Pro Prodiamine 4L'],
  ['Artavia 2 SC (Azoxy)', 'Azoxy 2SC Select'],
  ['Gravex 20 EW', 'Myclobutanil 20EW T&O'],
  // Strobe Pro: EPA 53883-418, accepted 2026-08-17. AzProp Select (89442-41) stays blocked: its label caps
  // handheld landscape-turf foliar sprays at 0.6 fl oz/acre.
  ['Headway Fungicide', 'Quali-Pro Strobe Pro SC', '2026-12-18'],
  ['Certainty Turf Herbicide', 'Atticus Sertay'],
  ['Fusilade II Post Emergent Liquid Herbicide', 'Atticus Vendra II'],
  ['Dismiss 64 oz', 'Albaugh Sulfentrazone 4SC Select'],
  ['Dismiss', 'Albaugh Sulfentrazone 4SC Select'],
  ['Sedgehammer', 'Halo 75WDG Select'],
];

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;
  await knex.schema.createTable(TABLE, (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.string('product_name', 255).notNullable();
    t.uuid('product_id').nullable().references('id').inTable('products_catalog').onDelete('SET NULL');
    t.string('generic_name', 255).notNullable();
    t.boolean('former_name').notNullable().defaultTo(false);
    t.date('approved_on').notNullable();
    t.boolean('active').notNullable().defaultTo(true);
    t.timestamps(true, true);
  });
  await knex.raw(`CREATE UNIQUE INDEX approved_product_generics_pair_uq ON ${TABLE} (LOWER(product_name), LOWER(generic_name))`);
  const products = await knex('products_catalog').where({ active: true }).select('id', 'name');
  const idFor = (name) => {
    const hits = products.filter((p) => String(p.name).trim().toLowerCase() === name.toLowerCase());
    return hits.length === 1 ? hits[0].id : null;
  };
  await knex(TABLE).insert(PAIRS.map(([product, generic, approvedOn = LIST_DAY, formerName = false]) => ({
    product_name: product, product_id: idFor(product), generic_name: generic, former_name: formerName, approved_on: approvedOn,
  })));
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
