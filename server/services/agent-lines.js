'use strict';

/**
 * Lines an office-Mac agent leaves for the 5:30 AM Morning Ops email (owner 2026-12-25, agent audit). One reader for all of them.
 * Each agent writes one staff-only settings row, key `agent_lines.<name>`, value JSON:
 *   { title, day: 'YYYY-MM-DD' (ET), lines: [text], fix: true when the lines need someone, on: true while a morning with no run
 *     matters, stale: the line to show then }
 * This morning's row shows its lines. An older row with `on` shows `stale`, so a run that did not happen is never silent.
 * `need` tells the subject line why a section is not good news: 'fix', 'missed' (no run) or 'broken' (unreadable). Good news has none.
 * Last comes what a chat promised to check and has not answered (agent-checks.js).
 * The email prints; it never acts on a line.
 */
const logger = require('./logger');
const { lateSection } = require('./agent-checks');
const { validDateOnly } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const PREFIX = 'agent_lines.';
const MAX_LINES = 6;
const MAX_CHARS = 300;

const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const flag = (value) => value === undefined || typeof value === 'boolean';
const readable = (saved) => validDateOnly(saved?.day) && flag(saved.on) && flag(saved.fix)
  && Array.isArray(saved.lines) && saved.lines.every((line) => typeof line === 'string');

function sectionOf(row, today) {
  const name = row.key.slice(PREFIX.length).replace(/_/g, ' ');
  let saved;
  try { saved = JSON.parse(row.value); } catch { saved = null; }
  if (!readable(saved)) return { title: name.toUpperCase(), lines: ['Its last result could not be read.'], need: 'broken' };
  const title = (clean(saved.title, 60) || name).toUpperCase();
  if (saved.day === today) {
    const lines = saved.lines.map((line) => clean(line, MAX_CHARS)).filter(Boolean).slice(0, MAX_LINES);
    if (saved.fix !== true) return { title, lines };
    return { title, lines: lines.length ? lines : ['Needs a look, but it did not say why.'], need: 'fix' };
  }
  return { title, lines: saved.on === true ? [clean(saved.stale, MAX_CHARS) || 'Did not run this morning.'] : [], need: 'missed' };
}

async function savedLines(conn, nowDate) {
  try {
    const rows = await conn('system_settings').whereRaw("key LIKE 'agent!_lines.%' ESCAPE '!'").orderBy('key').select('key', 'value');
    return rows.map((row) => sectionOf(row, etDateString(nowDate))).filter((section) => section.lines.length);
  } catch (err) {
    logger.warn(`[agent-lines] not read: ${err?.code || err?.name || 'error'}`);
    return [{ title: 'AGENT LINES', lines: ['Could not be read this morning. Pay and the other checks may be missing here.'], need: 'broken' }];
  }
}

async function loadAgentLines(conn, nowDate = new Date()) {
  const [saved, late] = await Promise.all([savedLines(conn, nowDate), lateSection(conn, nowDate)]);
  return late ? [...saved, late] : saved;
}

module.exports = { PREFIX, savedLines, loadAgentLines };
