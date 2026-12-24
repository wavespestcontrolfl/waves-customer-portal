/**
 * Intelligence Bar: save a whole shelf walk on one card
 * server/services/intelligence-bar/shelf-count-tools.js
 *
 * Owner 2026-12-23 ("ok build steps"): he says several counts, one card saves them all. Every line is an adjust_stock
 * correction through the same writer (inventory-operations.js), all in one transaction, so a count that changed since the
 * card saves none of them. Stock always shows a card (owner ruling), on every login.
 *
 * The model only quotes. The server reads the product, the amount and the unit from the quoted words (shelf-count-words.js),
 * and a line is saved only when they name one product and one amount that fits the product's record. Anything else comes
 * back in `needs_answer` with the question to ask, and the card says it is not saved.
 */
const db = require('../../models/db');
const inventory = require('../inventory-operations');
const { parsePackIntoUnit, unitLabel } = require('../inventory-order-sizes');
const { packageMeasureClash, parsePackSize } = require('../product-costing');
const { describeInventoryConversion, normalizeInventoryUnit, unitDefinition } = require('../inventory-units');
const { AMOUNT_RE, ANALYSIS_RE, SMALL_WORDS, aroundCounts, readAmount, strengthsIn, unknownIn } = require('../shelf-count-words');

const { GENERIC_PRODUCT_WORDS } = require('./procurement-tools');

const MAX_COUNTS = 40;

const SHELF_COUNT_TOOLS = [
  {
    name: 'save_shelf_counts',
    description: `Save SEVERAL physical shelf counts on one card. Use it whenever the operator reads off counts for two or more products ("Talak, a jug and a half. Heritage WDG, two bags. Merit, 40 ounces"). Your call returns a preview; one tap saves every count together. For a single product, or stock bought or written off, use adjust_stock.
Pass every count of their message, unclear ones too, each as their exact words in \`said\`: the product and its whole amount, and nothing about another product. The server reads the amount from those words, so never convert, add up, correct or leave out any.
Counts that come back in needs_answer are NOT saved; the others are on the card. Ask those questions together and have the operator say each product with its whole amount again ("Zorvex TL, 3 gallons"). Then call again with only the counts of that new message: they get their own card. If the same question comes back twice, save that one with adjust_stock.`,
    input_schema: {
      type: 'object',
      properties: {
        counts: {
          type: 'array', minItems: 1, maxItems: MAX_COUNTS,
          items: {
            type: 'object',
            properties: {
              said: { type: 'string', description: "The operator's exact words naming the product and how much, copied from their message" },
            },
            required: ['said'],
          },
        },
      },
      required: ['counts'],
    },
  },
];

// Words that never tell one product from another, and the unit words of an amount.
const COMMON_WORDS = new Set(['the', 'of', 'and', 'a', 'an', 'we', 'have', 'is', 'on', 'shelf', 'left', 'with', 'lesco', 'insecticide', 'termiticide', 'fungicide',
  'herbicide', 'fertilizer', 'granular', 'liquid', 'concentrate', 'professional', 'control', 'bait', 'turfgrass', 'plus', 'count', 'about', 'half', 'full',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'bag', 'bags', 'jug', 'jugs', 'bottle', 'bottles', 'tube', 'tubes', 'box', 'boxes', 'can', 'cans',
  'container', 'containers', 'case', 'cases', 'pail', 'oz', 'ounce', 'ounces', 'gal', 'gallon', 'gallons', 'lb', 'lbs', 'pound', 'pounds', 'quart', 'quarts', 'pint', 'pints', 'fl', 'fluid']);

// What identifies a product in a name or in speech: its words, and a fertilizer's analysis ("24-0-11") as one piece.
function identityOf(text) {
  const raw = String(text || '').toLowerCase();
  const analysis = (raw.match(ANALYSIS_RE) || []).map((run) => run.replace(/[\s-]+/g, '-'));
  const words = raw.replace(ANALYSIS_RE, ' ').split(/[^a-z0-9.]+/).map((word) => word.replace(/^\.+|\.+$/g, '')).filter((word) => /[a-z]/.test(word) && !COMMON_WORDS.has(word));
  return new Set([...analysis, ...words]);
}

// The active products the words fit best. More than one means the words do not choose between them.
function productsSaid(said, catalog) {
  // "I have 2 gallons" does not name "I/T": a small word or a lone letter never picks a product.
  const heard = new Set([...identityOf(String(said).replace(AMOUNT_RE, ' '))].filter((word) => word.length > 1 && !SMALL_WORDS.has(word)));
  const score = (names) => Math.max(...names.map((name) => [...identityOf(name)].filter((word) => heard.has(word)).length));
  const scored = catalog.map((product) => ({ product, score: score(product.names) }));
  // "Gel, two tubes" names no product, even when only one gel is on file.
  const best = [...heard].every((word) => GENERIC_PRODUCT_WORDS.has(word)) ? 0 : Math.max(0, ...scored.map((row) => row.score));
  return best ? scored.filter((row) => row.score === best).map((row) => row.product) : [];
}

