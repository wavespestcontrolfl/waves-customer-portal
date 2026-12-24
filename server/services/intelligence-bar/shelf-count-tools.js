/**
 * Intelligence Bar: save a whole shelf walk on one card
 * server/services/intelligence-bar/shelf-count-tools.js
 *
 * Owner 2026-12-23 ("ok build steps"): he says several counts, one card saves them all. Every line is an adjust_stock
 * correction through the same writer (inventory-operations.js), all in one transaction, so a count that changed since the
 * card saves none of them. Stock always shows a card (owner ruling), on every login.
 *
 * A line is saved only when the operator's own words name its product and its unit fits the product's record. Anything
 * else comes back in `needs_answer` with the question to ask, and the card says it is not saved.
 */
const db = require('../../models/db');
const inventory = require('../inventory-operations');
const { parsePackIntoUnit, unitLabel } = require('../inventory-order-sizes');
const { parseMultipackItemCount, parsePackSize } = require('../product-costing');
const { describeInventoryConversion, normalizeInventoryUnit, unitDefinition } = require('../inventory-units');
const { AMOUNT_RE, ANALYSIS_RE, amountsSaid, strengthsIn, unitStem, unitsSaid } = require('../shelf-count-words');

const MAX_COUNTS = 40;
const CONTAINER = 'container';

const SHELF_COUNT_TOOLS = [
  {
    name: 'save_shelf_counts',
    description: `Save SEVERAL physical shelf counts on one card. Use it whenever the operator reads off counts for two or more products ("Talak, a jug and a half. Heritage WDG, two bags. Merit, 40 ounces"). Your call returns a preview; one tap saves every count together. For a single product, or stock bought or written off, use adjust_stock.
For each count: \`said\` = the operator's exact words for that product and its amount, copied from their message (when the amount came in a later message, copy those words into \`said_amount\`); \`amount\` and \`unit\` = what they said. Whole or part containers ("a jug and a half", "two bags") are unit "${CONTAINER}" with amount 1.5 or 2: the server multiplies by the container size on file, never you.
Never guess an amount, a unit or a product. Leave \`unit\` out when they gave none. Counts that come back in needs_answer are NOT saved: ask those questions together, then call again with every count, using the words of the reply. When they answer several at once, each \`said_amount\` must name its product ("Merit, 40 ounces"). Pass product_id only for a product the operator picked, with their reply in \`said_pick\`.`,
    input_schema: {
      type: 'object',
      properties: {
        counts: {
          type: 'array', minItems: 1, maxItems: MAX_COUNTS,
          items: {
            type: 'object',
            properties: {
              said: { type: 'string', description: "The operator's exact words naming the product and how much, copied from their message" },
              said_amount: { type: 'string', description: 'Their exact words for the amount, only when they gave it in another message' },
              amount: { type: 'number', description: 'How much is on the shelf now, not a change' },
              unit: { type: 'string', description: `fl_oz, gal, qt, pt, oz, lb, g, each, or "${CONTAINER}" for jugs, bags, bottles, tubes and boxes` },
              product_id: { type: 'string', format: 'uuid', description: 'Only when the operator picked between products with the same words' },
              said_pick: { type: 'string', description: 'Their exact words picking that product, from their reply' },
            },
            required: ['said', 'amount'],
          },
        },
      },
      required: ['counts'],
    },
  },
];

