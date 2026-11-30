'use strict';

const {
  _private: { ARRAY_WITH_CLICK_FOLLOWUP_RE, VISIT_HOLD_CHECKIN_ENTRY_RE },
} = require('../models/migrations/20261130010000_visit_hold_checkin_drafts');
const {
  buildDay7CheckinDraftBody,
  countTrailingConsecutiveHolds,
} = require('../services/visit-hold');
const {
  detectHoldDeferralPhrase,
  extractCallerTextFromTranscript,
  visitHoldSuggestionButtons,
  SUGGEST_DONE_WHEN,
} = require('../services/visit-hold-suggestions');
const { composeAdminAlert, buttonViolations } = require('../services/admin-alert-compose');
const { countSegments } = require('../services/messaging/segment-counter');

const TRIGGER_FIXTURE = `
CREATE OR REPLACE FUNCTION public.block_message_drafts_when_disabled()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
    declare
      enabled boolean;
    begin
      if (NEW.drafter is distinct from 'house_voice' or NEW.status is distinct from 'shadow')
         and not coalesce(
           NEW.status = 'pending' and NEW.intent = any (ARRAY['click_followup', 'estimate_clarify', 'photo_triage']::text[]),
           false
         ) and NEW.campaign_type is null then
        select lower(value) = 'true' into enabled
          from system_config where key = 'legacy_ai_drafts_enabled';
        if coalesce(enabled, false) is not true then
          raise exception 'legacy_ai_drafts_disabled' using errcode = 'P0001';
        end if;
      end if;
      return new;
    end;
    $function$
`;

