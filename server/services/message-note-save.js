'use strict';

// Saves a customer's lasting request from a text or an email on their profile, in their own words, as a new
// "[text <date>]" or "[email <date>]" line (owner 2027-01-01: save lasting requests by themselves, and the ones where
// it is unclear whether they last; never a one-visit one). Both readers (sms-operational-actions.js,
// email-operational-actions.js) call it inside their own transaction, under the property-preferences lock.
// A line is added, never written over another, so a note staff typed always stays.

const { resolvePropertyPreferencesTarget, applyPropertyPreferenceValue } = require('./data-hygiene/property-preferences');
const { stalePendingExtractionProposals, findPendingExtractionProposal } = require('./data-hygiene/proposal-store');
const { recordAuditEvent } = require('./audit-log');

// The notes a technician reads as running text. The two irrigation notes stay with a person: saving one also marks
// the home as having an irrigation system.
const NOTE_FIELDS = new Set(['special_instructions', 'access_notes', 'pet_details', 'parking_notes']);

// What to do with one note. 'apply' saves it, 'unchanged' means the profile already says it, and anything else holds
// it for a person. A one-visit label or one-visit wording always holds; an unclear length alone does not.
function noteVerdict(fact, { properties, current, senderUnproven, senderIsPrimary, sourceAt, channel, oneVisitWords }) {
  if (senderUnproven) return 'sender_unproven';
  if (!senderIsPrimary) return 'contact_authority';
  if (properties.length !== 1 || fact.property_id !== properties[0].id) return 'property_ambiguous';
  if (fact.duration === 'visit_only' || oneVisitWords) return 'temporary_instruction';
  const { planNote } = require('./sms-text-note-buttons');
  const plan = planNote(fact, current?.[fact.field] ?? null, { sourceAt, channel });
  if (plan.refusal) return 'value_too_long';
  return plan.value === null ? 'unchanged' : 'apply';
}

// Writes the line; returns the outcome and the profile row as it now stands. `source`: { channel, id, at, twilioSid }.
// While a suggestion from a later message waits for staff, this write would break its before-value check, so the note
// is held and its alert rings instead (the alert's Save button refuses for the same reason until that one is settled).
async function saveNote({ trx, customerId, fact, current, source, extractorVersion }) {
  if (await findPendingExtractionProposal({ trx, scope_id: customerId, field: fact.field,
    newerThan: source.at, sameMessageSid: source.twilioSid || null })) return { outcome: 'newer_note_waiting', current: current || {} };
  const { planNote } = require('./sms-text-note-buttons');
  const before = current?.[fact.field] ?? null;
  const { value } = planNote(fact, before, { sourceAt: source.at, channel: source.channel });
  const proposal = { scope_id: customerId, field: fact.field, resource_id: current?.id || null };
  const target = await resolvePropertyPreferencesTarget({ trx, proposal, currentRaw: before });
  await applyPropertyPreferenceValue({ trx, proposal, target, proposedRaw: value });
  // A suggestion waiting from this message or an older one would now fail its before-value check.
  await stalePendingExtractionProposals({ trx, scope_id: customerId, field: fact.field,
    notNewerThan: source.at, sameMessageSid: source.twilioSid || null });
  await recordAuditEvent({ trx, critical: true, actor_type: 'system', action: `${source.channel}.property_preference.updated`,
    resource_type: 'property_preferences', resource_id: target.id,
    metadata: { [source.channel === 'email' ? 'email_id' : 'sms_log_id']: source.id, customer_id: customerId,
      property_id: fact.property_id, field: fact.field, extractor_version: extractorVersion, via: 'note_line' } });
  return { outcome: 'applied', current: { ...target, [fact.field]: value } };
}

module.exports = { NOTE_FIELDS, noteVerdict, saveNote };
