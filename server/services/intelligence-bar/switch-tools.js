'use strict';

/**
 * Intelligence Bar: "Why is this off?" (ask bar step 1, item 3; owner 2026-12-23, "ok build steps").
 *
 * One admin read over three things already on file: the portal's switches (services/gate-list.js, the Settings → Features
 * list), what each switch's own note says, and owner_decisions, a hand-picked list of the owner's dated decisions. It says
 * on or off, or the mode or date that Features page shows (owner 2026-12-30). A list never leaves. It finds no reason by
 * itself: with none on file, `why` says so.
 */
const db = require('../../models/db');
const logger = require('../logger');
const gateList = require('../gate-list');
const { dateOnlyString } = require('../../utils/date-only');

const MAX_FOUND = 5;
const NOTE_CHARS = 900;
const COMMON = new Set(('a an and are be but can did do does for from get has have how i if in is isn it its make me my not of off on or our '
  + 'should so still switch switched that the them this to turn turned was we what when which who why will with work working yet you '
  + 'feature gate true false').split(' '));

const SWITCH_TOOLS = [
  {
    name: 'explain_switch',
    description: `Say whether a portal feature is switched on or off, or which mode or date it is set to (set_to, such as shadow or live), the switches its note names, and why, from its own note and the owner's dated decisions. Reads only; never shows a list or other private value.
Use for: "why is this off?", "is the route planner live or in shadow?", "why isn't the ad filler running?", "is the review bonus on?", "what did I decide about rain moves?", "when did we turn that off?"`,
    input_schema: {
      type: 'object',
      properties: {
        about: { type: 'string', description: 'The feature in plain words, or the exact switch name (GATE_...)' },
      },
      required: ['about'],
    },
  },
];

// Word stems, so "reminders" finds "reminder" and "moving" finds "move".
const stem = (word) => (word.length > 4 ? word.replace(/(ing|ers|ies|ed|es|er|s|y|e)$/, '') : word.replace(/^(\w{2,3})s$/, '$1'));
const wordsOf = (text) => [...new Set((String(text || '').toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => !COMMON.has(w)).map(stem))];

/** The rows that share the most asked words; a word in the name counts three times. Weak matches are dropped. */
function best(rows, asked, nameOf, textOf) {
  const scored = rows.map((row) => {
    const name = new Set(wordsOf(nameOf(row).replace(/_/g, ' ')));
    const text = new Set(wordsOf(textOf(row)));
    const hits = asked.filter((w) => name.has(w) || text.has(w));
    return { row, hits: hits.length, score: hits.reduce((sum, w) => sum + (name.has(w) ? 3 : 1), 0) };
  }).filter(({ hits }) => hits >= Math.min(2, asked.length));
  const most = Math.max(0, ...scored.map(({ hits }) => hits));
  return scored.filter(({ hits }) => hits >= most - 1).sort((a, b) => b.score - a.score).slice(0, MAX_FOUND).map(({ row }) => row);
}

/**
 * On or off only when every reader of the switch agrees: it is not set, or it holds exactly `true` or `false`. Anything
 * else (a mode, a date, a list, or another spelling that some readers take and some do not) is null.
 */
function isOn(gate) {
  if (!gate.set || gate.value === 'false') return gate.readsOn;
  return gate.value === 'true' && !gate.takesMode ? gate.readsOn : null;
}

