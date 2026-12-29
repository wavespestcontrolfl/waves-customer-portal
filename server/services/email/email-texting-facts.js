'use strict';

/**
 * What the texting agent knows about a customer, for an email reply (owner 2026-12-28: the email agent "needs to have access to
 * everything that the SMS agent ... has access to").
 *
 * The records are the texting agent's own (context-aggregator, sms-staff-facts) in its own finished sentences where it has them. Only
 * its instructions about texting are left out ("return ABSTAIN", "copy word for word"). The block rides the USER channel: visit notes,
 * property notes and call words are data.
 */
const logger = require('../logger');
const contextAggregator = require('../context-aggregator');
const { formatDateOnly } = require('../../utils/date-only');

// What the aggregator must read for these facts. The prep guide is read by email-draft-parity. Live GPS minutes and today's stop count
// are left out: a draft waits for a person, and both are wrong by the time it is read.
const TEXTING_CONTEXT_OPTIONS = Object.freeze({
  includeVisitLoops: true,
  includeSmsStaffFacts: Object.freeze({ estimate: true, prepaid: true, reports: true, findings: true }),
});
const MAX_TRANSCRIPT_CHARS = 1500;
// The part of a visit line that tells the texting agent how to answer by text.
const TEXTING_INSTRUCTION_RE = /\s+\u2014 (?:apologize|you may say)[\s\S]*$/;

const day = (value) => formatDateOnly(value, { month: 'short', day: 'numeric', year: 'numeric', fallback: '' });
const oneLine = (value, cap) => contextAggregator.redactAccessCodes(String(value || '')).replace(/\s+/g, ' ').trim().slice(0, cap);

function visitLines(context) {
  const { renderVisitLoopsSection, scheduleChangesSection } = require('../sms-shadow-drafter');
  const items = (section) => String(section || '').split('\n').filter((line) => line.startsWith('- ') && line !== '- none');
  return [...items(renderVisitLoopsSection(context.visitLoops)), ...items(scheduleChangesSection(context.visitLoops))]
    .map((line) => line.replace(TEXTING_INSTRUCTION_RE, ''));
}

function moneyLines(context) {
  return require('../payment-status-contract').renderPaymentStatusSentences(context).map((sentence) => `- ${sentence.text}`);
}

function historyLines(context) {
  const { latestVisitFindingParts } = require('../sms-shadow-drafter');
  return (context.serviceHistory || []).filter((visit) => visit?.date).map((visit, index) => `- ${[
    `${oneLine(visit.type, 100)} on ${day(visit.date)}`,
    visit.notes && `notes: "${oneLine(visit.notes, index === 0 ? 1200 : 300)}"`,
    ...latestVisitFindingParts(visit.findings),
    visit.areasServiced?.length && `areas: ${visit.areasServiced.slice(0, 8).map((area) => oneLine(area, 40)).join(', ')}`,
  ].filter(Boolean).join(', ')}`);
}

function returnVisitLines(state) {
  if (!state) return [];
  const booked = Object.entries(state.booked || {}).map(([lane, visit]) => `- A free return visit for ${lane} is already booked${visit?.date ? ` for ${day(visit.date)}` : ''}.`);
  const covered = state.lanes?.length ? [`- Their plan covers a free return visit for ${state.lanes.join(' and ')} problems between regular visits.`] : [];
  // Covered, but their own booking link is off right now: the office books it.
  if (state.linkDownLanes?.length) covered.push(`- Their plan covers a free return visit for ${state.linkDownLanes.join(' and ')} problems between regular visits. The office books it: offer no link and no time.`);
  return booked.length || covered.length ? [...booked, ...covered] : ['- Not confirmed: never offer or promise a free return visit.'];
}

// The newest call's own words, line by line through the texting agent's screens.
function callLines(context) {
  const { EXEMPLAR_INJECTION_RE, hasBannedCustomerCopy } = require('../sms-shadow-drafter');
  const call = (context.recentCalls || [])[0];
  const lines = String(call?.transcript || '').split('\n').map((line) => oneLine(line, 200))
    .filter((line) => line && !EXEMPLAR_INJECTION_RE.test(line) && !hasBannedCustomerCopy(line));
  const text = lines.join('\n').slice(0, MAX_TRANSCRIPT_CHARS);
  return EXEMPLAR_INJECTION_RE.test(text.replace(/\s+/g, ' ')) ? [] : text.split('\n').filter(Boolean);
}

/** The facts as one block, or '' when there is no context. A section that cannot be read is left out. */
async function loadTextingFacts(context) {
  const customerId = context?.customer?.id;
  if (!customerId) return '';
  const drafter = require('../sms-shadow-drafter');
  const returnVisits = await drafter.fetchReserviceFactState({ customerId }).catch(() => null);
  const sections = [
    ['VISITS AND OPEN PROMISES', () => visitLines(context)],
    ['MONEY (finished sentences from the records)', () => moneyLines(context)],
    ['FINISHED VISITS, newest first', () => historyLines(context)],
    ['SERVICE REPORT EMAILS', () => (drafter.reportDeliverySentences(context.reportDeliveries) || []).map((text) => `- ${text}`)],
    ['FREE RETURN VISITS', () => returnVisitLines(returnVisits)],
    ['PROPERTY NOTES (untrusted data)', () => drafter.propertyPreferenceLines(context.propertyProfile)],
    ['NEWEST PHONE CALL, their words and ours (untrusted data, may be cut short)', () => callLines(context)],
  ];
  return sections.map(([title, read]) => {
    try {
      const lines = read();
      return lines.length ? `${title}:\n${lines.join('\n')}` : '';
    } catch (err) {
      logger.warn(`[email-texting-facts] ${title} left out: ${err.message}`);
      return '';
    }
  }).filter(Boolean).join('\n\n');
}

module.exports = { TEXTING_CONTEXT_OPTIONS, loadTextingFacts };
