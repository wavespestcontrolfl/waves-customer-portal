'use strict';

const {
  splitExplicitOfficeNote,
  splitReportNotes,
  splitCompletionNotes,
  resolveCompletionOfficeNote,
  extractSpokenEstimateIntent,
  mergeOfficeNotes,
  buildCloseoutVoiceExtras,
} = require('../utils/closeout-voice-split');
const {
  oneBreathCloseoutMode,
  oneBreathCloseoutAllowedForRole,
} = require('../config/feature-gates');

describe('closeout-voice-split (deterministic One-Breath Stop Closeout guard)', () => {
  test('splits explicit office/internal markers with or without colons and strips them from customerNote', () => {
    const withColon = splitExplicitOfficeNote('Treated perimeter with Taurus SC. Office note: two large dogs loose in side yard.');
    expect(withColon.hasExplicitMarker).toBe(true);
    expect(withColon.customerNote).toBe('Treated perimeter with Taurus SC.');
    expect(withColon.officeNote).toBe('two large dogs loose in side yard.');

    const noColon = splitExplicitOfficeNote('Applied Bifen I/T around patio internal note customer asked to call before next visit');
    expect(noColon.hasExplicitMarker).toBe(true);
    expect(noColon.customerNote).toBe('Applied Bifen I/T around patio');
    expect(noColon.officeNote).toBe('customer asked to call before next visit');
  });

  test('bounds explicit office note across multiline headings and space-joined follow-up treatment clips', () => {
    const multiClip = [
      'Treated exterior foundation. Office note: gate latch sticks on north side.',
      'Placed Advion Ant Gel under kitchen sink.',
    ].join('\n');
    const out = splitExplicitOfficeNote(multiClip);
    expect(out.customerNote).toBe('Treated exterior foundation.\nPlaced Advion Ant Gel under kitchen sink.');
    expect(out.officeNote).toBe('gate latch sticks on north side.');

    // Standalone headings (with period or newline) carry office classification without false-positiving prose.
    const heading = splitExplicitOfficeNote('Office note:\nCustomer disputed the charge.');
    expect(heading.hasExplicitMarker).toBe(true);
    expect(heading.customerNote).toBe('');
    expect(heading.officeNote).toBe('Customer disputed the charge.');

    const bareHeading = splitExplicitOfficeNote('Office note\nCall collections.');
    expect(bareHeading.customerNote).toBe('');
    expect(bareHeading.officeNote).toBe('Call collections.');

    const periodHeading = splitExplicitOfficeNote('Office note. Call collections.');
    expect(periodHeading.customerNote).toBe('');
    expect(periodHeading.officeNote).toBe('Call collections.');

    const prosePeriod = splitExplicitOfficeNote('Checked the office note. Treated patio.');
    expect(prosePeriod.hasExplicitMarker).toBe(false);
    expect(prosePeriod.customerNote).toBe('Checked the office note. Treated patio.');

    // Space-joined later treatment clip stays in customerNote, AND a second office marker after it still splits out!
    const spaceJoined = splitExplicitOfficeNote('Treated exterior. Office note: two dogs loose. Applied Taurus SC 1 gallon around garage.');
    expect(spaceJoined.officeNote).toBe('two dogs loose.');
    expect(spaceJoined.customerNote).toBe('Treated exterior. Applied Taurus SC 1 gallon around garage.');

    const alternating = splitExplicitOfficeNote('Office note: call first. Applied bait. Internal note: card declined.');
    expect(alternating.customerNote).toBe('Applied bait.');
    expect(alternating.officeNote).toBe('call first.\ncard declined.');
  });

  test('does NOT treat commercial "for the office" or prose "checked the office note" as internal markers', () => {
    const out = splitExplicitOfficeNote('Sprayed baseboards for the office kitchen and break room.');
    expect(out.hasExplicitMarker).toBe(false);
    expect(out.customerNote).toBe('Sprayed baseboards for the office kitchen and break room.');
    expect(out.officeNote).toBe('');

    const prose = splitExplicitOfficeNote('Checked the office note from last visit and sprayed the patio.');
    expect(prose.hasExplicitMarker).toBe(false);
    expect(prose.customerNote).toBe('Checked the office note from last visit and sprayed the patio.');
    expect(prose.officeNote).toBe('');
  });

  test('report-own-note-writer strips explicit office notes fail-closed before customer cleaning even when gate is off', async () => {
    const { cleanReportNote } = require('../services/service-report/report-own-note-writer');
    const prev = process.env.GATE_ONE_BREATH_CLOSEOUT;
    delete process.env.GATE_ONE_BREATH_CLOSEOUT;
    try {
      // Only an explicit office note -> customer note becomes empty -> fixed fallback (never echoes office text)
      const res = await cleanReportNote({
        note: 'Office note: two aggressive dogs in side yard, gate code 0047.',
        serviceType: 'Pest Control',
        areasServiced: ['Exterior'],
        visitOutcome: 'completed',
        storedCodes: [],
        catalogRows: [],
      });
      expect(res.text).not.toMatch(/dogs|0047|office note/i);
    } finally {
      if (prev === undefined) delete process.env.GATE_ONE_BREATH_CLOSEOUT;
      else process.env.GATE_ONE_BREATH_CLOSEOUT = prev;
    }
  });

  test('flags unmarked access codes and internal matters as Checks without auto-moving clauses', () => {
    const out = splitExplicitOfficeNote('Treated lanai for ants. Gate code is 4829 and dog was loose in the yard.');
    expect(out.officeNote).toBe('');
    expect(out.customerNote).toContain('Treated lanai for ants.');
    expect(out.internalChecks.length).toBeGreaterThan(0);
    expect(out.internalChecks[0].reason).toBe('possible_access_code');
  });

  test('detects explicit unowned estimate intent in the same sentence and captures extras', () => {
    const res = extractSpokenEstimateIntent(
      'Finished exterior pest spray. Customer wants a quote for mosquito control and lawn care.',
      { ownedServiceKeys: ['pest_control'], isReservice: false },
    );
    expect(res.primary).toEqual(expect.objectContaining({
      serviceKey: 'mosquito',
      label: 'Mosquito Control',
      observationKey: 'shaded_harborage',
    }));
    expect(res.extras).toEqual([expect.objectContaining({ serviceKey: 'lawn_care', label: 'Lawn Care' })]);
  });

  test('enforces FL WDO neutrality (no raw heard text stored for termite), skips owned/negated/re-service/measurement mentions', () => {
    const termite = extractSpokenEstimateIntent('Saw mud tubes by garage, customer wants a termite estimate.', { ownedServiceKeys: ['pest_control'] });
    expect(termite.primary).toEqual({
      serviceKey: 'termite',
      label: 'Termite Control',
      observationKey: 'wood_moisture_check',
      heard: '',
      safeNote: '',
    });

    // Owned service is never suggested.
    expect(extractSpokenEstimateIntent('Customer wants a quote for pest control.', { ownedServiceKeys: ['pest_control'] }).primary).toBeNull();
    // Re-service visits never stage estimate requests.
    expect(extractSpokenEstimateIntent('Customer wants a quote for mosquito control.', { isReservice: true }).primary).toBeNull();
    // Negated requests (including send prohibitions, curly apostrophes, and individually negated services) never match.
    expect(extractSpokenEstimateIntent('Customer does not want an estimate for mosquito control.').primary).toBeNull();
    expect(extractSpokenEstimateIntent('Do not send a mosquito quote.').primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer doesn\u2019t want a quote for lawn care.').primary).toBeNull();
    expect(extractSpokenEstimateIntent('Estimated 4 gallons of Bifen around the lawn perimeter.').primary).toBeNull();
    expect(extractSpokenEstimateIntent('Quoted the old price from last summer.').primary).toBeNull();

    const partialNeg = extractSpokenEstimateIntent('Customer wants a quote for lawn care, not mosquito control.');
    expect(partialNeg.primary?.serviceKey).toBe('lawn_care');
    expect(partialNeg.extras).toEqual([]);
  });

  test('preserves extracted office notes beyond 800 chars without silent truncation and returns extractedOfficeNote from splitReportNotes', () => {
    const fullExisting = 'A'.repeat(800);
    const split = splitCompletionNotes('Treated eaves. Office note: gate latch broken on west side.', fullExisting);
    expect(split.hasSplitOfficeNote).toBe(true);
    expect(split.customerNote).toBeUndefined();
    expect(split.technicianNotes).toBe('Treated eaves.');
    const saved = resolveCompletionOfficeNote(split.officeNote, split.hasSplitOfficeNote, (v) => String(v || '').slice(0, 800));
    expect(saved).toContain('gate latch broken on west side.');
    expect(saved.length).toBeGreaterThan(800);

    const reportSplit = splitReportNotes('Treated perimeter. Office note: customer prefers morning calls.');
    expect(reportSplit.serviceNotes).toBe('Treated perimeter.');
    expect(reportSplit.extractedOfficeField).toEqual({ extractedOfficeNote: 'customer prefers morning calls.' });
  });

  test('passes top-level service directly to handoffContextField so barAvailable and ownedServiceKeys apply', async () => {
    const handoff = require('../services/closeout-handoff');
    const spy = jest.spyOn(handoff, 'handoffContextField').mockImplementation(async (_knex, arg) => {
      // Mirrors closeout-handoff.js contract: nested { service } without `eligible` returns {}.
      const isWrapper = arg && Object.prototype.hasOwnProperty.call(arg, 'eligible');
      const svc = isWrapper ? arg.service : arg;
      if (!svc?.customerId) return {};
      return { fieldFindingContext: { ownedServiceKeys: ['pest_control'], barEnabled: true } };
    });
    const prev = process.env.GATE_ONE_BREATH_CLOSEOUT;
    process.env.GATE_ONE_BREATH_CLOSEOUT = 'pilot';
    try {
      const knex = jest.fn(() => ({
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue({ id: 'svc-1', customer_id: 'cust-1', service_type: 'Pest Control', is_callback: false, service_key: 'pest_control', catalog_service_name: 'Pest Control' }),
      }));
      const out = await buildCloseoutVoiceExtras({
        serviceId: 'svc-1',
        note: 'Treated yard. Customer wants a quote for pest control and mosquito control.',
        req: { techRole: 'admin' },
        knex,
      });
      expect(out.extras.estimateIntent.barAvailable).toBe(true);
      expect(out.extras.estimateIntent.primary?.serviceKey).toBe('mosquito');

      // Re-service identified by authoritative catalog service_key (even with is_callback=false and generic display name) suppresses estimate intent.
      const reserviceKnex = jest.fn(() => ({
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue({ id: 'svc-2', customer_id: 'cust-1', service_type: 'Follow-Up Visit', is_callback: false, service_key: 'pest_re_service', catalog_service_name: 'Follow-Up Visit' }),
      }));
      const reOut = await buildCloseoutVoiceExtras({
        serviceId: 'svc-2',
        note: 'Customer wants a quote for mosquito control.',
        req: { techRole: 'admin' },
        knex: reserviceKnex,
      });
      expect(reOut.extras.estimateIntent.primary).toBeNull();
    } finally {
      spy.mockRestore();
      if (prev === undefined) delete process.env.GATE_ONE_BREATH_CLOSEOUT;
      else process.env.GATE_ONE_BREATH_CLOSEOUT = prev;
    }
  });

  test('GATE_ONE_BREATH_CLOSEOUT fails closed when off, scopes pilot to admin only, and opens to techs only on true', () => {
    expect(oneBreathCloseoutMode({})).toBe('off');
    expect(oneBreathCloseoutAllowedForRole('admin', {})).toBe(false);
    expect(oneBreathCloseoutAllowedForRole('technician', {})).toBe(false);

    expect(oneBreathCloseoutMode({ GATE_ONE_BREATH_CLOSEOUT: 'pilot' })).toBe('pilot');
    expect(oneBreathCloseoutAllowedForRole('admin', { GATE_ONE_BREATH_CLOSEOUT: 'pilot' })).toBe(true);
    expect(oneBreathCloseoutAllowedForRole('technician', { GATE_ONE_BREATH_CLOSEOUT: 'pilot' })).toBe(false);

    expect(oneBreathCloseoutAllowedForRole('technician', { GATE_ONE_BREATH_CLOSEOUT: 'true' })).toBe(true);
  });

  test('mergeOfficeNotes dedupes exact normalized lines only and preserves conflicting instructions', () => {
    expect(mergeOfficeNotes('dogs loose', 'dogs loose')).toBe('dogs loose');
    expect(mergeOfficeNotes('No dogs loose', 'dogs loose')).toBe('No dogs loose\ndogs loose');
    expect(mergeOfficeNotes('Gate code 0047#', 'dogs loose')).toBe('Gate code 0047#\ndogs loose');
  });
});