async function loadCatalog() {
  const products = await db('products_catalog').where({ active: true }).orderBy('name').orderBy('id')
    .select('id', 'name', 'container_size', 'inventory_unit', 'inventory_on_hand');
  const aliases = await db('product_aliases').select('product_id', 'alias_name');
  return products.map((product) => ({ ...product, names: [product.name, ...aliases.filter((a) => a.product_id === product.id).map((a) => a.alias_name)] }));
}

const onHandText = (product) => (product.inventory_on_hand == null ? 'never counted' : `${Number(product.inventory_on_hand)} ${unitLabel(product.inventory_unit)} on file`);
const question = (count, ask, extra = {}) => ({ said: count.said, ask, ...extra });

// Words that name another product as well ("Heritage, two bags, Merit"), or an analysis that is not this product's: the
// amount beside them may not be this product's either.
function namesAnother(count, product, catalog) {
  const own = identityOf(product.names.join(' ; '));
  const extra = [...identityOf(count.said.replace(AMOUNT_RE, ' '))].filter((word) => word.length > 2 && !own.has(word));
  return extra.some((word) => /^\d+-\d+-\d+$|^[a-z]+\d/.test(word) || catalog.some((other) => identityOf(other.names.join(' ; ')).has(word)));
}

// "Taurus 20%" is not the 9.1% on file: a strength or a formulation they said must be in the product's own names.
function strengthFits(count, product) {
  const own = strengthsIn(product.names.join(' ; '));
  return [...strengthsIn(count.said.replace(AMOUNT_RE, ' '))].every((said) => own.has(said));
}

function chooseProduct(count, catalog) {
  const named = productsSaid(count.said, catalog);
  const matches = named.filter((product) => strengthFits(count, product) && !namesAnother(count, product, catalog));
  if (matches.length === 1) return { product: matches[0] };
  const maybe = (matches.length ? matches : named).map((product) => product.id);
  if (matches.length) return { maybe, problem: question(count, 'Which one?', { choices: matches.slice(0, 6).map((p) => ({ name: p.name, size: p.container_size || null, now: onHandText(p) })) }) };
  if (named.length) return { maybe, problem: question(count, 'Those words do not match one product on file. Which one is it?', { choices: named.slice(0, 5).map((p) => p.name) }) };
  return { problem: question(count, 'No product on file fits those words. Which product is it?') };
}

// A package unit the stock record cannot hold ("25 gm") is no unit here, so he is asked for ounces, pounds or pieces.
function unitOnFile(product) {
  if (product.inventory_unit) return normalizeInventoryUnit(product.inventory_unit);
  const unit = parsePackSize(product.container_size)?.unit;
  return unitDefinition(unit) ? unit : null;
}

// Weight for a product kept by volume, or the other way round, on file or on the package.
const unitFits = (product, unit) => !packageMeasureClash(product, unit) && (!unitOnFile(product) || describeInventoryConversion(1, unit, unitOnFile(product)).convertible);

// A first count decides how the product is kept, and "oz" alone does not say weight or fluid.
function unclearOunces(product, said) {
  const unit = said === 'container' ? unitOnFile(product) : said;
  return Boolean(unit) && !product.inventory_unit && unitDefinition(unit).dimension === 'ambiguous';
}

// Rounded only to be read: the stock writer rounds once, after it converts, so a third of a gallon is 42.6667 fl oz.
const plain = (amount) => Number(amount.toPrecision(5));

function containerAmount(count, product, { amount, size }) {
  const unit = unitOnFile(product);
  // "4 x 30 g", "4 tubes / 30 g" and "2 x 1 gal jugs" are a box of several: "two" of it could be boxes or jugs.
  const onFile = String(product.container_size || '');
  const several = (onFile.match(/\d+(?:\.\d+)?/g) || []).length > 1 || /\b(?:x|case|box|pack|of)\b/i.test(onFile);
  const read = unit && !several ? parsePackIntoUnit(product.container_size, unit) : null;
  // A "4 tubes" pack counted in pieces: "two tubes" may be two pieces or two packs.
  const pack = unit === 'each' && read?.amount !== 1 ? null : read;
  if (!pack) return { problem: question(count, `How much is that in ${unit ? unitLabel(unit) : 'ounces, pounds or pieces'}? The size of one ${product.name} container isn't clear on file.`) };
  if (size && (!unitFits(product, size.unit) || parsePackIntoUnit(`${size.amount} ${size.unit}`, unit)?.amount !== pack.amount)) return { problem: question(count, `The container on file is ${pack.label}. How much is there in total?`) };
  return { setTotal: amount * pack.amount, unit, entered: `${plain(amount)} × ${pack.label}` };
}

