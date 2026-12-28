'use strict';

// What to do about each problem Diagnose can name (owner 2026-12-27). One row per approved Pest ID entry, found by the entry's own id
// and never by words. The rows are written by a script from the checked rates list; no amount is typed here. A technician sees a row
// only after the owner approves it as it reads now. Until then, and for a problem with no row, the answer is Ask Adam.
const db = require('../models/db');
const ANSWERS = require('../data/diagnose-answers.json');
const LOOK_FOR = require('../data/stop-look-for.json');
const { grassNotes, lawnGrassNote } = require('../config/grass-notes');
const { COUNTED_NAME_SOURCE } = require('../../shared/taurus-concentration.cjs');
const { approvalContentHash } = require('./species-catalog-approval');
const logger = require('./logger');
const { yearUseForProduct, yearUseOf } = require('./product-card-facts');
const { gearFor } = require('./diagnose-gear');
const { orderStateFor } = require('./inventory-restock-queue');
const { openAskLabels } = require('./item-asks');
const { approvedStaffEntry, staffEntry } = require('./species-staff-entry');

const SECTIONS = { lawn: 'Lawn', palms: 'Palms', shrubs: 'Shrubs' };
const sectionOf = (slug) => SECTIONS[Object.keys(SECTIONS).find((key) => LOOK_FOR[key].some((one) => one.slug === slug))] || 'Pest';
// What each grass changes comes from the lawn program's own rules, read as they are now.
const grassLines = (slug, part) => (sectionOf(slug) !== 'Lawn' ? [] : [...new Set((part?.products || []).flatMap((name) => Object.values(grassNotes(name) || {}).map(({ text }) => text)))]);
const namesOf = (slugs) => slugs.map((slug) => approvedStaffEntry(slug)?.common_name).filter(Boolean);
// He approves the names and the grass lines too, so one that changes sends its answers back to him.
const BY_SLUG = new Map(ANSWERS.map((row) => {
  const grass = grassLines(row.slug, row.use);
  return [row.slug, { ...row, grass, hash: approvalContentHash({ ...row, grass, names: namesOf([row.slug, ...(row.opens || [])]) }) }];
}));
const approvals = () => db('diagnose_answer_approvals');

// The product rows an answer names, by the product list's own name.
async function productsByName(rows) {
  const names = [...new Set(rows.flatMap(({ use, better }) => [use, better].flatMap((part) => part?.products || [])))];
  const found = names.length ? await db('products_catalog').whereIn('name', names).where({ active: true }).select('id', 'name', 'tech_selectable', 'epa_reg_number') : [];
  return new Map(names.map((name) => [name, found.filter((product) => product.name === name)]));
}

// The label an answer was checked against must be the product's own: the first two parts of its EPA number. Plant food has none.
const sameLabel = (product, label) => !label || String(product.epa_reg_number || '').split('-').slice(0, 2).join('-') === label.epa;

// What the owner reads, product rows included. A product that is not on the list, is hidden from technicians, or now carries another
// label says so.
const withProducts = (part, products) => part && {
  amount: part.amount, repeat: part.repeat, limits: part.limits,
  products: part.products.map((name, i) => {
    // A name can be on the list twice, so the row is the one with the checked label. Two of those: neither is used.
    const rows = (products.get(name) || []).filter((row) => sameLabel(row, [part.label].flat()[i]));
    const [product] = rows.length === 1 ? rows : [];
    return { id: product?.id || null, name, ready: Boolean(product?.tech_selectable) };
  }),
};
const shape = (row, products) => ({
  slug: row.slug, answer: row.answer, check: row.check, sign: row.sign, where: row.where, first: row.first, never: row.never, line: row.line, urgent: row.urgent,
  opens: namesOf(row.opens || []),
  use: row.use && { ...withProducts(row.use, products), grass: row.grass }, better: row.better && { ...withProducts(row.better, products), line: row.better.line },
  hash: row.hash,
});

