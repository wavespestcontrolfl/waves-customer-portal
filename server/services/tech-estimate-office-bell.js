'use strict';

/**
 * The technician estimate tool, step 2b (GATE_TECH_ESTIMATES, owner 2026-11-09): when a technician saves an estimate the
 * office must check first (tech_estimates.office_first_reasons is not empty), the admin bell rings ONCE. A quote he may
 * send himself rings nothing. Nothing here texts, emails or calls a customer.
 *
 * Contract: docs/admin-notifications.md. Category `estimate` with an explicit `bell: true` (the tag the consumer-notice and
 * converter bells use), area Estimates, severity needs-you, who person, subject the estimate, link the admin estimate
 * record. dedupeKey `tech-estimate-office-first:<estimate id>` WITHOUT dedupeOpenOnly: a closed row still holds the key, so an
 * estimate that never went out rings once (no RERING entry is owed; that registry is for open-only dedupe). One the customer
 * already has adds `:<sent time>`, so it can ring once more after each send.
 *
 * Done-when `estimate_sent_or_closed`: the relevance sweep (admin-alert-relevance.js, class tech_estimate_office_first)
 * closes the row once the estimate is sent, accepted, declined, expired or archived, or gone (a queued, in-flight or failed
 * send keeps it open). The sweep, not this file, owns clearing it.
 */

const db = require('../models/db');
const compose = require('./admin-alert-compose');
const { fitAction, lookupCustomerName, tidyName } = require('./admin-alert-names');
const { ONE_TIME_HOLD_DOLLARS } = require('./tech-estimate-price');

const KEY_PREFIX = 'tech-estimate-office-first:';
const DONE_WHEN = 'estimate_sent_or_closed';
const TECH_NAME_CHARS = 12;

// What a changed measured fact is called to the office, in the order the tool lists the facts.
const FACT_WORDS = { homeSqFt: 'the home size', lotSqFt: 'the lot size', stories: 'the number of stories', perimeterLF: 'the distance around the home' };
const FACT_ORDER = Object.keys(FACT_WORDS);

const WAITS = 'waits for your check before it goes.';
const limitText = () => `$${ONE_TIME_HOLD_DOLLARS.toLocaleString('en-US')}`;

const factOf = (reason) => (String(reason).startsWith('changed_fact:') ? String(reason).slice('changed_fact:'.length) : null);

// The first reason in a fixed priority, as one plain sentence: a changed fact, a one-time job over the limit, a price the
// engine flagged, then a possible current customer. The full list goes in `detail`.
function whyFor(detailed) {
  const changed = FACT_ORDER.find((fact) => detailed.includes(`changed_fact:${fact}`));
  if (changed) return `The technician changed ${FACT_WORDS[changed]}, so it ${WAITS}`;
  if (detailed.includes('earlier_send')) return 'An earlier text from the phone may have gone, so check before it goes again.';
  if (detailed.includes('one_time_over_limit')) return `A one-time job over ${limitText()} ${WAITS}`;
  if (detailed.includes('engine_review')) return 'The price needs your check before it goes.';
  return 'This may be a current customer, so check who it is before it goes.';
}

function detailFor(detailed) {
  const words = detailed.map((reason) => {
    const fact = factOf(reason);
    if (fact) return `the technician changed ${FACT_WORDS[fact] || 'a measured fact'}`;
    return {
      one_time_over_limit: `a one-time job is over ${limitText()}`,
      earlier_send: 'an earlier text from the phone did not go or may have gone',
      engine_review: 'the price engine flagged a line for review',
      member_address: 'the address matches a customer who is not linked to this estimate',
      phone_matches_customer: 'the phone number matches a current customer',
    }[reason] || 'a check the tool makes';
  });
  return `A technician saved this estimate and it waits for the office before it can be sent: ${words.join('; ')}.`;
}

// A name for the headline: letters, spaces, apostrophes, hyphens and ampersands only (a typed name can carry digits or
// symbols the headline rules refuse).
const plainName = (name) => tidyName(String(name || '').replace(/[^\p{L}\p{M}\s'’&-]+/gu, ' '));

async function whoFor(estimate) {
  return plainName(estimate.customer_name) || plainName(await lookupCustomerName(db, estimate.customer_id)) || 'a new customer';
}

function techFirstName(technician) {
  return plainName(String(technician?.name || '').trim().split(/\s+/)[0]).slice(0, TECH_NAME_CHARS) || 'the technician';
}

// Raises the one bell. Throws when the alert cannot be raised: the caller catches it, because the estimate is saved and the
// office also sees it in the estimate list.
async function raise({ estimate, technician, why, detail }) {
  const tech = techFirstName(technician);
  const who = await whoFor(estimate);
  const id = String(estimate.id);
  return compose.raiseAdminAlert('estimate', {
    area: 'Estimates',
    action: fitAction('Estimates', who, [(name) => `check ${tech}'s estimate for ${name}`]),
    why,
    severity: 'needs-you',
    link: `/admin/estimates?estimateId=${encodeURIComponent(id)}`,
    subject: { type: 'estimate', id },
    doneWhen: DONE_WHEN,
    who: 'person',
  }, {
    bell: true,
    // An estimate the customer already has can need the office again: one bell for each time it went out.
    dedupeKey: `${KEY_PREFIX}${id}${estimate.sent_at ? `:${new Date(estimate.sent_at).getTime()}` : ''}`,
    detail,
    metadata: { estimateId: id, customerId: estimate.customer_id || null, technicianId: technician?.id || null },
  });
}

const ringOfficeFirst = ({ estimate, detailed, technician }) => raise({ estimate, technician, why: whyFor(detailed), detail: detailFor(detailed) });

// Step 4: a text the technician's send could not deliver (or whose outcome is unknown) is the office's to send. Same bell and
// key as above: a quote he may send himself holds no office-first bell, so the key is free, and the sweep (class
// tech_estimate_office_first) keeps the row open until the estimate is sent or closed.
// `channels` is what the sender answered for each one, when the technician could choose text, email or both.
const outcomeOf = (channel) => (channel.ok ? 'went' : channel.uncertain ? 'may have gone' : 'did not go');
function ringSendFailed({ estimate, technician, channels = null }) {
  const tried = Object.entries({ text: channels?.sms, email: channels?.email }).filter(([, channel]) => channel);
  if (!tried.length) {
    return raise({
      estimate,
      technician,
      why: 'The text did not go from the phone, so check the estimate and send it.',
      detail: 'A technician tried to text this estimate from the phone and it did not go, or the app cannot tell if it went. Check the send history on the estimate before you send it.',
    });
  }
  const unsure = tried.some(([, channel]) => channel.uncertain);
  return raise({
    estimate,
    technician,
    why: unsure ? 'The app cannot tell if the estimate went, so check its send history first.' : 'The estimate did not go from the phone, so check it and send it.',
    detail: `A technician sent this estimate from the phone. ${tried.map(([name, channel]) => `The ${name} ${outcomeOf(channel)}.`).join(' ')} Check the send history on the estimate before you send it again.`,
  });
}

const ringRaiseCoverageReview = ({ estimate, technician }) => raise({
  estimate,
  technician,
  why: 'This raised estimate may match a current customer plan, so review coverage and pricing before sending.',
  detail: 'A technician tried to send a raised estimate from the phone and a send-time active-plan check held it. Verify whether this customer already holds an active plan for the quoted service before sending (existing plans stay on the office 30-day notice).',
});

module.exports = { ringOfficeFirst, ringSendFailed, ringRaiseCoverageReview, whoFor, techFirstName, KEY_PREFIX, DONE_WHEN, _private: { whyFor, detailFor } };
