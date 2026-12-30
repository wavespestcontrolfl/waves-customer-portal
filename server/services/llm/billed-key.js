'use strict';

/**
 * Which key a provider call billed: 'credit' (a key on the owner's free plan
 * credit, llm/credit-key-pool.js) or 'main'. The pool picks the key inside
 * fetch, far below the code that writes the call-ledger row, so the answer
 * travels through this scope: the recorder opens it around the call, the pool
 * notes the key it used. Only the word is carried, never a key.
 */
const { AsyncLocalStorage } = require('async_hooks');

const store = new AsyncLocalStorage();

/** Run `fn` in a fresh scope. A retry notes again, so the last key used stands. */
const trackBilledKey = (fn) => store.run({ key: null }, fn);

function noteBilledKey(key) {
  const scope = store.getStore();
  if (scope) scope.key = key;
}

/**
 * The key the current scope's call billed. A provider with no credit keys can
 * only bill the main one. null = not known, never a guess.
 */
function billedKey(provider) {
  const noted = store.getStore()?.key;
  if (noted) return noted;
  const creditKeys = require('./credit-key-pool').getCreditKeyPoolStatus()[provider];
  return creditKeys?.length ? null : 'main';
}

module.exports = { trackBilledKey, noteBilledKey, billedKey };
