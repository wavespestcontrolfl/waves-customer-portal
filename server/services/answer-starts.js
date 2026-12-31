'use strict';

/** What became of the chats his answers started (claude-answers.js starts them). Only read here, and worked out at each read, so
 * nothing polls. */
const db = require('../models/db');

const PICKED_UP_MS = 15 * 60 * 1000;
const HAS_IT_MS = 2 * 60 * 60 * 1000;
const SHOWS_MS = 14 * 86400 * 1000;

function stateOf({ refused, asked_at: at, claimed_at: claimed }, now) {
  if (claimed) return now - claimed > HAS_IT_MS ? 'stopped' : 'working';
  return refused || now - at > PICKED_UP_MS ? 'missed' : 'starting';
}

/** Each start's state, by which of his answers it is for. */
async function startsOf(technicianId, now = new Date()) {
  const rows = await db('claude_answer_starts').where({ technician_id: technicianId }).where('asked_at', '>', new Date(now.getTime() - SHOWS_MS)).select('said', 'refused', 'asked_at', 'claimed_at');
  return Object.fromEntries(rows.map((row) => [row.said, stateOf(row, now)]));
}

/** Whether a chat of its own has this one, or is on its way to it. */
const isTaken = (state) => state === 'starting' || state === 'working';

module.exports = { startsOf, isTaken };