const UNCLEAR = {
  none: () => 'How much is there?',
  several: () => 'Those words hold more than one amount. How much is there in total?',
  words: (said) => `"${said.words}" is not clear in that count. How much is there?`,
};
// What to ask when the unit he said cannot be this product's.
function unitQuestion(count, product, unit, counted) {
  // "Dylox 10G" is a formulation: a bare G or L is an amount only for a product counted that way.
  if (/^[gl]$/.test(unit) && unit !== unitOnFile(product) && /\d\s*[gl]\b/i.test(count.said)) return `Is "${unit.toUpperCase()}" ${unit === 'g' ? 'grams' : 'liters'}, or part of the product's name? Say the amount with the unit in full.`;
  return unitFits(product, unit) ? null : `${unitLabel(unit)} doesn't fit this product.${counted} How much is that?`;
}

function countedAmount(count, product) {
  const said = readAmount(count.said, product.names);
  const counted = product.inventory_unit ? ` ${product.name} is counted in ${unitLabel(product.inventory_unit)}.` : '';
  if (UNCLEAR[said.ask]) return { problem: question(count, UNCLEAR[said.ask](said)) };
  // An empty shelf needs no unit, and a product counted in pieces needs none either.
  const unit = said.unit || (!said.words && (said.amount === 0 || product.inventory_unit === 'each') ? normalizeInventoryUnit(product.inventory_unit) : null);
  if (!unit) return { problem: question(count, `${said.amount} of what?${counted}`) };
  if (unclearOunces(product, unit)) return { problem: question(count, 'Is that by weight or fluid ounces?') };
  if (unit === 'container') return containerAmount(count, product, said);
  const ask = unitQuestion(count, product, unit, counted);
  if (ask) return { problem: question(count, ask) };
  return { setTotal: said.amount, unit, entered: `${plain(said.amount)} ${unitLabel(unit)}` };
}

const fieldsFor = (line) => ({ movementType: 'correction', setTotal: line.setTotal, unit: line.unit, reason: 'Shelf count', note: `Shelf walk: ${line.entered}` });

// One line of the card, or why it cannot be saved yet. `product` is set once the words chose one.
async function readCount(count, catalog) {
  const { product, problem, maybe } = chooseProduct(count, catalog);
  if (problem) return { problem, maybe };
  const amount = countedAmount(count, product);
  if (amount.problem) return { product, ...amount };
  const line = { product_id: product.id, product: product.name, said: count.said, ...amount };
  try {
    const preview = await inventory.previewStockAdjustment(product.id, fieldsFor(line));
    return { product, line: { ...line, before: preview.was_untracked ? null : preview.stock_before, after: preview.stock_after, counted_in: preview.unit, warning: preview.warning || null, version: preview._version } };
  } catch (err) {
    if (/unchanged/i.test(err.message)) return { product, same: product.name };
    if (!err.isOperational) throw err;
    return { product, problem: question(count, `${err.message}. How much is there?`) };
  }
}

// The same product counted twice (shelf and truck) could mean add them or replace the first, whatever each count came to.
function withoutRepeats(read, counts) {
  const times = new Map();
  // A count that may be this product ("Quillrite, 1 bag" after "Quillrite WDG, 2 bags") makes its total unclear as well.
  for (const id of read.flatMap(({ product, maybe }) => (product ? [product.id] : maybe || []))) times.set(id, (times.get(id) || 0) + 1);
  return read.map((row, i) => (row.product && times.get(row.product.id) > 1
    ? { problem: question(counts[i], `${row.product.name} may be counted more than once. What is the total?`) } : row));
}