/** Every answer as the owner reads it, with the ones he approved marked. */
async function allAnswers() {
  const rows = [...BY_SLUG.values()];
  const [products, approved, gear] = await Promise.all([productsByName(rows), approvals().select('slug', 'content_hash'), gearFor(rows.map(({ slug }) => slug), { isAdmin: true })]);
  const hashes = new Map(approved.map((row) => [row.slug, row.content_hash]));
  return rows.map((row) => ({ row, entry: approvedStaffEntry(row.slug) })).filter(({ entry }) => entry).map(({ row, entry }) => ({
    ...shape(row, products), gear: gear.get(row.slug), name: entry.common_name, section: sectionOf(row.slug), photo: staffEntry(entry, []).libraryPhotos[0] || null, approved: hashes.get(row.slug) === row.hash,
  }));
}

// ── What a technician reads ──

const SECTIONS_OF = { pest: ['Pest'], lawn: ['Lawn'], tree_shrub: ['Palms', 'Shrubs'] };
const LAWN_GRASSES = ['st_augustine', 'bermuda', 'zoysia', 'bahia'];
// An answer whose own words name the only lawn it is for. A test holds this to the words.
const ONLY_ON = { 'chinch-bug': ['st_augustine'] };
// A variety an answer's own words keep it off.
const NOT_ON_VARIETY = { crabgrass: /tifgreen|\b328\b/i };
const COUNTED_YEARLY = new RegExp(COUNTED_NAME_SOURCE, 'i');
// Off a visit a lawn with no grass picked is taken to be St. Augustine (owner 2026-12-26).
const lawnOf = (visit) => (visit.id ? visit : { grassType: visit.grassType || 'st_augustine' });

// Why an approved product still waits for Adam on this stop: the problem is another service's, the lawn's grass is not one known grass or
// the product stays off it, it is a flea follow-up and the answer is the first treatment's mix, or the home may have no room left this year for a strong Taurus spray.
function waitsForAdam({ slug, section, use: { products } }, visit) {
  if (visit.id && !(SECTIONS_OF[visit.line] || []).includes(section)) return true;
  if (visit.fleaFollowup && slug === 'cat-flea') return true;
  const { grassType } = lawnOf(visit);
  if (visit.cultivar && NOT_ON_VARIETY[slug]?.test(String(visit.cultivar).replace(/_/g, ' '))) return true;
  if (section === 'Lawn' && (!(ONLY_ON[slug] || LAWN_GRASSES).includes(grassType) || products.some(({ name }) => grassNotes(name)?.[grassType]?.stop))) return true;
  return !visit.taurusHigh && products.some(({ name }) => COUNTED_YEARLY.test(name));
}

// How much of each product's yearly limit this stop's property has used, with this amount on top: a warning, never a block (owner
// 2026-10-30). Off a stop there is no property to count.
// One product can be on two answers at two rates, so each is counted by its own amount.
const yearKey = (id, { amount }) => `${id} ${amount}`;
async function yearUses(parts, visit) {
  const each = parts.flatMap((part) => part.products.map(({ id }) => ({ id, key: yearKey(id, part), proposed: lawnRate(part.amount) })));
  const read = ({ id, proposed }) => yearUseForProduct(db, visit.row, id, proposed).catch((err) => {
    logger.warn(`[diagnose-answers] yearly use not read: ${err.code || err.name}`);
    return yearUseOf({ blocks: [{}] }); // says it could not be checked
  });
  return visit.row ? new Map(await Promise.all(each.map(async (one) => [one.key, await read(one)]))) : new Map();
}
// "0.22 oz (6.2 g) per 1,000 sq ft" as the limit read takes it.
function lawnRate(amount) {
  const [, rate, unit] = /^([\d.]+) (fl oz|oz|lb)(?: \([^)]*\))? per 1,000 sq ft/.exec(amount || '') || [];
  return rate ? { ratePer1000: Number(rate), unit } : null;
}

// A product with no stock unit cannot go on the list by the container, so it goes on by name, as something not listed does.
async function ordersOf(products, viewer) {
  const orders = await orderStateFor([...new Set(products.map(({ id }) => id))], viewer);
  const noUnit = products.filter(({ id }) => { const order = orders.get(String(id)); return order && !order.orderSize && !order.onList; });
  const asked = await openAskLabels({ kind: 'product', names: [...new Set(noUnit.map(({ name }) => name))], viewer });
  noUnit.forEach(({ id, name }) => orders.set(String(id), { ...orders.get(String(id)), onList: asked.get(name) || null, byName: true }));
  return orders;
}