// The decisions list is hand-picked without these subjects, so a switch's own note about one stays out of the answer too.
const PRIVATE = /\b(commissions?|bonus(es)?|rewards?|wages?|salary|payroll|pay ?(rate|sheet|stub|day)|(staff|tech|technician)('s)? pay|offer letters?|tax(es)?|legal|lawsuits?|attorneys?|passwords?)\b/i;
const UNREAD = { decisions_unavailable: "The owner's decisions could not be read just now, so a reason may exist. Say that." };
const NO_REASON = 'No reason is on file. Say you do not know why.';

const forSwitch = (name, decisions) => (decisions || []).filter((d) => d.switches.includes(name)).map(({ date, summary }) => ({ date, summary }));

/** gate-list.js withholds every value but a plain switch word, a date or a version number, so a list has none here. */
function notPlainlyOn(gate, hidden) {
  if (hidden || !gate.value?.trim()) return { is_on_note: 'It is not set to plain true or false, and what it is set to is not shown, so it may be running in part.' };
  return { set_to: gate.value, is_on_note: 'It is set to this, not to a plain on or off. Its note says what this setting does.' };
}

function describeSwitch(gate, all, decisions) {
  const on = isOn(gate);
  const hidden = PRIVATE.test(`${gate.name.replace(/_/g, ' ')} ${gate.label} ${gate.summary} ${gate.description}`);
  const note = gate.description && !hidden ? gate.description.slice(0, NOTE_CHARS) : null;
  const mine = forSwitch(gate.name, decisions);
  return {
    switch: gate.name,
    what_it_does: hidden ? null : gate.summary,
    ...(hidden ? { note_withheld: 'Its note is about a private subject such as staff pay. It is on the Settings page, under Features.' } : {}),
    is_on: on,
    ...(on === null ? notPlainlyOn(gate, hidden) : {}),
    ...(gate.inverted ? { caution: 'This switch turns something off: on means the thing is off.' } : {}),
    ...(gate.set ? {} : { not_set_now: true }),
    // Named in its note, which does not make it a requirement: the note says how the two relate.
    related_switches: gateList.mentionedGates(gate.name, gate.description).filter((n) => all.has(n)).slice(0, MAX_FOUND).map((n) => ({ switch: n, is_on: isOn(all.get(n)) })),
    note_on_file: note,
    owner_decisions: mine,
    ...(decisions && !hidden && !mine.length && !note ? { why: NO_REASON } : {}),
  };
}

async function loadDecisions() {
  const rows = await db('owner_decisions').orderBy('decided_on', 'desc').select('decided_on', 'summary', 'switches');
  return rows.map((r) => ({ date: dateOnlyString(r.decided_on), summary: r.summary, switches: r.switches || [] }));
}

/** An exact name no code reads now. Similar names are other features, so none are offered. */
function unknownSwitch(name, decisions) {
  return {
    switches: [],
    other_owner_decisions: forSwitch(name, decisions),
    ...(decisions ? {} : UNREAD),
    note: `The portal has no switch named ${name} now. It may have been removed or renamed. Do not say whether the feature is on or off.`,
  };
}

async function explainSwitch({ about }) {
  const text = String(about || '').trim();
  const asked = wordsOf(text.replace(/_/g, ' '));
  if (!asked.length) return { error: 'Say which feature you mean, in a few words.' };
  await gateList.prepareGateList();
  const gates = gateList.listGates().filter((g) => g.readByCode);
  const all = new Map(gates.map((g) => [g.name, g]));
  // The switches still answer when the decisions cannot be read, and the answer says so.
  const decisions = await loadDecisions().catch((err) => {
    logger.warn('[intelligence-bar:switches] owner decisions could not be read', { code: err.code });
    return null;
  });
  const name = text.toUpperCase();
  const exact = all.get(name);
  if (!exact && /^GATE_[A-Z0-9_]+$/.test(name)) return unknownSwitch(name, decisions);
  const found = exact ? [exact] : best(gates, asked, (g) => `${g.name} ${g.label || ''}`, (g) => `${g.summary || ''} ${g.description || ''}`);
  const others = best(decisions || [], asked, () => '', (d) => d.summary).filter((d) => !d.switches.some((name) => found.some((g) => g.name === name)));
  return {
    switches: found.map((g) => describeSwitch(g, all, decisions)),
    other_owner_decisions: others,
    ...(decisions ? {} : UNREAD),
    note: found.length || others.length
      ? 'Being on does not prove a feature is working, and a note says what a switch is for, not always why it is off. Give a reason only when a decision or note states it, with its date; otherwise say you do not know why.'
      : 'No switch or decision matches. Try once more with other words for the same feature. Not everything has a switch: if there is still no match, say you found none, not that the feature is off.',
  };
}

async function executeSwitchTool(toolName, input = {}) {
  if (toolName !== 'explain_switch') return { error: `Unknown tool: ${toolName}` };
  try {
    return await explainSwitch(input);
  } catch (err) {
    logger.error(`[intelligence-bar:switches] Tool ${toolName} failed:`, err);
    return { error: 'The switches could not be read just now.' };
  }
}

module.exports = { SWITCH_TOOLS, executeSwitchTool };
