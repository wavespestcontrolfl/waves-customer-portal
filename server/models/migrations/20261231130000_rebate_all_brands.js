/**
 * Rebates: every brand in the trade, also the ones we do not buy (owner 2026-12-30: "we need to scope out all the brands").
 * The same columns as the first list (20261231103000). `expected`: worked out from the last window seen, not announced.
 * Terms come from the makers' and stores' own pages or a store's list of them, read or found by search on 2026-12-30.
 */
const TARGET = 'https://www.target-specialty.com/specials-and-promos';
const points = (more) => ({ kind: 'points', yearly: false, ...more });
const later = (more) => ({ expected: true, ...more });
const SEED = [
  // Pest
  ['liphatech-pallet', 'Liphatech pallet deal', 'Free product with a full pallet', '2026-09-01', '2027-08-31', { too_big: true, url: TARGET }],
  ['basf-pallet', 'BASF pallet deal', 'Needs half a pallet', '2027-01-01', '2027-12-15', later({ too_big: true, kind: 'sale', url: TARGET })],
  ['surekill-winter', 'SureKill Winter Wish List', null, '2026-12-01', '2027-01-31', { kind: 'sale', url: TARGET, words: ['winter wish list'] }],
  ['surekill-spring', 'SureKill spring savings', '$10 off a pail of rodent blocks', '2027-03-01', '2027-04-30', later({ kind: 'sale' })],
  ['mgk-year-end', 'MGK Year-End Advantage Buy', null, '2027-11-01', '2027-12-15', later({ kind: 'sale', url: TARGET, words: ['year end advantage'] })],
  ['ensystex-bithor-boost', 'Ensystex Bithor Boost', 'Free gear by the case', '2027-04-01', '2027-08-31', later({ words: ['bithor boost'] })],
  ['amguard-spring', 'AMGUARD spring savings', null, '2027-05-01', '2027-06-30', later({ kind: 'sale' })],
  ['amguard-fall', 'AMGUARD fall savings', null, '2026-10-01', '2026-12-31', { kind: 'sale', url: TARGET }],
  ['csi-summer', 'CSI Cyzmic savings', '$15 off a unit', '2027-08-01', '2027-09-30', later({ kind: 'sale', url: 'https://info.controlsolutionsinc.com/csi-pest/programs', products: ['Cyzmic CS'] })],
  // Lawn, trees and shrubs
  ['envu-lawn-spring', 'Envu lawn spring promotion', 'Up to $112 back a unit, no minimum', '2027-02-09', '2027-04-30', later({ url: 'https://www.us.envu.com/lawn-and-landscape/programs', products: ['Specticle'], words: ['horizon advantage lawn'] })],
  ['aquatrols-approach', 'Aquatrols Approach', 'Points on wetting agents', '2026-10-01', '2027-03-31', { kind: 'points', url: 'https://aquatrols.com/approach/', words: ['aquatrols approach'] }],
  ['sepro-pinnacle', 'SePRO Pinnacle lawn', 'Needs $2,500 of SePRO', '2027-01-01', '2027-03-31', { too_big: true, url: 'https://pinnacleeop.com/', words: ['pinnacle'] }],
  ['arborjet-early-order', 'Arborjet early order', 'Needed $12,000 in 2023', '2026-10-01', '2027-01-15', { too_big: true, kind: 'early_order', words: ['arborjet'] }],
  ['rainbow-early-order', 'Rainbow Ecoscience early order', 'Needs $2,000 of Rainbow', '2027-09-01', '2027-12-18', later({ too_big: true, kind: 'early_order', url: 'https://www.rainbowecoscience.com/eop-treecare', words: ['rainbow ecoscience'] })],
  ['nufarm-arena', 'Nufarm Arena S.E. rebate', 'Needs 12 jugs, $25 back on each', '2027-09-01', '2027-10-31', later({ too_big: true, products: ['Arena 50 WDG'], words: ['arena s e'] })],
  ['sipcam-simple-savings', 'Sipcam Simple Savings', null, '2027-09-01', '2027-12-11', later({ words: ['simple savings'] })],
  // Irrigation and machines
  ['hunter-preferred', 'Hunter Preferred Program', 'Points for cash or merchandise', null, null, points({ url: 'https://preferred.hunterindustries.com/contractors-why-join' })],
  ['k-rain-premier', 'K-Rain Premier Contractor', 'Cash back from the first purchase', null, null, { yearly: false, url: 'https://www.krain.com/premier-contractor-agreement' }],
  ['rachio-pro', 'Rachio Pro Rewards', 'A free controller for every 10', null, null, points({ url: 'https://pro.rachio.com/pro-rewards' })],
  ['rain-bird-rewards', 'Rain Bird Rewards', 'Needs $10,000 a year', null, null, points({ too_big: true, url: 'https://www.rainbird.com/rewards/rewards-program-agreement' })],
  ['echo-fleet', 'Echo Landscaper Fleet', '10% off at $1,500, 15% at $3,000', null, null, { yearly: false, kind: 'sale', url: 'https://www.echo-usa.com/promotions/landscaper-fleet-program' }],
  ['stihl-fleet', 'Stihl Pro Fleet', 'Needs 5 machines for 10% off', null, null, { yearly: false, kind: 'sale', too_big: true, url: 'https://www.stihlusa.com/en/professional/commercial-solutions' }],
  ['husqvarna-fleet', 'Husqvarna Commercial Fleet', 'Needs several machines for 15% off', null, null, { yearly: false, kind: 'sale', too_big: true, url: 'https://www.husqvarna.com/us/fleet-program' }],
  ['toro-fleet', 'Toro Fleet Pro', 'Needs several machines for 21% off', null, null, { yearly: false, kind: 'sale', too_big: true, url: 'https://www.toro.com/en/professional-contractor/fleet-program' }],
  ['exmark-fleet', 'Exmark ProFleet', 'Needs several machines for 15% off', null, null, { yearly: false, kind: 'sale', too_big: true, url: 'https://www.exmark.com/incentives/fleet-program' }],
  // Stores
  ['siteone-equipment', 'SiteOne equipment early order', '4 times the points', '2027-01-15', '2027-04-30', later({ kind: 'early_order', store: 'SiteOne', url: 'https://www.siteone.com/en/eop-application-equipment', words: ['application equipment'] })],
  ['siteone-fertilizer', 'SiteOne fertilizer early order', null, '2027-07-01', '2027-10-31', later({ kind: 'early_order', store: 'SiteOne', url: 'https://www.siteone.com/en/eop-seed' })],
  ['siteone-tools', 'SiteOne Pro-Trade tools', 'Up to 20% off 4 or more', '2027-09-01', '2027-10-31', later({ kind: 'sale', store: 'SiteOne', url: 'https://www.siteone.com/en/eop-tools', words: ['pro trade'] })],
  ['target-turf-early-order', 'Target Specialty turf early order', null, '2027-09-15', '2027-12-18', later({ kind: 'early_order', store: 'Target Specialty Products', url: 'https://learn.target-specialty.com/earlyorderprogram' })],
  ['harrells-early-order', 'Harrell\'s early order', 'Lower prices and longer to pay', '2027-10-01', '2027-12-31', later({ kind: 'early_order', url: 'https://harrells.com/blog/post/2026-lawncare-eop/' })],
  ['ewing-proadvantage', 'Ewing ProAdvantage', 'Needs $5,000 a year', null, null, points({ too_big: true, url: 'https://www.ewingoutdoorsupply.com/proadvantage' })],
  ['diy-pest-control', 'DIY Pest Control commercial account', 'Points and bulk prices', null, null, points({ url: 'https://diypestcontrol.com/commercial-sales' })],
  ['amleo-pro-plus', 'A.M. Leonard Pro+', 'Lower prices the more we spend', null, null, { yearly: false, kind: 'sale', url: 'https://amleo.com/pro-plus' }],
  ['forestry-suppliers', 'Forestry Rewards', '$5 for every 125 points', null, null, points({ url: 'https://www.forestry-suppliers.com/about/rewards' })],
  ['lowes-pro', 'MyLowe\'s Pro Rewards', '1% back in points', null, null, points({ url: 'https://www.lowes.com/l/Pro/pro-benefits' })],
  ['home-depot-pro', 'Home Depot Pro Xtra', 'Up to 20% off paint', null, null, { yearly: false, kind: 'sale', url: 'https://www.homedepot.com/c/pro-xtra' }],
  ['ace-rewards', 'Ace Rewards', '$5 for every 2,500 points', null, null, points({ url: 'https://www.acehardware.com/rewards-terms' })],
  ['tractor-supply', 'Tractor Supply Neighbor\'s Club', 'Points on every purchase', null, null, points({ url: 'https://www.tractorsupply.com/tsc/cms/neighbors-club' })],
];
const row = ([slug, name, benefit, opens_on, closes_on, { products = [], words = [], ...rest }]) => ({
  slug, name, benefit, opens_on, closes_on, products: JSON.stringify(products), words: JSON.stringify(words), ...rest,
});

