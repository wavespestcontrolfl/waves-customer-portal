'use strict';

/**
 * Lawn assessment cards, steps 5 and 6: word the findings for the homeowner and
 * run the fixed checks. The writer sees no photo and no staff note. It picks what
 * we do from ids the code offers (facts.js); an id that was not offered is
 * dropped. A line that fails a check goes back once with the reason. If a finding
 * still fails, there are no cards and the caller runs today's cautious report.
 */

const { dispatch, rejectCall } = require('../llm/call');
const { object, listOf, text, clip } = require('./look');
const { ACTIONS, TIPS, GRASS_NAMES } = require('./facts');
const { LIMITS, REASONS, lineViolations, findingViolations } = require('./checks');

const WRITE_TIMEOUT_MS = 60_000;
const WRITE_MAX_TOKENS = 4000;
const MAX_ACTIONS = 5;
const MAX_TIPS = 4;

const WRITE_SYSTEM = `You write a short lawn assessment for a homeowner in Southwest Florida. You get findings that were already checked against the photos. Word them. Add nothing.

Write the way a friendly, honest neighbor who knows grass would talk: short everyday words, short sentences, "your lawn". No jargon, no hype, no scare words, no exclamation marks, no dashes.

headline: how the lawn is doing overall, good news first when there is any. It is printed after the homeowner's name, so start with "your". Under ${LIMITS.headline} characters, no period.
intro: one or two sentences on what matters most and why it comes first. Under ${LIMITS.intro} characters.
findings: one for each finding you are given, in the same order, with its "n".
- title: what is wrong and where, no cause. Under ${LIMITS.title} characters, no period.
- see: one to three sentences on what the photos show, and nothing else. No cause and no plant or grass name other than the lawn's own grass. Under ${LIMITS.see} characters.
- could_be: two sentences. The first starts "It could be" and only lists the one to three causes, most likely first, joined by "or": "It could be dry soil, chinch bugs or a dull mower blade." Never "and" between causes, and no "which", "that" or "because" after one. The second says what in the photo points that way or what a close look would settle, and names no cause, pest, disease or weed again: "The edges by the pavement fade first." Do not end every finding with the same words. Under ${LIMITS.could_be} characters.
- photo_id: the finding's clearest photo. second_photo_id: another of its photos when it shows something more, else "".
- action_ids: from "actions", what we would do about this finding on a first visit, in order. One to ${MAX_ACTIONS}. Checking comes before treating. Every cause you name needs its check: the roots for a root disease or sod that has not rooted, the blades for any other disease, insects for an insect.
tip_ids: from "tips", up to ${MAX_TIPS} things the homeowner can do now that fit these findings.

Never write in any line: a price, a product or brand name, a measurement or percent, a score, how sure you are, a promise or guarantee, the word "safe", what we will do or treat (that is what action_ids are for), or any advice about how much or when to water. Never say who is to blame. Mention new sod only when "new_sod" is given.
"guidance" is general reference text. Use it to explain a cause plainly. It is not evidence that anything is on this lawn.`;

const schemaFor = (allowed, findings) => object({
  headline: text,
  intro: text,
  findings: listOf(object({
    n: { type: 'integer' }, title: text, see: text, could_be: text, photo_id: text, second_photo_id: text,
    action_ids: listOf(findings.length ? { type: 'string', enum: allowed.actionIds } : text),
  })),
  tip_ids: listOf({ type: 'string', enum: allowed.tipIds }),
});

const wordsOf = (table, ids) => ids.map((id) => ({ id, means: table[id].text || table[id].say || `We check ${table[id].check}.` }));

function brief({ findings, good, grass, sod, allowed }) {
  return JSON.stringify({
    lawn_grass: GRASS_NAMES[grass] || 'not known',
    ...(sod ? { new_sod: { weeks_ago: Math.floor(sod.days_since / 7), covers: { whole: 'the whole lawn', part: 'part of the lawn' }[sod.covers] || 'not recorded' } } : {}),
    looks_good: good,
    findings: findings.map((finding, index) => ({ n: index + 1, problem: finding.problem, seen: finding.seen.map(({ what, where }) => ({ what, where })), causes: finding.causes, photo_ids: finding.photo_ids, guidance: finding.guidance })),
    actions: wordsOf(ACTIONS, allowed.actionIds),
    tips: wordsOf(TIPS, allowed.tipIds.filter((id) => TIPS[id].text)),
  });
}

const photoIndex = (photoId) => Number(photoId.slice('photo-'.length)) - 1;

