'use strict';

// Cleared to work alone: one row per person and service family, from the training log, the certificates on file and the
// owner's decision. It shows and warns. It never blocks scheduling, dispatch or closing a visit, so nothing on those paths
// may read it (technician-solo-clearance.test.js).
//
// Field days: F.S. 482.091(3) asks for 5 days "in the appropriate category". The text does not say if one day may count for
// two categories, so a day logged under two categories is never counted: it is shown as a question.
const { REQUIRED_TRAINING_DAYS, REQUIRED_TRAINING_HOURS, daysBetween, trainingSummary } = require('./technician-training-dates');
const { certificateStatus } = require('./technician-certificates');

const FERTILIZER = ['fertilizer', 'county_fertilizer'];
const SERVICE_FAMILIES = Object.freeze([
  { key: 'pest', label: 'Pest', categories: ['GHP'], certificates: [] },
  { key: 'rodent', label: 'Rodent', categories: ['GHP'], certificates: [] },
  { key: 'termite', label: 'Termite', categories: ['Termite/WDO'], certificates: ['wdo_training'] },
  // Two categories: which one mosquito field days belong to is not settled, so neither count is chosen.
  { key: 'mosquito', label: 'Mosquito', categories: ['GHP', 'L&O'], certificates: [] },
  { key: 'lawn', label: 'Lawn', categories: ['L&O'], certificates: FERTILIZER },
  { key: 'tree_shrub', label: 'Tree and shrub', categories: ['L&O'], certificates: FERTILIZER },
]);
const CERTIFICATE_LABELS = Object.freeze({
  id_card: 'ID card', fertilizer: 'Fertilizer certificate', county_fertilizer: 'County fertilizer card', wdo_training: 'Termite inspection training',
});
const ON_FILE_STATUSES = ['active', 'due_soon'];

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function fieldDaysFor(category, trainingDays) {
  const categoriesByDate = new Map();
  for (const { training_date: date, category: logged } of trainingDays) {
    categoriesByDate.set(date, (categoriesByDate.get(date) || new Set()).add(logged));
  }
  const dates = [...categoriesByDate.values()].filter((logged) => logged.has(category));
  const days = dates.filter((logged) => logged.size === 1).length;
  return { category, days, shared: dates.length - days, needed: REQUIRED_TRAINING_DAYS };
}

function fieldDayQuestions(fieldDays) {
  const questions = fieldDays.filter((row) => row.shared).map((row) => (
    `${plural(row.shared, 'day')} logged as ${row.category} and another category. Can one day count for both? The law does not say.`
  ));
  if (fieldDays.length > 1) questions.push(`Which category counts here: ${fieldDays.map((row) => row.category).join(' or ')}? Not settled.`);
  return questions;
}

// on_file | expired | no_expiry | not_entered. A card with no expiry entered is not "on file": nobody knows if it is current.
function idCardState(person, today) {
  if (person.license_expiry) return daysBetween(today, person.license_expiry) < 0 ? 'expired' : 'on_file';
  return person.id_card_issued_on ? 'no_expiry' : 'not_entered';
}

function certificateState(cert, today) {
  if (cert.kind === 'wdo_training') return cert.issued_on ? 'on_file' : 'not_entered';
  const status = certificateStatus(cert, today);
  // County cards: their renewal period is not published everywhere, so an entered card with no expiry is on file.
  if (!status) return cert.kind === 'county_fertilizer' ? 'on_file' : 'no_expiry';
  return ON_FILE_STATUSES.includes(status) ? 'on_file' : 'expired';
}

// One row per certificate. Each county card is its own: a current card in one county says nothing about another.
function certificateRows(kind, certificates, today) {
  const label = CERTIFICATE_LABELS[kind];
  const entered = certificates.filter((cert) => cert.kind === kind);
  if (!entered.length) return [{ kind, label, state: 'not_entered' }];
  return entered.map((cert) => ({ kind, label: cert.county ? `${label} (${cert.county})` : label, state: certificateState(cert, today) }));
}

function clearanceRow(family, person, { trainingDays, certificates, decisions }, today) {
  const fieldDays = family.categories.map((category) => fieldDaysFor(category, trainingDays));
  const required = [{ kind: 'id_card', label: CERTIFICATE_LABELS.id_card, state: idCardState(person, today) },
    ...family.certificates.flatMap((kind) => certificateRows(kind, certificates, today))];
  const { hours, fortyHoursDone } = trainingSummary(trainingDays);
  const history = decisions.filter((row) => row.service_family === family.key).map((row) => ({
    id: String(row.id), decision: row.decision, note: row.note, decidedBy: row.decided_by_name || null, decidedAt: row.decided_at,
  }));
  // For mosquito no category is chosen, so its days are open until one of the two reaches 5.
  const daysMet = fieldDays.some((row) => row.days >= row.needed);
  return {
    family: family.key,
    label: family.label,
    fieldDays,
    trainingHours: { logged: hours, needed: REQUIRED_TRAINING_HOURS },
    questions: fieldDayQuestions(fieldDays),
    certificates: required,
    cleared: history[0]?.decision === 'cleared',
    openItems: [...(daysMet ? [] : ['field days']), ...(fortyHoursDone ? [] : ['training hours']), ...required.filter((item) => item.state !== 'on_file').map((item) => item.label)],
    history,
  };
}

const personRows = (person, records, today) => SERVICE_FAMILIES.map((family) => clearanceRow(family, person, records, today));

// Every decision for these people, newest first.
const decisionRows = (conn, technicianIds) => conn('technician_solo_clearances as d')
  .leftJoin('technicians as t', 't.id', 'd.decided_by')
  .whereIn('d.technician_id', technicianIds)
  .select('d.id', 'd.technician_id', 'd.service_family', 'd.decision', 'd.note', 'd.decided_at', 't.name as decided_by_name')
  .orderBy('d.id', 'desc');

module.exports = { SERVICE_FAMILIES, personRows, decisionRows };
