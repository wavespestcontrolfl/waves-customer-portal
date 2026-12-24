/**
 * The re-service report's lead (owner 2026-12-24): one row per thing the
 * customer told us (their words, what we did, why that product), and dated
 * lines for what to expect. Pure; reservice-asks-report.js hands it entries
 * whose words and answers already passed every privacy screen.
 *
 * The copy follows the pest the customer named. "We treated for <pest> with
 * <product>" and "<pest> are listed on its EPA label" print only when the
 * reviewed label facts (config/report-product-copy.js) cover that pest;
 * otherwise the line names the product alone. Every "why" is reviewed text
 * (config/reservice-why-copy.js) and is screened again here.
 */
'use strict';

const { findReportProductCopyEntry } = require('../../config/report-product-copy');
const { RESERVICE_WHY_COPY, RESERVICE_STEP_COPY } = require('../../config/reservice-why-copy');
const { pestsNamedToday, labelFactPests, displayTerm, joinTerms, PEST_GROUPS } = require('./label-pest-facts');
const { classifyProductExpectation } = require('./pest-report-expectations');
const { customerCopyViolations } = require('./technician-report-copy');

const ADJUVANT_RE = /surfactant|adjuvant|spreader|sticker/i;
const EXPECT_DAYS = 14;
const ONE_OF = new Map(PEST_GROUPS.map((group) => [group.term, group.words[0]]));
// Seen one at a time; anything else reads "a few ants".
const SOLITARY = new Set(['spiders', 'wasps', 'cockroaches', 'centipedes']);
// Not a Southwest Florida pest (owner 2026-12-24): never named by us.
const NOT_LOCAL = /scorpion/i;
const isLocalPest = (name) => !NOT_LOCAL.test(name);

const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const plain = (term) => displayTerm(term).replace(/cockroach/g, 'roach');
const isAdjuvant = (row) => ADJUVANT_RE.test(`${row.product_category || ''} ${row.product_name || ''}`);
const entryOf = (row) => findReportProductCopyEntry({ epaReg: row.epa_reg_number || row.epa_reg || '', name: row.product_name });
const whyOf = (row) => RESERVICE_WHY_COPY[entryOf(row)?.names?.[0]] || null;
const nameOf = (row) => whyOf(row)?.name || row.product_name.trim();

function groupOf(term) {
  const last = String(term).toLowerCase().split(/[\s-]+/).pop();
  return PEST_GROUPS.find((group) => group.term === last || group.words.includes(last))?.term || null;
}

// The local pests an ask names, as the label vocabulary's fixed terms.
function namedPests(item) {
  const labels = (Array.isArray(item.pests) ? item.pests : []).filter((label) => typeof label === 'string' && isLocalPest(label));
  const { species, groups } = pestsNamedToday({ targets: labels });
  return [...species, ...groups];
}

// The words one pest takes in a sentence, or the neutral words when the ask names none or several.
function wordsFor(pests) {
  const group = pests.length === 1 ? groupOf(pests[0]) : null;
  if (!group) return { many: 'pests', one: 'a pest', noun: 'pest', few: 'a few pests' };
  const many = plain(pests[0]);
  const head = plain(ONE_OF.get(group));
  const noun = [...many.split(' ').slice(0, -1), head].join(' ');
  const one = `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`;
  return { many, one, noun, few: SOLITARY.has(group) ? `${one} or two` : `a few ${many}` };
}

// How the label (or the reviewed main use) covers one named pest: the term its label lists, true, or null.
function coverage(row, pest) {
  const entry = entryOf(row);
  if (!entry) return null;
  const group = groupOf(pest);
  const named = pest === group ? { groups: [pest] } : { species: [pest] };
  const listed = labelFactPests(entry.labelPests, named, entry.labelPestsExcept)[0];
  if (listed) return listed;
  const main = (entry.mainPests || []).map((term) => pestsNamedToday({ targets: [term] }).groups[0]);
  return pest === group && main.includes(group) ? true : null;
}

// "an ant that…" opens a sentence as "An ant that…".
const sentenceCase = (text) => text.replace(/(^|[.] )(an? )/g, (_, lead, article) => lead + capitalize(article));

// The ask names a pest our label vocabulary leaves out (mice, a pest that is not local): no product claim about it.
const namesOther = (item, pests) => !pests.length && Array.isArray(item.pests) && item.pests.length > 0;

function usedRows(answer, rows) {
  const ids = new Set((Array.isArray(answer.productIds) ? answer.productIds : []).map(String));
  const used = new Map();
  for (const row of rows) {
    if (row.product_id != null && ids.has(String(row.product_id)) && !used.has(nameOf(row))) used.set(nameOf(row), row);
  }
  return [...used.values()];
}

function treatedLine(products, pests) {
  if (!products.length) return 'We treated for this today.';
  const covered = pests.filter((pest) => products.some((row) => coverage(row, pest)));
  // One pest that no reviewed label fact covers and the line names the product only.
  const target = covered.length === pests.length && covered.length ? ` for ${joinTerms(covered.map(plain))}` : '';
  return `We treated${target} with ${joinTerms(products.map(nameOf))}.`;
}

// The first sentence: what the label says about this pest.
function labelSentence(why, row, pests) {
  const listed = pests.map((pest) => coverage(row, pest)).filter((term) => typeof term === 'string');
  const names = joinTerms([...new Set(listed.map(plain))]);
  const made = why.madeFor && pests.some((pest) => groupOf(pest) === why.madeFor) ? why.madeFor : '';
  if (made && names) return `It’s made for ${made}, and ${names} are listed on its EPA label.`;
  if (names) return `${capitalize(names)} are listed on its EPA label.`;
  return made ? `It’s made for ${made}.` : '';
}

