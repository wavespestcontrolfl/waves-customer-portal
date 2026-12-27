'use strict';

// What to do about each problem Diagnose can name (owner 2026-12-27). One row per approved Pest ID entry, found by the entry's own id
// and never by words. The rows are written by a script from the checked rates list; no amount is typed here. A technician sees a row
// only after the owner approves it as it reads now. Until then, and for a problem with no row, the answer is Ask Adam.
const db = require('../models/db');
const ANSWERS = require('../data/diagnose-answers.json');
const LOOK_FOR = require('../data/stop-look-for.json');
const { grassNotes } = require('../config/grass-notes');
const { approvalContentHash } = require('./species-catalog-approval');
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
  const [products, approved] = await Promise.all([productsByName(rows), approvals().select('slug', 'content_hash')]);
  const hashes = new Map(approved.map((row) => [row.slug, row.content_hash]));
  return rows.map((row) => ({ row, entry: approvedStaffEntry(row.slug) })).filter(({ entry }) => entry).map(({ row, entry }) => ({
    ...shape(row, products), name: entry.common_name, section: sectionOf(row.slug), photo: staffEntry(entry, []).libraryPhotos[0] || null, approved: hashes.get(row.slug) === row.hash,
  }));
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

module.exports = { allAnswers, approveAnswer, holdAnswer };
