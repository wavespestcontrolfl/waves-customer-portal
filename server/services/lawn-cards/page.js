'use strict';

/**
 * The customer's view of the cards (report_contract.cards): an allowlist, built
 * where the page is built. What we do on the first visit, the sod timeline and
 * the list for the homeowner print this file's and facts.js' own words, from
 * stored ids and the stored sod date. The model's lines are checked again.
 *
 * Photos are named here by their stored index only. photosFor() signs them when
 * a page is served, so a copy frozen on an estimate never carries a dead link.
 */

const { ACTIONS, TIPS, holdsFor, heldBySod, TRACKS } = require('./facts');
const { lineViolations, findingViolations } = require('./checks');
const { formatETDate, formatETDay, parseETDateTime } = require('../../utils/datetime-et');
const { validDateOnly } = require('../../utils/date-only');

const noon = (ymd) => parseETDateTime(`${ymd}T12:00`);
// "November 11", with the year only when it is not the assessment's own.
const dayOf = (ymd, assessedOn) => `${formatETDate(noon(ymd))}${ymd.slice(0, 4) === assessedOn.slice(0, 4) ? '' : `, ${ymd.slice(0, 4)}`}`;
const monthOf = (ymd) => `${formatETDate(noon(ymd)).split(' ')[0]} ${ymd.slice(0, 4)}`;