// "We bought ..." may cover the counts after it, and "no, one jug" or "plus half a jug" changes the one before. So one count
// that names no product, or holds a word nobody here knows, stops the whole card.
function notACount(counts, catalog) {
  const known = new Set([...COMMON_WORDS, ...catalog.flatMap((product) => product.names.join(' ').toLowerCase().match(/\p{L}+/gu) || [])]);
  for (const { said } of counts) {
    const unknown = unknownIn(said, known);
    if (unknown) return `"${unknown}" in "${said}" could change these counts`;
    if (!productsSaid(said, catalog).length) return `"${said}" names no product on file, so it may belong to another count`;
  }
  return null;
}
async function previewCounts(input) {
  const counts = Array.isArray(input.counts) ? input.counts.slice(0, MAX_COUNTS + 1) : [];
  if (!counts.length || counts.length > MAX_COUNTS) return { error: `Pass 1 to ${MAX_COUNTS} counts.`, code: 'invalid_input' };
  const catalog = await loadCatalog();
  const asked = counts.map((raw) => ({ ...raw, said: String(raw?.said || '').trim() }));
  const stop = notACount(asked, catalog);
  if (stop) return { error: `${stop}, so no count was saved. Copy each count whole, its product and all of its amount together; if they named no product, ask which one. For a purchase, a use, a correction or stock in a truck, ask for the total on hand now.`, code: 'invalid_input' };
  const read = [];
  for (const count of asked) read.push(await readCount(count, catalog));
  const checked = withoutRepeats(read, asked);
  const lines = checked.map((row) => row.line).filter(Boolean);
  const needsAnswer = checked.map((row) => row.problem).filter(Boolean);
  const same = checked.map((row) => row.same).filter(Boolean);
  if (!lines.length) {
    return { error: needsAnswer.length ? 'No count was saved: each one needs an answer first.' : 'Every count already matches what is on file, so there is nothing to save.',
      code: needsAnswer.length ? 'needs_answer' : 'nothing_to_save', needs_answer: needsAnswer, already_right: same };
  }
  return { preview: true, tool: 'save_shelf_counts', lines: lines.map(({ version, ...line }) => line), needs_answer: needsAnswer, already_right: same, quotes: asked.map((count) => count.said),
    _version: lines.map(({ product_id, setTotal, unit, entered, version }) => ({ product_id, setTotal, unit, entered, version })),
    note: 'PREVIEW ONLY: nothing is saved yet. Ask every needs_answer question; those counts are not on the card.' };
}

// The operator's own message must be these counts and nothing that could change them. A card shown again (`grounded`) was
// checked when it was first made, and its stored words are read afresh against the products.
function groundedInWords({ preview, prompt, grounded }) {
  if (grounded) return {};
  const { missing, words = [] } = aroundCounts(prompt, preview.quotes);
  if (missing === undefined && !words.length) return {};
  const problem = missing !== undefined ? `"${missing}" is not in the operator's message.` : `The operator's message also says "${words.join(' ')}", which is in no count and could change one.`;
  return { failed: true, modelResult: { error: `${problem} No count was saved. Copy every count in full from their latest message; if other words remain, ask them to say only what is on the shelf now. A purchase, a use or a write-off goes to adjust_stock.`, code: 'target_clarification_required' } };
}

async function saveCounts(input, context) {
  const approved = input._verified_shelf_version;
  if (!context.isAdmin || !Array.isArray(approved) || !approved.length) return { success: false, written: false, code: 'approval_required', error: 'A fresh administrator confirmation is required. No count was saved.' };
  try {
    const saved = await db.transaction(async (trx) => {
      const results = [];
      // One fixed order, so two people saving the same shelf never wait on each other.
      for (const line of [...approved].sort((a, b) => (a.product_id < b.product_id ? -1 : 1))) {
        results.push(await inventory.adjustStock(line.product_id, fieldsFor(line), { trx, actorId: context.technicianId, expectedVersion: line.version, source: 'intelligence_bar_shelf_walk' }));
      }
      return results;
    });
    return { success: true, state: 'completed',
      saved: saved.map(({ product, movement }) => ({ product: product.name, on_hand: Number(movement.stock_after), unit: movement.unit, movement_id: movement.id })),
      verification: { persisted: saved.every((row) => row.verification.stock_match), counts: saved.length },
      receipt: { label: 'Stock counts saved', summary: `${saved.length} ${saved.length === 1 ? 'product' : 'products'} counted.`, href: '/admin/inventory?tab=products' } };
  } catch (err) {
    if (!err.isOperational) throw err;
    return { success: false, written: false, code: err.code, preview_changed: err.code === 'preview_changed', error: `${err.message} No count was saved.` };
  }
}

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const amount = (value, line) => (value == null ? 'never counted' : `${value} ${unitLabel(line.counted_in)}`);
  const push = (text) => ({ kind: 'operational', text });
  return [
    ...preview.lines.map((line) => push(`${line.product}: ${amount(line.before, line)} → ${amount(line.after, line)} (${line.entered}, from "${line.said}")`)),
    ...preview.lines.filter((line) => line.warning).map((line) => push(`${line.product}: ${line.warning}`)),
    ...preview.lines.filter((line) => line.before == null).map((line) => push(`First count for ${line.product}: from now on, jobs take what they use off this number.`)),
    ...preview.needs_answer.map((row) => push(`Not saved yet: "${row.said}". ${row.ask}`)),
    ...(preview.already_right.length ? [push(`Already right: ${preview.already_right.join(', ')}`)] : []),
  ];
}

async function executeShelfCountTool(toolName, input = {}, context = {}) {
  if (toolName !== 'save_shelf_counts') return { error: `Unknown tool: ${toolName}` };
  return context.confirmed ? saveCounts(input, context) : previewCounts(input);
}

module.exports = { SHELF_COUNT_TOOLS, executeShelfCountTool, cardLines, groundedInWords };
