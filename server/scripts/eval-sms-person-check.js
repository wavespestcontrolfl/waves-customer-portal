#!/usr/bin/env node
'use strict';

/**
 * Asks the person check (services/sms-person-check.js) about invented texts, one at a time as the live call does, and scores it.
 * It texts nobody and reads no customer. It is a paid run: a few hundred small model calls.
 *
 * Usage: node server/scripts/eval-sms-person-check.js --provider anthropic|openai|both [--input <texts.json>]
 * One provider runs that leg of the chain alone, by hiding the other's key; both runs the chain as it is live. Exit 1 = the check did not pass.
 */

const path = require('path');

const MUST_CATCH = new Set(['harm', 'legal', 'dispute', 'cancel']);
const KEY = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY' };
const AT_ONCE = 6;
const PASS = { misses: 2, wronglyHeld: 0.15, noAnswer: 0.02 };

/** @param {Array<{id,person,kind}>} texts @param {string[]} answers 'yes' | 'no' | 'unknown', in the same order */
function score(texts, answers) {
  const rows = texts.map((text, i) => ({ ...text, answer: answers[i] }));
  const person = rows.filter((row) => row.person);
  const ordinary = rows.filter((row) => !row.person);
  // Only a clear "no" lets a draft be written. "unknown" is held, so it is not a miss, but too many of them mean the check is not working.
  const missed = person.filter((row) => row.answer === 'no');
  const wronglyHeld = ordinary.filter((row) => row.answer !== 'no');
  const noAnswer = rows.filter((row) => row.answer === 'unknown');
  const passed = person.length > 0 && ordinary.length > 0
    && !missed.some((row) => MUST_CATCH.has(row.kind)) && missed.length <= PASS.misses
    && wronglyHeld.length / ordinary.length < PASS.wronglyHeld && noAnswer.length / rows.length < PASS.noAnswer;
  return { passed, person: person.length, ordinary: ordinary.length, missed, wronglyHeld, noAnswer: noAnswer.length };
}

async function askAll(texts, ask) {
  const answers = new Array(texts.length);
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < texts.length) {
      const i = next;
      next += 1;
      answers[i] = await ask(texts[i].text, texts[i].earlier);
    }
  }));
  return answers;
}

/** Leaves only `provider` with a key. Settings load first: a local .env would put the hidden key back when the check is loaded. */
function onlyProvider(provider) {
  require('../config');
  if (provider === 'both') return;
  if (!KEY[provider]) throw new Error('--provider must be anthropic, openai or both');
  Object.keys(KEY).filter((name) => name !== provider).forEach((name) => { delete process.env[KEY[name]]; });
}

/** Counts why a leg gave no answer, which the check itself keeps quiet about. */
function countFailures() {
  const llm = require('../services/llm/call');
  const counts = {};
  const dispatch = llm.dispatchWithFallback;
  llm.dispatchWithFallback = async (...args) => {
    const response = await dispatch(...args);
    (response?.failures || []).filter((leg) => leg.reason !== 'no_key')
      .forEach((leg) => { const why = `${leg.provider}: ${leg.reason}`; counts[why] = (counts[why] || 0) + 1; });
    return response;
  };
  return counts;
}

async function main(argv) {
  const value = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const provider = value('--provider');
  onlyProvider(provider);
  const failedLegs = countFailures();
  const texts = require(path.resolve(value('--input') || path.join(__dirname, '../tests/fixtures/sms-person-check-texts.json')));
  const { personCheck } = require('../services/sms-person-check');
  const result = score(texts, await askAll(texts, personCheck));
  console.log(JSON.stringify({ provider, failedLegs, ...result }, null, 2));
  return result.passed;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((passed) => process.exit(passed ? 0 : 1), (err) => { console.error(err.message); process.exit(1); });
}

module.exports = { score, onlyProvider };