function sentenceList(parts) {
  if (parts.length < 2) return parts.join('');
  return parts.length === 2 ? parts.join(' and ') : `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
}

// Stored ids that are ours. Only text counts: a list holding one would read as its name.
const ownIds = (ids, table) => (Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && Object.hasOwn(table, id));

/** "On your first visit": one line from action ids. An id that is not ours prints nothing. */
function visitLine(ids) {
  const known = ownIds(ids, ACTIONS).map((id) => ACTIONS[id]);
  const checks = known.filter((action) => action.check).map((action) => action.check);
  return [checks.length ? `We check ${sentenceList(checks)}.` : '', ...known.map((action) => action.say)].filter(Boolean).join(' ') || null;
}

function weedKillerTile(hold, assessedOn) {
  if (!hold.held) return { when: 'Now', what: 'Weed control can start', note: 'A technician confirmed the roots are holding.' };
  const soonest = hold.until ? ` No sooner than ${dayOf(hold.until, assessedOn)}.` : '';
  return { when: 'Once it has rooted', what: 'Weed control can start', note: `After we confirm the roots are holding and it has been mowed twice.${soonest}` };
}

/** The first-visit line of each finding as the page prints it: only what allowedFor() offered this lawn (allowed_action_ids, stored with the cards; none stored, nothing printed) and new sod does not hold. */
function visitLines(contract) {
  const { cards } = contract;
  const held = heldBySod(holdsFor(contract.new_sod, cards.assessed_on, cards.grass));
  const allowed = ownIds(cards.allowed_action_ids, ACTIONS).filter((id) => !held.includes(id));
  return (finding) => visitLine(ownIds(finding.action_ids, ACTIONS).filter((id) => allowed.includes(id)));
}

/** "What happens when, on new sod", from the program's own holds. Null with no sod date, or nothing left to wait for. */
function sodTimeline(sod, cards) {
  const holds = holdsFor(sod, cards.assessed_on, cards.grass);
  if (!holds?.active) return null;
  const treated = TRACKS.has(cards.grass);
  const feeding = holds.fertilizer.held || holds.fertilizerKeepOff.on
    ? ` No fertilizer on the new sod before ${dayOf(holds.fertilizer.until || holds.fertilizerKeepOff.until, cards.assessed_on)}.`
    : '';
  // A first visit alone is no timeline: the findings already say what we check.
  if (!treated && !feeding) return null;
  return {
    based_on: `Based on sod laid about ${dayOf(holds.sodLaidOn, cards.assessed_on)}. These dates move if that one is off.${holds.covers === 'part' ? ' They are for the new sod only.' : ''}`,
    steps: [
      { when: 'Now', what: 'First visit', note: `We check the roots and soil, and look for insects.${feeding}` },
      // No weed date for a grass our program does not treat, or one we do not know.
      ...(treated ? [weedKillerTile(holds.weedKiller, cards.assessed_on)] : []),
      ...(treated && holds.preEmergent.held ? [{ when: monthOf(holds.preEmergent.until), what: 'Weed prevention can start', note: 'New sod needs one full summer before we use it.' }] : []),
    ],
  };
}

function tipLines(ids, sod, cards) {
  // Only what allowedFor() offered this lawn (allowed_tip_ids, stored with the cards).
  const allowed = ownIds(cards.allowed_tip_ids, TIPS);
  return ownIds(ids, TIPS).filter((id) => allowed.includes(id)).map((id) => {
    if (id !== 'sod_date') return TIPS[id].text;
    return sod ? `Tell us the day the sod went down, if ${dayOf(sod.laid_on, cards.assessed_on)} is not right.` : null;
  }).filter(Boolean);
}

/** The cards payload for a contract, or null when the report has none (every report saved before cards). */
function publicCards(contract) {
  const cards = contract?.cards;
  if (!cards || cards.version !== 1 || !validDateOnly(cards.assessed_on) || !Array.isArray(cards.findings)) return null;
  const sod = validDateOnly(contract.new_sod?.laid_on) ? contract.new_sod : null;
  const ctx = { grass: cards.grass, hasSod: Boolean(sod) };
  const lineOr = (field) => (cards[field] && !lineViolations(field, cards[field], ctx).length ? cards[field] : null);
  // What the sod timeline below says is held is never promised above it.
  const visitOf = visitLines(contract);
  const findings = cards.findings
    .filter((finding) => Array.isArray(finding?.action_ids) && Array.isArray(finding.photos) && !Object.keys(findingViolations(finding, ctx)).length)
    .map((finding, index) => ({
      id: `card-${index + 1}`,
      title: finding.title,
      see: finding.see,
      could_be: finding.could_be,
      visit: visitOf(finding),
      photos: finding.photos.filter((index) => Number.isInteger(index) && index >= 0).slice(0, 2),
    }));
  return {
    headline: lineOr('headline'),
    intro: lineOr('intro'),
    dated: `Assessed ${formatETDay(noon(cards.assessed_on))}, ${formatETDate(noon(cards.assessed_on))}, ${cards.assessed_on.slice(0, 4)}`,
    findings,
    // Said only when the read saw a healthy lawn. No finding, or one the checks left off, is not that.
    healthy: cards.healthy === true && !cards.findings.length,
    sod: sodTimeline(sod, cards),
    tips: tipLines(cards.tip_ids, sod, cards),
  };
}

/** Cards an estimate's frozen copy holds, checked again by today's rules: a line that no longer passes is left off. */
function recheckCards(report, contract) {
  const ctx = { grass: contract?.cards?.grass, hasSod: Boolean(contract?.new_sod) };
  const lineOr = (field) => (report.cards[field] && !lineViolations(field, report.cards[field], ctx).length ? report.cards[field] : null);
  const findings = report.cards.findings.filter((finding) => !Object.keys(findingViolations(finding, ctx)).length);
  return { ...report, cards: { ...report.cards, headline: lineOr('headline'), intro: lineOr('intro'), findings } };
}

/** What a card report adds to the public payload; {} for any other, and for any assessment staff did not create. */
function cardFields(source, contract) {
  const { isStaffSource } = require('../lawn-assessment-background');
  const cards = isStaffSource(source) ? publicCards(contract) : null;
  return cards ? { cards, seasonal_context: null } : {};
}

/** The report with its card photos signed for a page being served now. A report without cards comes back as it is. */
async function withCardPhotos(report, { diagnosticId, knex }) {
  const wanted = new Set((report?.cards?.findings || []).flatMap((finding) => finding.photos));
  if (!wanted.size) return report;
  const PhotoService = require('../photos');
  const logger = require('../logger');
  const urls = {};
  try {
    const rows = await knex('lawn_diagnostic_photos').where({ diagnostic_id: diagnosticId, customer_visible: true })
      .whereNotNull('s3_key').select('photo_index', 's3_key');
    await Promise.all(rows.filter((row) => wanted.has(row.photo_index)).map(async (row) => {
      urls[row.photo_index] = await PhotoService.getViewUrl(row.s3_key, PhotoService.CUSTOMER_DWELL_TTL_SECONDS);
    }));
  } catch (err) {
    logger.warn(`[lawn-cards] photos not signed: ${err?.code || err?.name || 'Error'}`);
  }
  return { ...report, cards: { ...report.cards, photo_urls: urls } };
}

module.exports = { cardFields, recheckCards, withCardPhotos, visitLine, visitLines, sodTimeline };