// Words that never tell one product from another, and the unit words of an amount.
const COMMON_WORDS = new Set(['the', 'of', 'and', 'a', 'an', 'we', 'have', 'got', 'is', 'on', 'shelf', 'left', 'with', 'lesco', 'insecticide', 'termiticide', 'fungicide',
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
  const heard = identityOf(String(said).replace(AMOUNT_RE, ' '));
  const score = (names) => Math.max(...names.map((name) => [...identityOf(name)].filter((word) => heard.has(word)).length));
  const scored = catalog.map((product) => ({ product, score: score(product.names) }));
  const best = Math.max(0, ...scored.map((row) => row.score));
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
  return extra.some((word) => /^\d+-\d+-\d+$/.test(word) || catalog.some((other) => identityOf(other.names.join(' ; ')).has(word)));
}

// "Taurus 20%" is not the 9.1% on file: a strength or a formulation they said must be in the product's own names.
function strengthFits(count, product) {
  const own = strengthsIn(product.names.join(' ; '));
  return [...strengthsIn(count.said.replace(AMOUNT_RE, ' '))].every((said) => own.has(said));
}

function chooseProduct(count, catalog) {
  const named = productsSaid(count.said, catalog);
  const matches = named.filter((product) => strengthFits(count, product) && !namesAnother(count, product, catalog));
  if (named.length && !matches.length) return { problem: question(count, 'Those words do not match one product on file. Which one is it?', { choices: named.slice(0, 5).map((p) => p.name) }) };
  if (!matches.length) return { problem: question(count, 'No product on file fits those words. Which product is it?') };
  const picked = matches.find((product) => product.id === count.product_id);
  if (count.product_id && !picked) return { problem: question(count, 'Those words name a different product. Which one is it?', { choices: matches.slice(0, 5).map((p) => p.name) }) };
  if (matches.length > 1 && !(picked && count.said_pick)) {
    return { problem: question(count, 'Which one?', { choices: matches.slice(0, 6).map((p) => ({ product_id: p.id, name: p.name, size: p.container_size || null, now: onHandText(p) })) }) };
  }
  return { product: picked || matches[0], alsoFits: matches.length - 1 };
}

function containerAmount(count, product) {
  const unit = normalizeInventoryUnit(product.inventory_unit) || parsePackSize(product.container_size)?.unit;
  // "4 x 30 g" and "4 tubes / 30 g" are a box of four: "two" of it could be boxes or tubes.
  const pack = unit && !parseMultipackItemCount(product.container_size) ? parsePackIntoUnit(product.container_size, unit) : null;
  if (!pack) return { problem: question(count, `How much is that in ${unit ? unitLabel(unit) : 'ounces, pounds or pieces'}? The size of one ${product.name} container isn't clear on file.`) };
  return { setTotal: Number((count.amount * pack.amount).toFixed(4)), unit, entered: `${count.amount} × ${pack.label}` };
}

// The amount and the unit must be in the operator's words, not only the product.
function amountNotSaid(count, product) {
  const words = `${count.said} ; ${count.said_amount || ''}`;
  const units = unitsSaid(words);
  return !amountsSaid(words, strengthsIn(product.names.join(' ; '))).has(count.amount) || (count.unit && units.size > 0 && !units.has(unitStem(count.unit)));
}

// The unit they said. None said: an empty shelf needs none, and pieces are what a product counted in pieces has.
function unitMeant(count, product) {
  if (count.amount === 0 && product.inventory_unit) return normalizeInventoryUnit(product.inventory_unit);
  const words = unitsSaid(`${count.said} ; ${count.said_amount || ''}`);
  const unit = normalizeInventoryUnit(count.unit);
  return words.size > 0 || (unit === 'each' && product.inventory_unit === 'each') ? unit : null;
}

function countedAmount(count, product) {
  if (!Number.isFinite(count.amount) || count.amount < 0) return { problem: question(count, 'How much is there?') };
  if (amountNotSaid(count, product)) return { problem: question(count, `Those words don't say ${count.amount}${count.unit ? ` ${unitLabel(count.unit)}` : ''}. How much is there?`) };
  const unit = unitMeant(count, product);
  const counted = product.inventory_unit ? ` ${product.name} is counted in ${unitLabel(product.inventory_unit)}.` : '';
  if (!unit) return { problem: question(count, `${count.amount} of what?${counted}`) };
  if (unit === CONTAINER) return containerAmount(count, product);
  if (!unitDefinition(unit) || (!product.inventory_unit && unitDefinition(unit).dimension === 'ambiguous')) {
    return { problem: question(count, `Is that by weight or fluid ounces?${counted}`) };
  }
  if (product.inventory_unit && !describeInventoryConversion(1, unit, product.inventory_unit).convertible) {
    return { problem: question(count, `${unitLabel(unit)} doesn't fit this product.${counted} How much is that?`) };
  }
  return { setTotal: count.amount, unit, entered: `${count.amount} ${unitLabel(unit)}` };
}

const fieldsFor = (line) => ({ movementType: 'correction', setTotal: line.setTotal, unit: line.unit, reason: 'Shelf count', note: `Shelf walk: ${line.entered}` });

// One line of the card, or why it cannot be saved yet. `product` is set once the words chose one.
async function readCount(count, catalog) {
  const { product, alsoFits, problem } = chooseProduct(count, catalog);
  if (problem) return { problem };
  const amount = countedAmount(count, product);
  if (amount.problem) return { product, ...amount };
  const line = { product_id: product.id, product: product.name, said: count.said, said_amount: count.said_amount || null, said_pick: alsoFits > 0 ? count.said_pick : null,
    amount_names_product: count.said_amount ? chooseProduct({ ...count, said: count.said_amount }, catalog).product?.id === product.id : null, ...amount, other_products_fit: alsoFits > 0 };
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
  for (const { product } of read) if (product) times.set(product.id, (times.get(product.id) || 0) + 1);
  return read.map((row, i) => (row.product && times.get(row.product.id) > 1
    ? { problem: question(counts[i], `${row.product.name} was counted more than once. What is the total?`) } : row));
}

async function previewCounts(input) {
  const counts = Array.isArray(input.counts) ? input.counts.slice(0, MAX_COUNTS + 1) : [];
  if (!counts.length || counts.length > MAX_COUNTS) return { error: `Pass 1 to ${MAX_COUNTS} counts.`, code: 'invalid_input' };
  const catalog = await loadCatalog();
  const asked = counts.map((raw) => ({ ...raw, said: String(raw?.said || '').trim(), amount: Number(raw?.amount ?? NaN) }));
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
  return { preview: true, tool: 'save_shelf_counts', lines: lines.map(({ version, ...line }) => line), needs_answer: needsAnswer, already_right: same,
    _version: lines.map(({ product_id, setTotal, unit, entered, version }) => ({ product_id, setTotal, unit, entered, version })),
    note: 'PREVIEW ONLY: nothing is saved yet. Ask every needs_answer question; those counts are not on the card.' };
}

const plain = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
const holds = (text, words) => ` ${text} `.includes(` ${plain(words)} `);

// The words of a line that are not the operator's, or that do not belong to it. A pick comes from another message than the count.
// An amount on its own names its product, or is a whole message and the only one: two amounts can never trade places.
function notTheirs(line, lines, texts) {
  if (!texts.some((text) => holds(text, line.said))) return line.said;
  const replied = texts.some((text, i) => holds(text, line.said_pick) && texts.some((other, j) => i !== j && holds(other, line.said)));
  if (line.said_pick && !replied) return line.said_pick;
  if (!line.said_amount) return null;
  const alone = lines.filter((other) => other.said_amount).length === 1;
  const theirs = texts.some((text) => holds(text, line.said_amount) && (line.amount_names_product || (alone && text === plain(line.said_amount))));
  return theirs ? null : line.said_amount;
}

// The operator's own words must hold every line: this message, or an earlier one of theirs on this conversation.
async function groundedInWords({ preview, prompt, actorId, threadId, threadSeq }) {
  const missing = (texts) => preview.lines.map((line) => notTheirs(line, preview.lines, texts)).find(Boolean);
  let texts = [plain(prompt)];
  if (missing(texts) && Number.isInteger(threadSeq)) {
    const turns = await require('./threads').recentOperatorTurns(actorId, threadId, { limit: 5, maxAgeMinutes: 30, maxSeq: threadSeq });
    texts = [...texts, ...turns.map(plain)];
  }
  const words = missing(texts);
  return words ? { failed: true, modelResult: { error: `"${words}" is not in the operator's own words for that count, so no count was saved. Copy their exact words, each amount with its product; if they did not say it, ask.`, code: 'target_clarification_required' } } : {};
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
    ...preview.lines.map((line) => push(`${line.product}: ${amount(line.before, line)} → ${amount(line.after, line)} (${line.entered}, from "${[line.said, line.said_amount].filter(Boolean).join(' … ')}")`)),
    ...preview.lines.filter((line) => line.warning).map((line) => push(`${line.product}: ${line.warning}`)),
    ...preview.lines.filter((line) => line.other_products_fit).map((line) => push(`Check: another product also fits "${line.said}". This saves to ${line.product}.`)),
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
