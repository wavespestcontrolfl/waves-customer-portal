'use strict';

/**
 * The customer's view of the cards (report_contract.cards): an allowlist, built
 * where the page is built. What we do on the first visit, the steps and
 * the list for the homeowner print this file's and facts.js' own words, from
 * stored ids and the stored sod date. The model's lines are checked again.
 *
 * Photos are named here by their stored index only. photosFor() signs them when
 * a page is served, so a copy frozen on an estimate never carries a dead link.
 */

const { ACTIONS, TIPS, holdsFor, heldBySod, TRACKS } = require('./facts');
const { FIXES, fixesFor } = require('./fixes');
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

const isOurs = (id, allowed, held) => allowed.includes(id) && !held.includes(id);

/**
 * What a finding's card says we do, by the finding: { visit, fixes }. Only what allowedFor() offered this lawn
 * (allowed_action_ids and allowed_fix_ids, stored with the cards; none stored, nothing printed) and new sod does not hold.
 * A treatment one of the fixes explains is left off the visit line.
 */
function workLines(contract) {
  const { cards } = contract;
  const held = heldBySod(holdsFor(contract.new_sod, cards.assessed_on, cards.grass));
  const allowed = ownIds(cards.allowed_action_ids, ACTIONS);
  const fixIds = ownIds(cards.allowed_fix_ids, FIXES);
  return (finding) => {
    const fixes = fixesFor(finding.could_be, fixIds, held);
    const ids = ownIds(finding.action_ids, ACTIONS).filter((id) => isOurs(id, allowed, held) && !fixes.some((fix) => fix.action === id));
    return { ids, visit: visitLine(ids), fixes };
  };
}

// The first finding gets a full card, and so does the next one we can treat (the second, when we treat none). The rest are short.
function fullCards(findings) {
  const next = findings.findIndex((finding, index) => index > 0 && finding.fixes.some((fix) => fix.treats));
  return new Set([0, next > 0 ? next : 1]);
}

function sodSteps(holds, cards) {
  if (!holds?.active || !TRACKS.has(cards.grass)) return {};
  const soonest = holds.weedKiller.until ? ` No sooner than ${dayOf(holds.weedKiller.until, cards.assessed_on)}.` : '';
  return {
    rooted: holds.weedKiller.held && { when: 'Once the sod has rooted', what: `Weed control can start, after we confirm the roots are holding and it has been mowed twice.${soonest}` },
    summer: holds.preEmergent.held && { when: monthOf(holds.preEmergent.until), what: 'Weed prevention can start. New sod needs one full summer first.' },
  };
}

/** "Your lawn, step by step", from the fixes on the page and the program's own sod holds. Null when a first visit is all there is. */
function planSteps(sod, cards, findings) {
  const holds = holdsFor(sod, cards.assessed_on, cards.grass);
  const shown = new Set(findings.flatMap((finding) => finding.fixes.map((fix) => fix.id)));
  const feeding = holds && (holds.fertilizer.held || holds.fertilizerKeepOff.on)
    ? ` No fertilizer on the new sod before ${dayOf(holds.fertilizer.until || holds.fertilizerKeepOff.until, cards.assessed_on)}.`
    : '';
  const next = [shown.has('large_patch') && 'Second fungus treatment if you need one.', shown.has('not_rooted') && 'Check the roots again.'].filter(Boolean).join(' ');
  const { rooted, summer } = sodSteps(holds, cards);
  const later = [
    next && { when: 'Next visit', what: next },
    rooted,
    // In season it is part of the first visits, and the card says so.
    shown.has('bermuda') && { when: 'April, optional', what: 'Treat the finer grass, if it is bermudagrass and you want it. Costs extra.' },
    summer,
  ].filter(Boolean);
  if (!later.length && !feeding) return null;
  return {
    based_on: holds?.active ? `Based on sod laid about ${dayOf(holds.sodLaidOn, cards.assessed_on)}. The steps move if that date is off.${holds.covers === 'part' ? ' Sod steps are for the new sod only.' : ''}` : null,
    steps: [{ when: 'First visit', what: `${findings.length ? 'Find the cause, and start treatment if it needs one.' : 'Check the roots and soil, and look for insects.'}${feeding}` }, ...later],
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
  // What the steps below say is held is never promised above them.
  const workOf = workLines(contract);
  const kept = cards.findings
    .filter((finding) => Array.isArray(finding?.action_ids) && Array.isArray(finding.photos) && !Object.keys(findingViolations(finding, ctx)).length)
    .map((finding) => ({ finding, ...workOf(finding) }));
  const full = fullCards(kept);
  const told = new Set();
  // A fix a card above already explained is not told twice.
  const fixLines = (fixes) => fixes.map(({ id, when, text }) => ({ when, text: told.has(id) ? 'Same as above.' : told.add(id) && text }));
  const findings = kept.map(({ finding, ids, visit, fixes }, index) => ({
    id: `card-${index + 1}`,
    title: finding.title,
    see: finding.see,
    could_be: finding.could_be,
    photos: finding.photos.filter((photo) => Number.isInteger(photo) && photo >= 0).slice(0, 1),
    ...(full.has(index)
      ? { short: false, visit, fixes: fixLines(fixes), first: index === 0 && fixes.some((fix) => fix.spreads) ? 'Some causes of this can spread, so it comes first.' : null }
      : { short: true, visit: visitLine(ids.slice(0, 1)), fixes: [], first: null }),
  }));
  const printed = kept.filter((item, index) => full.has(index));
  return {
    headline: lineOr('headline'),
    intro: lineOr('intro'),
    dated: `Assessed ${formatETDay(noon(cards.assessed_on))}, ${formatETDate(noon(cards.assessed_on))}, ${cards.assessed_on.slice(0, 4)}`,
    findings,
    // Said only when the read saw a healthy lawn. No finding, or one the checks left off, is not that.
    healthy: cards.healthy === true && !cards.findings.length,
    plan: planSteps(sod, cards, printed),
    tips: tipLines(cards.tip_ids, sod, cards),
  };
}

/** Cards an estimate's frozen copy holds, checked again by today's rules: a line that no longer passes is left off. */
function recheckCards(report, contract) {
  const ctx = { grass: contract?.cards?.grass, hasSod: Boolean(contract?.new_sod) };
  const lineOr = (field) => (report.cards[field] && !lineViolations(field, report.cards[field], ctx).length ? report.cards[field] : null);
  const findings = report.cards.findings.filter((finding) => !Object.keys(findingViolations(finding, ctx)).length);
  // A copy frozen before the steps holds its new-sod dates as `sod`: the same words, as steps.
  const { sod, ...cards } = report.cards;
  const plan = sod ? { based_on: sod.based_on, steps: sod.steps.map(({ when, what, note }) => ({ when, what: `${what}. ${note}` })) } : cards.plan;
  return { ...report, cards: { ...cards, plan, headline: lineOr('headline'), intro: lineOr('intro'), findings } };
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

module.exports = { cardFields, recheckCards, withCardPhotos, visitLine, workLines };
