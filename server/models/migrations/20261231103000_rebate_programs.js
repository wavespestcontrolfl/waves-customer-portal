/**
 * Every rebate, points and early-order program worth watching (owner 2026-12-30: "source all rebates that are regular").
 * opens_on and closes_on are the newest window known. `expected`: worked out from past years, not announced.
 * `confirmed`: read on the program's own page or in its own email; the first list came from search results.
 * `yearly`: when the window ends, the next one is a year later. `too_big`: its minimum is far over what we buy.
 * status holds until status_until, the end of the window it was given for. A yearly program is asked about again.
 * rebate_money: what a program owes us or paid us. Only status 'paid' is money we have.
 */
const PROGRAMS = 'rebate_programs';
const MONEY = 'rebate_money';

const CSI = ['Taurus SC', 'Tekko Pro', 'Dominion 2L', 'Cyzmic CS'];
const ENVU = ['Celsius WG', 'Specticle', 'Suspend SC', 'Temprid FX'];
const ENVU_PEST = ['Suspend SC', 'Temprid FX'];
const SITEONE_PEST = 'https://www.siteone.com/en/eop-pestmanagement';
const CSI_PAGE = 'https://info.controlsolutionsinc.com/csi-pest/programs';
// [slug, name, what we get, opens, closes, the rest]. Dates still to come that nobody has announced are `expected`.
const SEED = [
  ['csi-psi', 'CSI Partner Savings', 'Rebate on the year\'s CSI products', '2026-01-01', '2026-12-31', { url: CSI_PAGE, products: CSI, step: 'Register', words: ['partner savings incentive', 'csi psi'] }],
  ['siteone-points', 'SiteOne Partners points', '$1 for every 180 points, as account credit', null, null, { yearly: false, kind: 'points', status: 'joined', url: 'https://www.siteone.com/en/Partners', words: ['partners program'] }],
  ['envu-horizon', 'Envu Horizon', 'Points on Envu products, no minimum', '2027-01-01', '2027-03-31', { expected: true, status: 'applied', step: 'Finish signing up', url: 'https://www.envuhorizon.com', products: ENVU, words: ['horizon annual', 'envu horizon'] }],
  ['envu-spring', 'Envu spring promotion', 'Extra rebate on Envu pest products', '2027-04-14', '2027-05-31', { expected: true, url: 'https://us.envu.com/professional-pest-management/rewards-program', products: ENVU_PEST }],
  ['envu-fall', 'Envu fall promotion', 'Extra rebate on Envu pest products', '2027-08-01', '2027-09-30', { expected: true, url: 'https://us.envu.com/professional-pest-management/rewards-program', products: ENVU_PEST }],
  ['csi-spring', 'CSI spring savings', 'Money off when we buy', '2027-03-09', '2027-04-30', { expected: true, kind: 'sale', url: CSI_PAGE, products: ['Taurus SC'] }],
  ['csi-fall', 'CSI fall savings', '$4 off the 78 oz when we buy', '2027-09-01', '2027-11-30', { expected: true, kind: 'sale', url: CSI_PAGE, products: ['Taurus SC', 'Dominion 2L'] }],
  ['zoecon-ant-bait', 'Zoecon ant bait rebate', '50 cents a pound on 100 lb or more', '2027-02-01', '2027-09-26', { expected: true, url: 'https://www.zoecon.com/rebates/fire-ant-rebate', products: ['Extinguish Plus'], words: ['ant bait rebate'] }],
  ['basf-spring', 'BASF pest spring savings', 'Money off when we buy', '2027-04-01', '2027-04-30', { expected: true, kind: 'sale', products: ['Termidor', 'Trelona'] }],
  ['basf-fall', 'BASF pest fall savings', 'Money off when we buy', '2027-10-01', '2027-10-31', { expected: true, kind: 'sale', products: ['Termidor', 'Trelona'] }],
  ['mgk-spring', 'MGK spring savings', 'Money off when we buy', '2027-04-01', '2027-05-31', { expected: true, kind: 'sale' }],
  ['mgk-fall', 'MGK fall savings', 'Money off when we buy', '2027-08-01', '2027-09-30', { expected: true, kind: 'sale' }],
  ['amguard-early-order', 'AMGUARD early order', 'Money back on each unit, from $30', '2027-09-01', '2027-10-31', { expected: true, kind: 'early_order', url: 'https://www.amguardtech.com/eop-2026', words: ['amguard'] }],
  ['siteone-pest-early-order', 'SiteOne pest early order', '3% off, or longer to pay', '2027-09-01', '2027-11-20', { expected: true, kind: 'early_order', store: 'SiteOne', percent_back: 3, url: SITEONE_PEST, words: ['pest management early order'] }],
  ['target-advance-order', 'Target Specialty advance order', 'Buy 3 get 1 and money off by the case', '2027-10-18', '2027-12-15', { expected: true, kind: 'early_order', store: 'Target Specialty Products', url: 'https://www.target-specialty.com/specials-and-promos', words: ['advance order program'] }],
  ['solutions-rewards', 'Solutions Rewards', '1% back in points, gone after 6 months', null, null, { yearly: false, kind: 'points', store: 'Solutions Pest & Lawn', url: 'https://www.solutionsstores.com/rewards' }],
  ['sprayer-depot-rewards', 'Sprayer Depot Rewards', '3% back in points on online orders', null, null, { yearly: false, kind: 'points', store: 'Sprayer Depot', url: 'https://www.sprayerdepot.com' }],
  ['domyown-black-friday', 'DoMyOwn Black Friday', '10% off almost everything', '2027-11-26', '2027-11-29', { expected: true, kind: 'sale', store: 'DoMyOwn', url: 'https://www.domyown.com/holiday-sales-c-1195.html' }],
  ['sprayer-depot-black-friday', 'Sprayer Depot Black Friday', '5% to 12% off by order size', '2027-11-22', '2027-11-30', { expected: true, kind: 'sale', store: 'Sprayer Depot', url: 'https://www.sprayerdepot.com' }],
  ['syngenta-pestpartners', 'Syngenta PestPartners 365', 'Needs $200 in rebates', '2026-10-01', '2027-04-30', { too_big: true, url: 'https://pestpartners365.syngentapmp.com', words: ['pestpartners', 'pest partners'] }],
  ['andersons-rewards', 'Andersons A+ Rewards', 'Needs 75 units of Andersons fertilizer', '2026-09-01', '2027-03-31', { too_big: true, url: 'https://andersonspro.com/blog/a-rewards' }],
  ['lebanon-growing-together', 'LebanonTurf Growing Together', 'Needs 50 bags of Lebanon fertilizer', '2026-10-26', '2027-03-26', { too_big: true, url: 'https://www.lebanonturf.com/growing-together-rewards-program', words: ['growing together'] }],
  ['quali-pro-simply-grow', 'Quali-Pro Simply Grow Together', 'Needs $200 in rebates', '2027-09-01', '2027-11-15', { too_big: true, expected: true, url: 'https://info.controlsolutionsinc.com/quali-pro/promotions', words: ['simply grow'] }],
  ['pbi-green-dividends', 'PBI-Gordon Green Dividends', 'Needs $200 in rebates', '2027-09-01', '2027-12-03', { too_big: true, expected: true, url: 'https://www.pbigordonturf.com/greendividendseop', words: ['green dividends'] }],
  ['albaugh-advantage', 'Albaugh Advantage Rewards', 'Needs $200 in rebates', '2026-09-01', '2026-12-31', { too_big: true, url: 'https://albaughspecialtyrewards.com', words: ['advantage rewards'] }],
  ['corteva-ultimate', 'Corteva Ultimate Rewards', 'Needs $150 in rebates', '2027-10-01', '2027-12-15', { too_big: true, expected: true, products: ['Dimension'], words: ['ultimate rewards'] }],
  ['nufarm-edge', 'Nufarm Edge Rewards', 'Needs $3,000 of Nufarm', '2027-09-01', '2027-12-03', { too_big: true, expected: true, words: ['edge rewards'] }],
  ['envu-fall-solutions', 'Envu Fall Solutions, lawn', 'Needs $5,000 of Envu', '2027-10-01', '2027-12-03', { too_big: true, expected: true, words: ['fall solutions'] }],
  ['basf-lawn-early-order', 'BASF lawn early order', 'Needs $3,000 of BASF', '2027-10-01', '2027-12-03', { too_big: true, expected: true, url: 'https://betterturf.basf.us/markets/lawn-care/eop.html' }],
  ['syngenta-greentrust', 'Syngenta GreenTrust 365', 'Needs $5,000 of Syngenta', '2027-10-01', '2027-12-08', { too_big: true, expected: true, words: ['greentrust'] }],
  ['heritage-early-order', 'Heritage early order', 'Needs $2,500, with $1,000 of its own brand', '2027-09-01', '2027-12-11', { too_big: true, expected: true, kind: 'early_order' }],
];