// What the model wrote, with every id it may not use dropped.
function readFinding(raw, finding, allowed) {
  const offered = new Set(allowed.actionIds);
  const lead = finding.photo_ids.includes(raw.photo_id) ? raw.photo_id : finding.photo_ids[0];
  const second = raw.second_photo_id !== lead && finding.photo_ids.includes(raw.second_photo_id) ? raw.second_photo_id : null;
  return {
    title: clip(raw.title, 400).replace(/\.$/, ''),
    see: clip(raw.see, 800),
    could_be: clip(raw.could_be, 800),
    action_ids: [...new Set(raw.action_ids || [])].filter((id) => offered.has(id)).slice(0, MAX_ACTIONS),
    photos: [lead, second].filter(Boolean).map(photoIndex),
  };
}

// { cards, problems }: problems are the refused lines, by the names the model knows them.
function readCards(json, { findings, allowed, checks }) {
  const byNumber = new Map((Array.isArray(json?.findings) ? json.findings : []).map((item) => [Number(item?.n), item]));
  const problems = {};
  const written = findings.map((finding, index) => {
    const raw = byNumber.get(index + 1);
    if (!raw) {
      problems[`finding ${index + 1}`] = ['missing'];
      return null;
    }
    const read = readFinding(raw, finding, allowed);
    Object.entries(checks.finding(read)).forEach(([field, codes]) => { problems[`finding ${index + 1} ${field}`] = codes; });
    return { id: `f${index + 1}`, ...read };
  });
  const lines = { headline: clip(json?.headline, 300).replace(/\.$/, ''), intro: clip(json?.intro, 600) };
  const refused = Object.keys(lines).filter((field) => {
    const codes = checks.line(field, lines[field]);
    if (codes.length) problems[field] = codes;
    return codes.length;
  });
  // A headline or intro the check refuses is left out; the page has its own words for an empty one.
  refused.forEach((field) => { lines[field] = ''; });
  const picked = [...new Set([...allowed.requiredTipIds, ...(json?.tip_ids || [])])].filter((id) => allowed.tipIds.includes(id));
  return {
    cards: { ...lines, findings: written, tip_ids: picked.slice(0, Math.max(MAX_TIPS, allowed.requiredTipIds.length)) },
    problems,
    usable: written.every((item, index) => item && !Object.keys(problems).some((key) => key.startsWith(`finding ${index + 1} `))),
  };
}

function checksFor({ grass, sod, note }) {
  const { repeatsNote } = require('../lawn-assessment-background');
  const ctx = { grass, hasSod: Boolean(sod) };
  const noted = (value) => (note && repeatsNote(value, note) ? ['repeats_staff_note'] : []);
  return {
    line: (field, value) => [...lineViolations(field, value, ctx), ...noted(value)],
    finding: (finding) => {
      const found = findingViolations(finding, ctx);
      ['title', 'see', 'could_be'].forEach((field) => {
        if (noted(finding[field]).length) found[field] = [...(found[field] || []), 'repeats_staff_note'];
      });
      return found;
    },
  };
}

const inWords = (problems) => Object.fromEntries(Object.entries(problems).map(([line, codes]) => [line, codes.map((code) => REASONS[code] || code)]));
const askAgain = (json, problems) => `\n\nYour last answer:\n${JSON.stringify(json)}\n\nThese lines broke a rule. Reword only them and return the whole answer again:\n${JSON.stringify(inWords(problems))}`;

/** { ok, cards, model, retried } or { ok: false, reason, problems }. */
async function writeCards(route, input) {
  const { findings, allowed } = input;
  const checks = checksFor(input);
  let extra = '';
  let last = { problems: {} };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await dispatch(route, {
      system: WRITE_SYSTEM,
      text: `${brief(input)}${extra}`,
      jsonMode: true,
      jsonSchema: schemaFor(allowed, findings),
      maxTokens: WRITE_MAX_TOKENS,
      timeoutMs: WRITE_TIMEOUT_MS,
      laneId: 'lawn_assessment_cards',
      promptVersion: 'lawn-cards-write-v3',
    });
    if (!result?.ok) return { ok: false, reason: result?.reason || 'error', problems: last.problems };
    last = readCards(result.json, { findings, allowed, checks });
    if (!Object.keys(last.problems).length || (attempt && last.usable)) {
      return { ok: true, cards: last.cards, model: result.servedModel || route.model, retried: attempt > 0 };
    }
    rejectCall(result, 'fixed_checks');
    extra = askAgain(result.json, last.problems);
  }
  return { ok: false, reason: 'fixed_checks', problems: last.problems };
}

module.exports = { writeCards, readCards, checksFor };
