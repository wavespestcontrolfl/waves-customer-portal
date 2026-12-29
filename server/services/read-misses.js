'use strict';

// Which reads behind one answer failed. The Visit Brief's reads each leave out what they could not read, so one failure never hides the
// rest; a screen that then says nothing looks like a home with no dog and no gate code. Each of those reads calls noteMiss() as it gives
// up, and the route, inside collectMisses(), says on the answer that something is missing. Outside collectMisses() a note does nothing.
const { AsyncLocalStorage } = require('async_hooks');

const store = new AsyncLocalStorage();

const collectMisses = (read) => store.run({ missed: false }, read);
const noteMiss = () => { const now = store.getStore(); if (now) now.missed = true; };
const anyMissed = () => Boolean(store.getStore()?.missed);

module.exports = { collectMisses, noteMiss, anyMissed };
