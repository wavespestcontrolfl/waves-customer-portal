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

  test('keeps everything after an explicit office marker private until an explicit customer section heading', () => {
    const withSection = [
      'WHAT WE DID',
      'Treated exterior foundation. Office note: gate latch sticks on north side.',
      'NEXT STEPS',
      'Keep mulch pulled back from siding.',
    ].join('\n');
    const out = splitExplicitOfficeNote(withSection);
    expect(out.customerNote).toBe('WHAT WE DID\nTreated exterior foundation.\nNEXT STEPS\nKeep mulch pulled back from siding.');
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

    // Fail-closed: treatment-like verbs ("Applied credit...") and prose ("Next steps for billing...") NEVER leak back to customer copy.
    const billingVerb = splitExplicitOfficeNote('Office note: Call manager. Applied credit to the wrong account. Send to collections.');
    expect(billingVerb.customerNote).toBe('');
    expect(billingVerb.officeNote).toBe('Call manager. Applied credit to the wrong account. Send to collections.');

    const proseNextSteps = splitExplicitOfficeNote('Office note: Call manager.\nNext steps for billing are private.\nWHAT TO EXPECT\nAnt activity drops over 7 days.');
    expect(proseNextSteps.officeNote).toBe('Call manager.\nNext steps for billing are private.');
    expect(proseNextSteps.customerNote).toBe('WHAT TO EXPECT\nAnt activity drops over 7 days.');

    const whatsNext = splitExplicitOfficeNote('Office note: Hold invoice.\nWHAT\u2019S NEXT\nCall if ants return.');
    expect(whatsNext.officeNote).toBe('Hold invoice.');
    expect(whatsNext.customerNote).toBe('WHAT\u2019S NEXT\nCall if ants return.');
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
      observationKey: '',
    }));
    expect(res.extras).toEqual([expect.objectContaining({ serviceKey: 'lawn_care', label: 'Lawn Care', observationKey: '' })]);
  });

  test('enforces FL WDO neutrality (no raw heard text stored for termite), skips owned/negated/re-service/measurement mentions', () => {
    const termite = extractSpokenEstimateIntent('Saw mud tubes by garage, customer wants a termite estimate.', { ownedServiceKeys: ['pest_control'] });
    expect(termite.primary).toEqual({
      serviceKey: 'termite',
      label: 'Termite Control',
      observationKey: '',
      heard: '',
      safeNote: '',
    });

    // Owned service (including canonical waveguard-existing-services keys) is never suggested.
    expect(extractSpokenEstimateIntent('Customer wants a quote for pest control.', { ownedServiceKeys: ['pest_control'] }).primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer wants a quote for rodent bait stations.', { ownedServiceKeys: ['rodent_bait'] }).primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer wants a quote for termite control.', { ownedServiceKeys: ['termite_bait'] }).primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer wants a quote for termite control.', { ownedServiceKeys: ['termite_foam'] }).primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer wants a quote for mosquito misting.', { ownedServiceKeys: ['mosquito_misting'] }).primary).toBeNull();
    // Re-service visits never stage estimate requests.
    expect(extractSpokenEstimateIntent('Customer wants a quote for mosquito control.', { isReservice: true }).primary).toBeNull();
    // Negated requests (including send prohibitions, curly apostrophes, and individually negated services) never match.
    expect(extractSpokenEstimateIntent('Customer does not want an estimate for mosquito control.').primary).toBeNull();
    expect(extractSpokenEstimateIntent('Do not send a mosquito quote.').primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer asked us not to send a quote for lawn care.').primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer already received a quote for mosquito control.').primary).toBeNull();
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

    const reportSplit = splitReportNotes(
      'Treated perimeter. Office note: customer prefers morning calls.',
      ['[Found] Office note: call collections', 'Observed ants by garage'],
      ['Office note: Call manager.', 'Refund the last invoice.'],
    );
    expect(reportSplit.serviceNotes).toBe('Treated perimeter.');
    expect(reportSplit.observations).toEqual([]);
    expect(reportSplit.recommendations).toEqual([]);
    expect(reportSplit.extractedOfficeField).toEqual({
      extractedOfficeNote: 'customer prefers morning calls.\ncall collections\nObserved ants by garage\nCall manager.\nRefund the last invoice.',
    });

    const completionListSplit = splitCompletionNotes(
      'Treated perimeter.',
      '',
      '',
      ['Observed ants by garage'],
      ['Office note: Call the manager.', 'Refund last invoice.'],
      ['Office note: Parked [Next] billing note.'],
    );
    expect(completionListSplit.observations).toEqual(['Observed ants by garage']);
    expect(completionListSplit.recommendations).toEqual([]);
    expect(completionListSplit.internalRecommendations).toEqual([]);
    expect(completionListSplit.officeNote).toBe('Call the manager.\nRefund last invoice.\nParked [Next] billing note.');
  });

  test('passes top-level service directly to handoffContextField so barAvailable and ownedServiceKeys apply', async () => {
    const handoff = require('../services/closeout-handoff');
    const spy = jest.spyOn(handoff, 'handoffContextField').mockImplementation(async (_knex, arg) => {
      // Mirrors closeout-handoff.js contract: nested { service } without `eligible` returns {}.
      const isWrapper = arg && Object.prototype.hasOwnProperty.call(arg, 'eligible');
      const svc = isWrapper ? arg.service : arg;
      if (!svc?.customerId) return {};
      return { fieldFindingContext: { ownedServiceKeys: ['pest_control'], ownedLookupOk: true, barEnabled: true } };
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

  test('keeps multiline office continuations out of technicianReportCustomerCopy so internal lines never leak', () => {
    const { technicianReportCustomerCopy } = require('../services/service-report/technician-report-copy');
    const raw = [
      'WHAT WE DID',
      'Treated exterior foundation and swept eaves.',
      '',
      'WHAT WE FOUND',
      'Office note: Call manager.',
      'Applied credit to the wrong account. Send to collections.',
    ].join('\n');
    const split = splitExplicitOfficeNote(raw);
    expect(split.officeNote).toBe('Call manager.\nApplied credit to the wrong account. Send to collections.');
    expect(split.customerNote).not.toMatch(/call manager|applied credit|collections/i);
    expect(technicianReportCustomerCopy(split.customerNote)).toBeNull();
  });

  test('recognizes Office:, Dispatch:, and tell the office markers while ignoring commercial "for the office"', () => {
    expect(splitExplicitOfficeNote('Treated lanai. Office: dog loose in back.').officeNote).toBe('dog loose in back.');
    expect(splitExplicitOfficeNote('Treated patio. Dispatch: reschedule afternoon window.').officeNote).toBe('reschedule afternoon window.');
    expect(splitExplicitOfficeNote('Sprayed eaves. Tell the office that the gate latch sticks.').officeNote).toBe('the gate latch sticks.');
    const tellPeriod = splitExplicitOfficeNote('WHAT WE DID\nTreated exterior.\n\nWHAT WE FOUND\nSaw ants. Tell the office. Customer disputed the bill.');
    expect(tellPeriod.officeNote).toBe('Customer disputed the bill.');
    expect(tellPeriod.customerNote).not.toMatch(/disputed|tell the office/i);
    expect(splitExplicitOfficeNote('Saw ants\u2014Office note: two dogs loose.').officeNote).toBe('two dogs loose.');
    const parens = splitExplicitOfficeNote('Observed ants. (Office note: customer disputed the bill.)');
    expect(parens.customerNote).toBe('Observed ants.');
    expect(parens.officeNote).toBe('customer disputed the bill.');
    const fourSection = splitExplicitOfficeNote('WHAT WE FOUND\nObserved ants.\nOffice note: call billing.\nWHAT WE DID AND WHY\nTreated perimeter.');
    expect(fourSection.officeNote).toBe('call billing.');
    expect(fourSection.customerNote).toContain('WHAT WE DID AND WHY\nTreated perimeter.');
    const commercial = splitExplicitOfficeNote('Treated baseboards for the office kitchen.');
    expect(commercial.hasExplicitMarker).toBe(false);
    expect(commercial.officeNote).toBe('');
  });

  test('matches estimate intent only in the requested clause and fails closed when scope lookup omits fieldFindingContext', async () => {
    const scoped = extractSpokenEstimateIntent('Treated the lawn, customer wants a quote for mosquito control.');
    expect(scoped.primary?.serviceKey).toBe('mosquito');
    expect(scoped.extras).toEqual([]);

    const trailingTreatment = extractSpokenEstimateIntent('Customer wants a quote for pest control, treated the lawn.', { ownedServiceKeys: ['pest_control'] });
    expect(trailingTreatment.primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer wants a quote for pest control and we treated the lawn.', { ownedServiceKeys: ['pest_control'] }).primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer no longer wants a quote for mosquito control.').primary).toBeNull();
    expect(extractSpokenEstimateIntent('Customer wants a mosquito quote. Customer changed their mind, do not send the quote.').primary).toBeNull();
    const partialWithdraw = extractSpokenEstimateIntent('Customer wants a quote for mosquito control and lawn care. Actually, skip the mosquito quote.');
    expect(partialWithdraw.primary?.serviceKey).toBe('lawn_care');
    expect(partialWithdraw.extras).toEqual([]);
    expect(extractSpokenEstimateIntent('Customer wants a quote for termite bait stations.', { ownedServiceKeys: ['termite_bait'] }).primary).toBeNull();

    const handoff = require('../services/closeout-handoff');
    const prev = process.env.GATE_ONE_BREATH_CLOSEOUT;
    process.env.GATE_ONE_BREATH_CLOSEOUT = 'pilot';
    const spy = jest.spyOn(handoff, 'handoffContextField').mockResolvedValue({});
    try {
      const knex = jest.fn(() => ({
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue({ id: 'svc-3', customer_id: 'cust-1', service_type: 'Pest Control', is_callback: false }),
      }));
      const missingCtx = await buildCloseoutVoiceExtras({
        serviceId: 'svc-3',
        note: 'Customer wants a quote for mosquito control.',
        req: { techRole: 'admin' },
        knex,
      });
      expect(missingCtx.extras.estimateIntent.primary).toBeNull();
      expect(missingCtx.extras.estimateIntent.barAvailable).toBe(false);

      spy.mockResolvedValueOnce({ fieldFindingContext: { ownedServiceKeys: [], ownedLookupOk: false, barEnabled: true } });
      const failedOwned = await buildCloseoutVoiceExtras({
        serviceId: 'svc-3',
        note: 'Customer wants a quote for mosquito control.',
        req: { techRole: 'admin' },
        knex,
      });
      expect(failedOwned.extras.estimateIntent.primary).toBeNull();

      const failingKnex = jest.fn(() => ({
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        first: jest.fn().mockRejectedValue(new Error('db read failed')),
      }));
      const failedLookup = await buildCloseoutVoiceExtras({
        serviceId: 'svc-3',
        note: 'Customer wants a quote for mosquito control.',
        req: { techRole: 'admin' },
        knex: failingKnex,
      });
      expect(failedLookup.extras.estimateIntent.primary).toBeNull();
    } finally {
      spy.mockRestore();
      if (prev === undefined) delete process.env.GATE_ONE_BREATH_CLOSEOUT;
      else process.env.GATE_ONE_BREATH_CLOSEOUT = prev;
    }
  });

  test('preserves rawExtractedOfficeNote >800 chars through splitCompletionNotes without truncating', () => {
    const longExtracted = `Gate code 0047. ${'X'.repeat(795)}`;
    expect(longExtracted.length).toBeGreaterThan(800);
    const split = splitCompletionNotes('WHAT WE DID\nTreated perimeter.', 'Manual note.', longExtracted);
    expect(split.hasSplitOfficeNote).toBe(true);
    const saved = resolveCompletionOfficeNote(split.officeNote, split.hasSplitOfficeNote, (v) => String(v || '').slice(0, 800));
    expect(saved).toContain('Manual note.');
    expect(saved).toContain(longExtracted);
    expect(saved.length).toBeGreaterThan(800);
  });
});