// Two programs of the first list, from their own pages: CSI pays nothing under $200 in rebates, and Envu counts purchases
// from January 1 for anyone who signs up by May 31.
const CSI = { slug: 'csi-psi', status: 'new', confirmed: false };
const ENVU = { slug: 'envu-horizon', expected: true };

exports.up = async function up(knex) {
  await knex('rebate_programs').insert(SEED.map(row)).onConflict('slug').ignore();
  await knex('rebate_programs').where(CSI).update({ benefit: 'Needs $200 in rebates', too_big: true });
  await knex('rebate_programs').where({ ...ENVU, closes_on: '2027-03-31' }).update({ closes_on: '2027-05-31' });
  await knex('rebate_programs').where({ ...ENVU, status_until: '2027-03-31' }).update({ status_until: '2027-05-31' });
};

exports.down = async function down(knex) {
  const slugs = SEED.map(([slug]) => slug);
  await knex('rebate_programs').whereIn('slug', slugs).whereNotIn('id', knex('rebate_money').select('program_id')).del(); // one with money on it stays
  await knex('rebate_programs').where(CSI).update({ benefit: 'Yearly rebate', too_big: false });
  await knex('rebate_programs').where({ ...ENVU, closes_on: '2027-05-31' }).update({ closes_on: '2027-03-31' });
  await knex('rebate_programs').where({ ...ENVU, status_until: '2027-05-31' }).update({ status_until: '2027-03-31' });
};