function technicianPart(part, section, visit, { orders, years }) {
  return {
    ...part,
    grass: section === 'Lawn' ? part.products.map(({ name }) => lawnGrassNote(name, lawnOf(visit))).filter(Boolean) : [],
    products: part.products.map(({ id, name }) => ({ id, name, order: orders.get(String(id)) || null, yearUse: years.get(yearKey(id, part)) || null })),
  };
}

const allReady = (part) => Boolean(part?.products.every(({ ready }) => ready));

/** What to do about each problem on this stop, by slug. Nothing the owner has not approved as it reads now: that is Ask Adam. */
async function answersFor(slugs, visit) {
  const rows = slugs.map((slug) => BY_SLUG.get(slug)).filter(Boolean);
  const approved = rows.length ? new Map((await approvals().whereIn('slug', slugs).select('slug', 'content_hash')).map((row) => [row.slug, row.content_hash])) : new Map();
  const mine = rows.filter((row) => approved.get(row.slug) === row.hash);
  const products = await productsByName(mine);
  const shaped = new Map(mine.map((row) => [row.slug, { ...shape(row, products), section: sectionOf(row.slug) }]));
  const parts = [...shaped.values()].flatMap(({ use, better }) => [use, better].filter(allReady));
  const [orders, years, gear] = await Promise.all([ordersOf(parts.flatMap((part) => part.products), visit.viewer), yearUses(parts, visit), gearFor([...shaped.keys()], visit.viewer)]);
  return new Map(slugs.map((slug) => {
    const { hash: _hash, use, better, ...answer } = shaped.get(slug) || {};
    if (!answer.answer || (use && (!allReady(use) || waitsForAdam({ slug, section: answer.section, use }, visit)))) return [slug, { answer: 'adam', check: answer.check, sign: answer.sign }];
    return [slug, { ...answer, gear: gear.get(slug), use: use && technicianPart(use, answer.section, visit, { orders, years }), better: allReady(better) ? technicianPart(better, answer.section, visit, { orders, years }) : null }];
  }));
}

// Whether an answer turns on a fact of the stop that could not be read.
const TURNS_ON = {
  grass: ({ slug }) => sectionOf(slug) === 'Lawn',
  flea: ({ slug }) => slug === 'cat-flea',
  taurus: ({ use }) => (use?.products || []).some((name) => COUNTED_YEARLY.test(name)),
};
const notLearned = (slug, unread = []) => BY_SLUG.has(slug) && unread.some((fact) => TURNS_ON[fact](BY_SLUG.get(slug)));

/** The product ids Use would put down on this stop as it is now, by slug; none for one that reads Ask Adam. An answer that turns on a
 *  fact that could not be read is left out: that is no reason to drop its pick. */
async function usesFor(slugs, visit) {
  const answers = await answersFor(slugs.filter((slug) => !notLearned(slug, visit.unread)), visit);
  return Object.fromEntries([...answers].map(([slug, { answer, use }]) => [slug, answer === 'use' ? use.products.map(({ id }) => id) : []]));
}

/** Approves an answer as the owner read it: `hash` is that reading's, so one that changed since is refused. */
async function approveAnswer({ slug, hash, by }) {
  const row = BY_SLUG.get(slug);
  if (!row) return { statusCode: 404, error: 'Answer not found' };
  if (hash !== row.hash) return { statusCode: 409, error: 'This answer changed. Read it again.' };
  const values = { content_hash: row.hash, approved_by: by || null, approved_at: db.fn.now() };
  await approvals().insert({ slug, ...values }).onConflict('slug').merge(values);
  return { statusCode: 200, success: true };
}

/** Takes an approval back: the answer reads Ask Adam again. */
async function holdAnswer({ slug }) {
  await approvals().where({ slug: String(slug) }).del();
  return { statusCode: 200, success: true };
}

/** Would a technician do, or be told, anything different? The names and the signs aside, two answers either read the same or do not. */
const actOf = ({ slug: _slug, check: _check, sign: _sign, section: _section, ...rest }) => JSON.stringify(rest, (key, value) => (['order', 'yearUse'].includes(key) ? undefined : value));
const sameAct = (one, other) => actOf(one) === actOf(other);

module.exports = { allAnswers, answersFor, approveAnswer, holdAnswer, sameAct, usesFor };