describe('Visit Hold Part B unit guards', () => {
  test('migration trigger splice adds and removes visit_hold_checkin cleanly', () => {
    expect(ARRAY_WITH_CLICK_FOLLOWUP_RE.test(TRIGGER_FIXTURE)).toBe(true);
    const patched = TRIGGER_FIXTURE.replace(ARRAY_WITH_CLICK_FOLLOWUP_RE, "$1, 'visit_hold_checkin']::text[]");
    expect(patched).toContain("ARRAY['click_followup', 'estimate_clarify', 'photo_triage', 'visit_hold_checkin']::text[]");
    expect(VISIT_HOLD_CHECKIN_ENTRY_RE.test(patched)).toBe(true);
    expect(patched.replace(VISIT_HOLD_CHECKIN_ENTRY_RE, '')).toBe(TRIGGER_FIXTURE);
    const broken = TRIGGER_FIXTURE.replace(/ARRAY\[[^\]]+\]::text\[\]/, 'false');
    expect(ARRAY_WITH_CLICK_FOLLOWUP_RE.test(broken)).toBe(false);
  });

  test('day-7 check-in draft copy says Waves, avoids owner name, and fits <= 2 SMS segments', () => {
    const body = buildDay7CheckinDraftBody({ firstName: 'Tony', serviceType: 'Quarterly Pest Control' });
    expect(body).toContain('Hi Tony');
    expect(body).toContain('Waves');
    expect(body).not.toMatch(/Waves Pest Control & Lawn Care|Adam/i);
    expect(countSegments(body).segmentCount).toBeLessThanOrEqual(2);

    const longNameBody = buildDay7CheckinDraftBody({
      firstName: 'AlexandriaLongFirstNameThatExceedsStandardLengthLimits',
      serviceType: 'Bi-Monthly Exterior Perimeter Pest Control With Yard Treatment',
    });
    expect(countSegments(longNameBody).segmentCount).toBeLessThanOrEqual(2);
  });

  test('detectHoldDeferralPhrase catches deferral phrasing and rejects false positives', () => {
    expect(detectHoldDeferralPhrase("I'll get back to you when we are back in town")).toMatchObject({ matched: true });
    expect(detectHoldDeferralPhrase('Please put my visit on hold for now')).toMatchObject({ matched: true });
    expect(detectHoldDeferralPhrase('Can we hold off on the visit until I call back?')).toMatchObject({ matched: true });
    expect(detectHoldDeferralPhrase("I'm not ready yet, I'll call you back next week")).toMatchObject({ matched: true });

    expect(detectHoldDeferralPhrase("Don't put it on hold, keep Friday")).toMatchObject({ matched: false });
    expect(detectHoldDeferralPhrase("Don't put my appointment on hold, keep Friday")).toMatchObject({ matched: false });
    expect(detectHoldDeferralPhrase('Do not put the appointment on hold')).toMatchObject({ matched: false });
    expect(detectHoldDeferralPhrase("Don't hold off on the visit")).toMatchObject({ matched: false });
    expect(detectHoldDeferralPhrase("I'll get back to you on the quote after I talk to my spouse")).toMatchObject({ matched: false });
    expect(detectHoldDeferralPhrase('See you Tuesday morning!')).toMatchObject({ matched: false });
  });

  test('extractCallerTextFromTranscript only keeps caller/customer turns', () => {
    const agentOnly = 'Agent: No problem, I will get back to you on that.\nCaller: Sounds good, thanks.';
    expect(extractCallerTextFromTranscript(agentOnly)).toBe('Sounds good, thanks.');
    expect(detectHoldDeferralPhrase(extractCallerTextFromTranscript(agentOnly)).matched).toBe(false);

    const callerDeferred = 'Agent: Want to keep Thursday?\nCaller: Actually I will get back to you when I am ready.';
    expect(detectHoldDeferralPhrase(extractCallerTextFromTranscript(callerDeferred)).matched).toBe(true);

    expect(extractCallerTextFromTranscript("Unlabeled text where I'll get back to you")).toBe('');
  });

  test('visit hold suggestion bell & buttons satisfy admin-alert-compose contract', () => {
    const buttons = visitHoldSuggestionButtons();
    expect(buttonViolations(buttons)).toEqual([]);
    const composed = composeAdminAlert({
      area: 'Schedule',
      action: "Schedule — consider holding Tony's visit",
      why: 'Tony said they will get back to us (call) about their Quarterly Pest Control visit.',
      severity: 'needs-you',
      link: '/admin/customers?customerId=c-1',
      subject: { type: 'visit', id: 'v-1' },
      doneWhen: SUGGEST_DONE_WHEN,
      who: 'person',
      buttons,
    });
    expect(composed.metadata.buttons.kind).toBe('visit_hold_suggestion');
    expect(composed.metadata.buttons.items.map((i) => i.id)).toEqual(['put_on_hold', 'not_now']);
  });

  test('countTrailingConsecutiveHolds flags 2 consecutive holds and resets on a completed visit', () => {
    expect(countTrailingConsecutiveHolds([])).toEqual({
      likelyToCancel: false, consecutiveHolds: 0, latestHeldAt: null,
    });
    expect(countTrailingConsecutiveHolds([
      { id: 'v1', status: 'pending', held_at: '2026-11-25T10:00:00Z' },
    ])).toEqual({
      likelyToCancel: false, consecutiveHolds: 1, latestHeldAt: '2026-11-25T10:00:00Z',
    });
    expect(countTrailingConsecutiveHolds([
      { id: 'v2', status: 'confirmed', held_at: '2026-11-28T10:00:00Z' },
      { id: 'v1', status: 'skipped', held_at: null, hold_released_at: '2026-11-20T10:00:00Z' },
      { id: 'v0', status: 'completed', held_at: null, hold_released_at: null },
    ])).toEqual({
      likelyToCancel: true, consecutiveHolds: 2, latestHeldAt: '2026-11-28T10:00:00Z',
    });
    expect(countTrailingConsecutiveHolds([
      { id: 'v3', status: 'pending', held_at: '2026-11-28T10:00:00Z' },
      { id: 'v2', status: 'completed', held_at: null, hold_released_at: '2026-11-20T10:00:00Z' },
      { id: 'v1', status: 'skipped', held_at: null, hold_released_at: '2026-11-10T10:00:00Z' },
    ])).toEqual({
      likelyToCancel: false, consecutiveHolds: 1, latestHeldAt: '2026-11-28T10:00:00Z',
    });
  });

  test('sms-auto-send never auto-sends pending visit_hold_checkin drafts', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '../services/sms-auto-send.js'), 'utf8');
    // Auto-send executor operates exclusively on shadow drafts linked to inbound sms_log rows.
    expect(src).toContain("status: 'shadow'");
    expect(src).not.toContain('visit_hold_checkin');
  });
});