const rowOf = ([slug, name, benefit, opens_on, closes_on, { products = [], words = [], status = 'new', ...rest }]) => ({
  slug, name, benefit, opens_on, closes_on, status, status_until: status === 'new' ? null : closes_on,
  products: JSON.stringify(products), words: JSON.stringify(words), ...rest,
});

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(PROGRAMS))) {
    await knex.schema.createTable(PROGRAMS, (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.string('slug', 200).notNullable().unique();
      t.string('name', 200).notNullable();
      t.string('benefit', 300).notNullable();
      t.string('kind', 20).notNullable().defaultTo('rebate');
      t.string('store', 200).nullable(); // when only purchases at one store count
      t.decimal('percent_back', 5, 2).nullable();
      t.string('step', 100).nullable(); // what the owner has to do, in two or three words
      t.string('url', 1000).nullable();
      t.jsonb('products').notNullable().defaultTo('[]'); // names of our products it covers
      t.jsonb('words').notNullable().defaultTo('[]'); // words that name this program in an email or on SiteOne's page
      t.date('opens_on').nullable();
      t.date('closes_on').nullable();
      t.boolean('yearly').notNullable().defaultTo(true);
      t.boolean('expected').notNullable().defaultTo(false);
      t.boolean('confirmed').notNullable().defaultTo(false);
      t.boolean('too_big').notNullable().defaultTo(false);
      t.string('source', 20).notNullable().defaultTo('search');
      t.string('status', 10).notNullable().defaultTo('new');
      t.date('status_until').nullable();
      t.string('decided_by', 200).nullable();
      t.timestamp('checked_at', { useTz: true }).nullable(); // the last time its page was tried
      t.boolean('page_read').nullable();
      t.timestamps(true, true);
    });
    await knex.raw(`ALTER TABLE ${PROGRAMS} ADD CONSTRAINT rebate_programs_status_ck CHECK (status IN ('new','applied','joined','skipped'))`);
    await knex.raw(`ALTER TABLE ${PROGRAMS} ADD CONSTRAINT rebate_programs_kind_ck CHECK (kind IN ('rebate','points','early_order','sale'))`);
  }
  if (!(await knex.schema.hasTable(MONEY))) {
    await knex.schema.createTable(MONEY, (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('program_id').notNullable().references('id').inTable(PROGRAMS).onDelete('RESTRICT');
      t.string('status', 10).notNullable();
      t.decimal('amount', 12, 2).notNullable();
      t.date('claim_by').nullable();
      t.date('paid_on').nullable();
      t.string('entered_by', 200).nullable();
      t.timestamps(true, true);
    });
    await knex.raw(`ALTER TABLE ${MONEY} ADD CONSTRAINT rebate_money_ck CHECK (amount > 0 AND status IN ('owed','claimed','paid') AND (status = 'paid') = (paid_on IS NOT NULL))`);
    await knex.raw(`CREATE UNIQUE INDEX rebate_money_open_uq ON ${MONEY} (program_id) WHERE status <> 'paid'`);
  }
  await knex(PROGRAMS).insert(SEED.map(rowOf).map((row) => ({
    kind: 'rebate', store: null, percent_back: null, step: null, url: null, yearly: true, expected: false, too_big: false, ...row,
  }))).onConflict('slug').ignore();
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(MONEY);
  await knex.schema.dropTableIfExists(PROGRAMS);
};
