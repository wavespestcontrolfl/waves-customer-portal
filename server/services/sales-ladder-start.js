'use strict';

/**
 * The sales ladder's start date and the written notice behind it, as the owner enters them on Staff > Pay > Rewards
 * (owner 2026-12-24). It writes the one setting readSalesPilotStart reads (dynamic-sales-ladder.js). Saving turns
 * nothing on: GATE_DYNAMIC_SALES_LADDER stays the switch.
 */
const db = require('../models/db');
const { recordAuditEvent } = require('./audit-log');
const { dynamicLadderLive, OFFER_V11_EFFECTIVE_ON } = require('./dynamic-sales-ladder');
const { etDateString, validCalendarDate } = require('../utils/datetime-et');

const KEY = 'tech_rewards.sales_pilot';
const LETTER_MAX = 60;

class LadderStartError extends Error {
  constructor(message, statusCode = 400) { super(message); this.statusCode = statusCode; }
}

const isDay = (value) => typeof value === 'string' && value.length === 10 && validCalendarDate(value);

function parse(raw) {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}

// A sale already checked or on the payroll ledger from this day on keeps its rate for good, so the start cannot move
// across it.
async function hasSalesFrom(conn, day) {
  if (!isDay(day)) return false;
  const { rows } = await conn.raw(`SELECT EXISTS (SELECT 1 FROM commission_plan_events WHERE accepted_on >= ?::date)
    OR EXISTS (SELECT 1 FROM commission_sales WHERE accepted_on >= ?::date) AS found`, [day, day]);
  return rows[0].found;
}

async function getLadderStart(conn = db) {
  const row = await conn('system_settings').where({ key: KEY }).first('value');
  const saved = parse(row?.value);
  return {
    startsOn: isDay(saved.effectiveOn) ? saved.effectiveOn : null, letter: saved.letter || saved.noticeRef || null,
    givenOn: isDay(saved.givenOn) ? saved.givenOn : null, ladderOn: dynamicLadderLive(),
    locked: await hasSalesFrom(conn, saved.effectiveOn),
  };
}

function readInput(body, today) {
  const { startsOn, givenOn } = body;
  const letter = typeof body.letter === 'string' ? body.letter.trim().replace(/\s+/g, ' ') : '';
  if (!isDay(startsOn) || startsOn < OFFER_V11_EFFECTIVE_ON) throw new LadderStartError('Choose a start date on or after January 1, 2027.');
  if (!letter || letter.length > LETTER_MAX) throw new LadderStartError(`Enter the letter's name, up to ${LETTER_MAX} characters.`);
  if (!isDay(givenOn) || givenOn > today) throw new LadderStartError('Enter the day you gave them the letter. It cannot be in the future.');
  if (givenOn > startsOn) throw new LadderStartError('The letter has to be given on or before the start date.');
  return { effectiveOn: startsOn, noticeRef: `${letter}, given ${givenOn}`, letter, givenOn };
}

async function saveLadderStart(body, { actorId }, conn = db) {
  const next = readInput(body || {}, etDateString(new Date(Date.now())));
  return conn.transaction(async (trx) => {
    // No sale may be recorded between the check below and the save.
    await trx.raw('LOCK TABLE commission_plan_events, commission_sales IN SHARE MODE');
    const before = parse((await trx('system_settings').where({ key: KEY }).forUpdate().first('value'))?.value);
    const moved = before.effectiveOn !== next.effectiveOn;
    const earliest = [before.effectiveOn, next.effectiveOn].filter(isDay).sort()[0];
    if (moved && await hasSalesFrom(trx, earliest)) {
      throw new LadderStartError('The start date cannot change. A sale from then on is already checked or on the payroll ledger.', 409);
    }
    await trx('system_settings')
      .insert({ key: KEY, value: JSON.stringify(next), category: 'tech_rewards', description: 'Sales ladder start date and written notice' })
      .onConflict('key').merge({ value: JSON.stringify(next), updated_at: trx.fn.now() });
    await recordAuditEvent({
      actor_type: 'admin', actor_id: actorId, action: 'commission.ladder_start_set', resource_type: 'system_setting',
      critical: true, trx, metadata: { key: KEY, before, after: next },
    });
    return getLadderStart(trx);
  });
}

module.exports = { getLadderStart, saveLadderStart };