function whyLines(row, pests) {
  const why = whyOf(row);
  if (!why) return [];
  const mine = pests.filter((pest) => coverage(row, pest));
  // The wording is about certain pests: it prints only when the customer named one of them.
  if (why.onlyFor && !mine.some((pest) => why.onlyFor.includes(groupOf(pest)))) return [];
  if (pests.length && !mine.length) return [];
  const works = sentenceCase(why.works(wordsFor(mine)));
  return [labelSentence(why, row, mine), works].filter(Boolean);
}

function whyFor(products, adjuvants, pests) {
  const reasons = products.map((row) => ({ name: nameOf(row), lines: whyLines(row, pests) })).filter((entry) => entry.lines.length);
  if (!reasons.length) return null;
  const single = reasons.length === 1;
  const lines = single ? reasons[0].lines : reasons.map(({ name, lines: own }) => `${name}: ${own.join(' ')}`);
  if (adjuvants.length) {
    lines.push(`We mixed in ${joinTerms(adjuvants.map((row) => nameOf(row).replace(/\s+nonionic surfactant$/i, '')))}, which helps the spray cover evenly and stick.`);
  }
  const { passesReportCopyScreen } = require('./report-product-copy');
  if (!lines.every((line) => passesReportCopyScreen(line) && customerCopyViolations(line).length === 0)) return null;
  return { title: single ? `Why ${reasons[0].name}` : 'Why these products', text: lines.join('\n') };
}

function dayName(serviceDate) {
  const iso = serviceDate instanceof Date ? serviceDate.toISOString() : String(serviceDate || '');
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return '';
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + EXPECT_DAYS));
  return day.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
}

const BAIT_FOR = { ant_bait: 'ants', roach_gel_bait: 'cockroaches' };

// The step wording: the products' one shared way of working, only where their labels cover every pest named.
function stepClass(treated, products, pests) {
  const classes = new Set(products.map((row) => classifyProductExpectation({ name: row.product_name })));
  const [only] = classes;
  if (classes.size !== 1 || !RESERVICE_STEP_COPY[only] || treated.some((row) => row.unknownPest)) return 'other';
  if (!pests.every((pest) => products.some((row) => coverage(row, pest)))) return 'other';
  if (BAIT_FOR[only] && !(pests.length === 1 && groupOf(pests[0]) === BAIT_FOR[only])) return 'other';
  return only;
}

// Dated lines for the treated asks. One way of working gets its own wording; a mix gets the general one.
function stepsFor(treated, serviceDate) {
  const products = treated.flatMap((row) => row.products);
  const by = dayName(serviceDate);
  if (!products.length || !by) return [];
  const pests = [...new Set(treated.flatMap((row) => row.pests))];
  const words = wordsFor(pests);
  const copy = RESERVICE_STEP_COPY[stepClass(treated, products, pests)];
  const steps = [
    { when: 'Next few days', text: sentenceCase(copy.soon(words)) },
    { when: `By ${by}`, text: sentenceCase(copy.later(words)) },
    { when: `After ${by}`, text: `If you’re still seeing ${pests.length === 1 ? words.many : 'activity'}, tell us.` },
  ];
  return steps.every((step) => customerCopyViolations(step.text).length === 0) ? steps : [];
}

function headlineFor(entries) {
  if (entries.length > 1) return `we came back for the ${entries.length} things you sent us`;
  const pests = namedPests(entries[0].item);
  if (entries[0].item.kind === 'question' || !pests.length) return 'we came back for what you sent us';
  return `we came back for the ${joinTerms(pests.map(plain))}`;
}

function itemLabel(item, dayOf) {
  return [item.kind === 'question' ? 'You asked' : 'You told us', dayOf(item.at)].filter(Boolean).join(' · ');
}

/**
 * `{ headline, items, expectationSteps }` for a pest re-service, or null.
 *
 * @param {Array<{item, answer, words, line}>} entries  shown entries: screened words (or '') and the fixed line for
 *   every answer but `treated` (null = that row does not print)
 * @param {{rows: Array, serviceDate: *, copyOn: boolean, dayOf: Function, lane: string}} context
 */
function buildReserviceLead(entries, { rows, serviceDate, copyOn, dayOf, lane }) {
  if (lane !== 'pest') return null;
  const treated = [];
  const reasons = new Set();
  const items = entries.map(({ item, answer, words, line }) => {
    const base = { label: itemLabel(item, dayOf), words: words || null };
    if (answer.answer !== 'treated') return line ? { ...base, line, why: null } : null;
    const pests = namedPests(item);
    const used = usedRows(answer, rows);
    const products = used.filter((row) => !isAdjuvant(row));
    const unknownPest = namesOther(item, pests);
    treated.push({ pests, products, unknownPest });
    const why = copyOn && !unknownPest ? whyFor(products, used.filter(isAdjuvant), pests) : null;
    // Two asks with the same answer explain it once.
    const fresh = why && !reasons.has(why.text) ? why : null;
    if (fresh) reasons.add(fresh.text);
    return { ...base, line: treatedLine(products, pests), why: fresh };
  }).filter(Boolean);
  if (!items.length) return null;
  return { headline: headlineFor(entries), items, expectationSteps: stepsFor(treated, serviceDate) };
}

module.exports = { buildReserviceLead, isLocalPest };
