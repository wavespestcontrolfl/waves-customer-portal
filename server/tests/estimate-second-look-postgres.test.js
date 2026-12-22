'use strict';

// PostgreSQL integration proof for Estimate Follow-Up 2.0 Decision 4
// (20261129030000_estimate_second_look): migration up/down/re-up, BOTH partial
// unique active-claim indexes (`estimate_second_look_active_claim_uidx` AND
// `estimate_second_look_active_email_uidx`), `extended_at`, `'failed_retryable'`
// + CHECK constraint, CASCADE delete, and `estimate.second_look` marketing_nurture
// template + version + fixture rendering with unsubscribe footer.
// All records are synthetic and live inside an isolated temporary schema.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const knex = require('knex');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261129030000_estimate_second_look');

const CLONED_TABLES = [
  'estimates',
  'customers',
  'messaging_suppression',
  'notification_prefs',
  'email_suppressions',
  'email_messages',
  'estimate_checkout_events',
  'estimate_followup_sends',
  'invoices',
  'scheduled_services',
  'leads',
  'email_preference_groups',
  'email_templates',
  'email_template_versions',
  'email_template_fixtures',
];

postgres('estimate second-look migration, partial unique indexes, and marketing_nurture template seed (PostgreSQL)', () => {
  jest.setTimeout(120000);

  const schema = `est_second_look_${randomUUID().replace(/-/g, '')}`;
  let admin;
  let scoped;
  let EmailTemplateLibrary;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true'
      && ['localhost', '127.0.0.1'].includes(target.hostname)
      && target.pathname === '/waves_test';
    if (!privateQa && !ci) {
      throw new Error('Use a private QA or isolated CI database');
    }

    EmailTemplateLibrary = require('../services/email-template-library');
    admin = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    await admin.schema.createSchema(schema);
    for (const table of CLONED_TABLES) {
      await admin.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    }
    scoped = knex({
      client: 'pg',
      connection: process.env.DATABASE_URL,
      searchPath: [schema],
      pool: { min: 0, max: 3 },
    });
  });

  afterAll(async () => {
    if (scoped) await scoped.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
    const appDb = require('../models/db');
    if (appDb && typeof appDb.destroy === 'function') await appDb.destroy();
  });

  test('migration up creates table, both partial unique active-claim indexes, extended_at, failed_retryable, and marketing_nurture template; down reverses cleanly', async () => {
    await migration.up(scoped);
    expect(await scoped.schema.hasTable('estimate_second_look_sends')).toBe(true);
    expect(await scoped.schema.hasColumn('estimate_second_look_sends', 'extended_at')).toBe(true);

    // Verify all 4 indexes including BOTH partial unique active-claim guards
    const indexes = await scoped('pg_indexes')
      .where({ schemaname: schema, tablename: 'estimate_second_look_sends' })
      .select('indexname', 'indexdef');
    const byName = Object.fromEntries(indexes.map((row) => [row.indexname, row.indexdef]));
    expect(byName.estimate_second_look_sends_est_created_idx).toBeDefined();
    expect(byName.estimate_second_look_sends_email_created_idx).toMatch(/lower\(customer_email\)/i);
    expect(byName.estimate_second_look_active_claim_uidx).toMatch(/UNIQUE INDEX/i);
    expect(byName.estimate_second_look_active_claim_uidx).toMatch(/status = 'claimed'::text/i);
    expect(byName.estimate_second_look_active_email_uidx).toMatch(/UNIQUE INDEX/i);
    expect(byName.estimate_second_look_active_email_uidx).toMatch(/lower\(customer_email\)/i);
    expect(byName.estimate_second_look_active_email_uidx).toMatch(/status = 'claimed'::text/i);

    const est1 = randomUUID();
    const est2 = randomUUID();
    await scoped('estimates').insert([
      {
        id: est1,
        status: 'expired',
        customer_name: 'Synthetic Homeowner',
        customer_email: 'synthetic-home@example.invalid',
        token: `tok-${est1.slice(0, 12)}`,
      },
      {
        id: est2,
        status: 'expired',
        customer_name: 'Synthetic Homeowner',
        customer_email: 'SYNTHETIC-HOME@example.invalid',
        token: `tok-${est2.slice(0, 12)}`,
      },
    ]);

    const [firstClaim] = await scoped('estimate_second_look_sends')
      .insert({
        estimate_id: est1,
        customer_email: 'synthetic-home@example.invalid',
        batch_key: 'batch-pg-1',
        status: 'claimed',
        approved_by: 'admin@wavespestcontrol.com',
      })
      .returning('*');
    expect(firstClaim.price_action).toBe('honor_original');

    // Concurrent claim on SAME estimate fails with 23505
    await expect(
      scoped('estimate_second_look_sends').insert({
        estimate_id: est1,
        customer_email: 'other@example.invalid',
        batch_key: 'batch-pg-2',
        status: 'claimed',
      }),
    ).rejects.toMatchObject({ code: '23505' });

    // Concurrent claim on DIFFERENT estimate with SAME lowercase email fails with 23505
    await expect(
      scoped('estimate_second_look_sends').insert({
        estimate_id: est2,
        customer_email: 'SYNTHETIC-HOME@example.invalid',
        batch_key: 'batch-pg-3',
        status: 'claimed',
      }),
    ).rejects.toMatchObject({ code: '23505' });

    // Invalid status violates CHECK constraint (23514)
    await expect(
      scoped('estimate_second_look_sends').insert({
        estimate_id: est2,
        customer_email: 'another@example.invalid',
        batch_key: 'batch-pg-bad',
        status: 'bogus_status',
      }),
    ).rejects.toMatchObject({ code: '23514' });

    // Moving first claim to 'failed_retryable' with extended_at frees active claim locks
    const extendedAt = new Date();
    await scoped('estimate_second_look_sends')
      .where({ id: firstClaim.id })
      .update({ status: 'failed_retryable', extended_at: extendedAt, error_message: 'definite provider error' });

    const [retryClaim] = await scoped('estimate_second_look_sends')
      .insert({
        estimate_id: est1,
        customer_email: 'synthetic-home@example.invalid',
        batch_key: 'batch-pg-4',
        status: 'claimed',
        extended_at: extendedAt,
      })
      .returning('*');
    expect(retryClaim.id).not.toBe(firstClaim.id);
    expect(retryClaim.extended_at).toBeTruthy();

    // Deleting parent estimate cascades to estimate_second_look_sends
    await scoped('estimates').where({ id: est1 }).del();
    const remaining = await scoped('estimate_second_look_sends').where({ estimate_id: est1 });
    expect(remaining).toHaveLength(0);

    // Verify estimate.second_look template is configured under marketing_nurture / commercial_marketing
    const template = await scoped('email_templates')
      .where({ template_key: 'estimate.second_look' })
      .first();
    expect(template).toBeTruthy();
    expect(template.status).toBe('active');
    expect(template.legal_classification).toBe('commercial_marketing');
    expect(template.send_stream).toBe('marketing_nurture');
    expect(template.suppression_group_key).toBe('marketing_nurture');
    expect(template.layout_wrapper_id).toBe('service_pinned_v1');
    expect(template.active_version_id).toBeTruthy();

    const version = await scoped('email_template_versions')
      .where({ id: template.active_version_id })
      .first();
    expect(version.subject).toBe('Still thinking about {{service_label}} for your home, {{first_name}}?');
    expect(version.preview_text).toBe('Your estimate is open again for 14 days — no pressure either way.');

    const fixture = await scoped('email_template_fixtures')
      .where({ template_id: template.id, is_default: true })
      .first();
    const payload = typeof fixture.payload === 'string' ? JSON.parse(fixture.payload) : fixture.payload;
    expect(EmailTemplateLibrary.validationFor(template, version).ok).toBe(true);

    const rendered = EmailTemplateLibrary.renderTemplate({
      template,
      version,
      payload,
      unsubscribeUrl: 'https://portal.wavespestcontrol.com/unsubscribe/example',
      modeOverride: 'service',
    });
    expect(rendered.subject).toBe('Still thinking about pest control for your home, Taylor?');
    expect(rendered.text).not.toMatch(/working routes/i);
    expect(rendered.text).toContain('reopened your quote for 14 days');
    expect(rendered.text).toContain('— The Waves Team');
    expect(rendered.text).toContain('Unsubscribe:');
    expect(rendered.html).toContain('View my estimate');

    // Reversible down() and clean re-up()
    await migration.down(scoped);
    expect(await scoped.schema.hasTable('estimate_second_look_sends')).toBe(false);
    const archivedTemplate = await scoped('email_templates')
      .where({ template_key: 'estimate.second_look' })
      .first();
    expect(archivedTemplate.status).toBe('archived');

    await migration.up(scoped);
    expect(await scoped.schema.hasTable('estimate_second_look_sends')).toBe(true);
    const restoredTemplate = await scoped('email_templates')
      .where({ template_key: 'estimate.second_look' })
      .first();
    expect(restoredTemplate.status).toBe('active');
  });

  test('enforces staff DNC (messaging_suppression manual_dnc), refuseStaffLoss under FOR UPDATE, and 14-day retry refresh against PostgreSQL', async () => {
    const savedGate = process.env.GATE_ESTIMATE_SECOND_LOOK;
    process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';

    const now = new Date('2026-11-29T12:00:00Z');
    const sentAt = new Date('2026-10-25T12:00:00Z');
    const pastExpiry = new Date('2026-11-05T12:00:00Z');
    const eightDaysOut = new Date(now.getTime() + 8 * 86400000);
    const pestData = JSON.stringify({
      result: {
        recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 },
        oneTime: { membershipFee: 0, total: 0 },
        totals: { year1: 660 },
      },
    });

    const dncCustId = randomUUID();
    const okCustId = randomUUID();
    const dncEstId = randomUUID();
    const lossEstId = randomUUID();
    const retryEstId = randomUUID();

    await scoped('customers').insert([
      {
        id: dncCustId,
        first_name: 'Synthetic',
        last_name: 'Dnc',
        email: 'dnc-pg@example.invalid',
        phone: '(941) 555-0188',
        pipeline_stage: 'estimate_sent',
      },
      {
        id: okCustId,
        first_name: 'Synthetic',
        last_name: 'Eligible',
        email: 'eligible-pg@example.invalid',
        phone: '(941) 555-0189',
        pipeline_stage: 'estimate_sent',
      },
    ]);

    await scoped('messaging_suppression').insert({
      phone: '+19415550188',
      reason: 'manual_dnc',
      active: true,
      source: 'admin_manual',
    });

    await scoped('estimates').insert([
      {
        id: dncEstId,
        customer_id: dncCustId,
        status: 'expired',
        category: 'RESIDENTIAL',
        customer_name: 'Synthetic Dnc',
        customer_email: 'dnc-pg@example.invalid',
        customer_phone: null,
        address: '100 Palm Ave, Sarasota, FL 34236',
        service_interest: 'Pest Control',
        monthly_total: 55,
        annual_total: 660,
        onetime_total: 0,
        token: `tok-dnc-${dncEstId.slice(0, 10)}`,
        sent_at: sentAt,
        viewed_at: sentAt,
        view_count: 1,
        expires_at: pastExpiry,
        disposition: 'expired_viewed',
        disposition_source: 'system',
        estimate_data: pestData,
        pricing_authority: 'SERVER',
        pricing_version: 'v4.2',
      },
      {
        id: lossEstId,
        customer_id: okCustId,
        status: 'expired',
        category: 'RESIDENTIAL',
        customer_name: 'Synthetic Eligible',
        customer_email: 'eligible-pg@example.invalid',
        customer_phone: '(941) 555-0189',
        address: '101 Palm Ave, Sarasota, FL 34236',
        service_interest: 'Pest Control',
        monthly_total: 55,
        annual_total: 660,
        onetime_total: 0,
        token: `tok-loss-${lossEstId.slice(0, 10)}`,
        sent_at: sentAt,
        viewed_at: sentAt,
        view_count: 2,
        expires_at: pastExpiry,
        disposition: 'declined_competitor',
        disposition_source: 'staff',
        decline_reason: 'Went with competitor',
        estimate_data: pestData,
        pricing_authority: 'SERVER',
        pricing_version: 'v4.2',
      },
      {
        id: retryEstId,
        customer_id: okCustId,
        status: 'viewed',
        category: 'RESIDENTIAL',
        customer_name: 'Synthetic Eligible',
        customer_email: 'eligible-pg@example.invalid',
        customer_phone: '(941) 555-0189',
        address: '102 Palm Ave, Sarasota, FL 34236',
        service_interest: 'Pest Control',
        monthly_total: 55,
        annual_total: 660,
        onetime_total: 0,
        token: `tok-retry-${retryEstId.slice(0, 10)}`,
        sent_at: sentAt,
        viewed_at: sentAt,
        view_count: 3,
        expires_at: eightDaysOut,
        disposition: null,
        disposition_source: null,
        estimate_data: pestData,
        pricing_authority: 'SERVER',
        pricing_version: 'v4.2',
      },
    ]);

    await scoped('estimate_second_look_sends').insert({
      estimate_id: retryEstId,
      customer_email: 'eligible-pg@example.invalid',
      batch_key: 'batch-pg-prior-fail',
      status: 'failed_retryable',
      extended_at: new Date(now.getTime() - 6 * 86400000),
      created_at: new Date(now.getTime() - 6 * 86400000),
      error_message: 'synthetic provider error',
    });

    const mockSendTemplate = jest.fn(async () => ({
      sent: true,
      providerAttempted: true,
      providerAccepted: true,
      message: { id: 'pg-synthetic-msg-1' },
    }));

    let secondLookService;
    let estimateExtension;
    jest.isolateModules(() => {
      jest.doMock('../models/db', () => scoped);
      jest.doMock('../services/short-url', () => ({ shortenOrPassthrough: async (url) => url }));
      jest.doMock('../services/email-template-library', () => {
        const actual = jest.requireActual('../services/email-template-library');
        return { ...actual, sendTemplate: mockSendTemplate };
      });
      secondLookService = require('../services/estimate-second-look');
      estimateExtension = require('../services/estimate-extension');
    });

    try {
      // 1. Preview excludes DNC customer and staff-loss row, admits eligible failed_retryable row
      const preview = await secondLookService.listSecondLookCandidates({ now });
      expect(preview.candidates.map((c) => c.estimateId)).toEqual([retryEstId]);

      // 2. Approve refuses DNC customer under lock without extending or sending
      const dncRes = await secondLookService.approveAndSendSecondLook({
        estimateIds: [dncEstId],
        performedBy: 'admin@wavespestcontrol.com',
        now,
      });
      expect(dncRes.sent).toBe(0);
      expect(dncRes.skipped).toBe(1);
      expect(dncRes.results[0]).toEqual({ estimateId: dncEstId, status: 'skipped', reason: 'staff_dnc' });
      const dncAfter = await scoped('estimates').where({ id: dncEstId }).first('status', 'expires_at');
      expect(dncAfter.status).toBe('expired');
      expect(mockSendTemplate).not.toHaveBeenCalled();

      // 3. Real PG extendEstimate({ refuseStaffLoss: true }) aborts 409 without clearing staff loss
      await expect(estimateExtension.extendEstimate({
        estimate: {
          id: lossEstId,
          status: 'expired',
          sent_at: sentAt,
          viewed_at: sentAt,
          expires_at: pastExpiry,
          disposition: 'expired_viewed',
          disposition_source: 'system',
          estimate_data: JSON.parse(pestData),
        },
        days: 14,
        silent: true,
        preserveExpiringSent: true,
        refusePriceIncrease: true,
        refuseStaffLoss: true,
        now,
      })).rejects.toMatchObject({ statusCode: 409, code: 'ESTIMATE_STAFF_LOSS' });
      const lossAfter = await scoped('estimates').where({ id: lossEstId }).first('status', 'disposition', 'decline_reason');
      expect(lossAfter).toMatchObject({
        status: 'expired',
        disposition: 'declined_competitor',
        decline_reason: 'Went with competitor',
      });

      // 4. Retry of failed_retryable live quote with 8 days left refreshes expires_at to now + 14d in PG
      const retryRes = await secondLookService.approveAndSendSecondLook({
        estimateIds: [retryEstId],
        performedBy: 'admin@wavespestcontrol.com',
        now,
      });
      expect(retryRes.sent).toBe(1);
      expect(retryRes.results[0].reusedExtension).toBeUndefined();
      const { endOfETDayAfterDays } = require('../utils/datetime-et');
      const refreshed = await scoped('estimates').where({ id: retryEstId }).first('status', 'expires_at');
      expect(refreshed.status).toBe('viewed');
      expect(new Date(refreshed.expires_at).getTime()).toBe(endOfETDayAfterDays(now, 14).getTime());
      expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    } finally {
      if (savedGate === undefined) delete process.env.GATE_ESTIMATE_SECOND_LOOK;
      else process.env.GATE_ESTIMATE_SECOND_LOOK = savedGate;
    }
  });

  test('provider-boundary handoff vetoes SendGrid dispatch and settles skipped (released) when estimate is accepted or declined right after extend (PostgreSQL)', async () => {
    const savedGate = process.env.GATE_ESTIMATE_SECOND_LOOK;
    process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';

    const now = new Date('2026-11-29T12:00:00Z');
    const sentAt = new Date('2026-10-25T12:00:00Z');
    const pastExpiry = new Date('2026-11-05T12:00:00Z');
    const pestData = JSON.stringify({
      result: {
        recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 },
        oneTime: { membershipFee: 0, total: 0 },
        totals: { year1: 660 },
      },
    });

    const acceptedCustId = randomUUID();
    const declinedCustId = randomUUID();
    const openCustId = randomUUID();
    const acceptedEstId = randomUUID();
    const declinedEstId = randomUUID();
    const openEstId = randomUUID();

    await scoped('customers').insert([
      {
        id: acceptedCustId,
        first_name: 'Synthetic',
        last_name: 'AcceptRace',
        email: 'accept-race-pg@example.invalid',
        phone: '(941) 555-0171',
        pipeline_stage: 'estimate_sent',
      },
      {
        id: declinedCustId,
        first_name: 'Synthetic',
        last_name: 'DeclineRace',
        email: 'decline-race-pg@example.invalid',
        phone: '(941) 555-0172',
        pipeline_stage: 'estimate_sent',
      },
      {
        id: openCustId,
        first_name: 'Synthetic',
        last_name: 'OpenControl',
        email: 'open-control-pg@example.invalid',
        phone: '(941) 555-0173',
        pipeline_stage: 'estimate_sent',
      },
    ]);

    await scoped('estimates').insert([
      {
        id: acceptedEstId,
        customer_id: acceptedCustId,
        status: 'expired',
        category: 'RESIDENTIAL',
        customer_name: 'Synthetic AcceptRace',
        customer_email: 'accept-race-pg@example.invalid',
        customer_phone: '(941) 555-0171',
        address: '201 Palm Ave, Sarasota, FL 34236',
        service_interest: 'Pest Control',
        monthly_total: 55,
        annual_total: 660,
        onetime_total: 0,
        token: `tok-acc-${acceptedEstId.slice(0, 10)}`,
        sent_at: sentAt,
        viewed_at: sentAt,
        view_count: 2,
        expires_at: pastExpiry,
        disposition: 'expired_viewed',
        disposition_source: 'system',
        estimate_data: pestData,
        pricing_authority: 'SERVER',
        pricing_version: 'v4.2',
      },
      {
        id: declinedEstId,
        customer_id: declinedCustId,
        status: 'expired',
        category: 'RESIDENTIAL',
        customer_name: 'Synthetic DeclineRace',
        customer_email: 'decline-race-pg@example.invalid',
        customer_phone: '(941) 555-0172',
        address: '202 Palm Ave, Sarasota, FL 34236',
        service_interest: 'Pest Control',
        monthly_total: 55,
        annual_total: 660,
        onetime_total: 0,
        token: `tok-dec-${declinedEstId.slice(0, 10)}`,
        sent_at: sentAt,
        viewed_at: sentAt,
        view_count: 1,
        expires_at: pastExpiry,
        disposition: 'expired_viewed',
        disposition_source: 'system',
        estimate_data: pestData,
        pricing_authority: 'SERVER',
        pricing_version: 'v4.2',
      },
      {
        id: openEstId,
        customer_id: openCustId,
        status: 'expired',
        category: 'RESIDENTIAL',
        customer_name: 'Synthetic OpenControl',
        customer_email: 'open-control-pg@example.invalid',
        customer_phone: '(941) 555-0173',
        address: '203 Palm Ave, Sarasota, FL 34236',
        service_interest: 'Pest Control',
        monthly_total: 55,
        annual_total: 660,
        onetime_total: 0,
        token: `tok-open-${openEstId.slice(0, 10)}`,
        sent_at: sentAt,
        viewed_at: sentAt,
        view_count: 1,
        expires_at: pastExpiry,
        disposition: 'expired_viewed',
        disposition_source: 'system',
        estimate_data: pestData,
        pricing_authority: 'SERVER',
        pricing_version: 'v4.2',
      },
    ]);

    const providerSends = [];
    let beforeBoundaryHook = null;
    const mockSendOne = jest.fn(async ({ to, estimateIds, database, providerBoundaryCheck }) => {
      if (typeof beforeBoundaryHook === 'function') {
        await beforeBoundaryHook({ to, estimateIds });
      }
      if (typeof providerBoundaryCheck === 'function') {
        await providerBoundaryCheck({ database });
      }
      providerSends.push(to);
      return { messageId: `sg-mock-${providerSends.length}` };
    });

    let secondLookService;
    jest.dontMock('../services/email-template-library');
    jest.isolateModules(() => {
      jest.doMock('../models/db', () => scoped);
      jest.doMock('../models/marker-db', () => () => scoped);
      jest.doMock('../services/sendgrid-mail', () => {
        const actual = jest.requireActual('../services/sendgrid-mail');
        return { ...actual, sendOne: mockSendOne, newsletterGroupId: () => 424242 };
      });
      secondLookService = require('../services/estimate-second-look');
    });

    try {
      // A: Customer accepts after extendForSecondLook commits, right before SendGrid dispatch
      let acceptHookRan = false;
      beforeBoundaryHook = async () => {
        acceptHookRan = true;
        await scoped('estimates')
          .where({ id: acceptedEstId })
          .update({ status: 'accepted', accepted_at: now });
      };
      const acceptRes = await secondLookService.approveAndSendSecondLook({
        estimateIds: [acceptedEstId],
        performedBy: 'admin@wavespestcontrol.com',
        batchKey: 'pg-boundary-accept',
        now,
      });
      expect({ acceptHookRan, providerSends, acceptRes }).toMatchObject({
        acceptHookRan: true,
        providerSends: [],
        acceptRes: {
          sent: 0,
          skipped: 1,
          failed: 0,
          results: [{
            estimateId: acceptedEstId,
            status: 'skipped',
            reason: 'terminal_status:accepted',
            statusCode: 409,
          }],
        },
      });
      const acceptClaim = await scoped('estimate_second_look_sends')
        .where({ estimate_id: acceptedEstId })
        .first('status', 'error_message', 'sent_at');
      expect(acceptClaim).toMatchObject({
        status: 'released',
        error_message: 'terminal_status:accepted',
        sent_at: null,
      });
      const acceptEmailMsg = await scoped('email_messages')
        .where({ estimate_id: acceptedEstId })
        .first('status', 'error_message', 'provider_handoff_phase');
      expect(acceptEmailMsg).toMatchObject({
        status: 'failed',
        error_message: 'provider_boundary_blocked',
        provider_handoff_phase: 'rejected',
      });

      // B: Customer declines after extendForSecondLook commits, right before SendGrid dispatch
      let declineHookRan = false;
      beforeBoundaryHook = async () => {
        declineHookRan = true;
        await scoped('estimates')
          .where({ id: declinedEstId })
          .update({ status: 'declined', declined_at: now, disposition: 'declined_by_customer' });
      };
      const declineRes = await secondLookService.approveAndSendSecondLook({
        estimateIds: [declinedEstId],
        performedBy: 'admin@wavespestcontrol.com',
        batchKey: 'pg-boundary-decline',
        now,
      });
      expect(declineHookRan).toBe(true);
      expect(declineRes.sent).toBe(0);
      expect(declineRes.skipped).toBe(1);
      expect(declineRes.failed).toBe(0);
      expect(declineRes.results[0]).toEqual({
        estimateId: declinedEstId,
        status: 'skipped',
        reason: 'terminal_status:declined',
        statusCode: 409,
      });
      expect(providerSends).toEqual([]);
      const declineClaim = await scoped('estimate_second_look_sends')
        .where({ estimate_id: declinedEstId })
        .first('status', 'error_message', 'sent_at');
      expect(declineClaim).toMatchObject({
        status: 'released',
        error_message: 'terminal_status:declined',
        sent_at: null,
      });

      // C: Control — estimate remains open -> passes real provider boundary check and dispatches once
      beforeBoundaryHook = null;
      const openRes = await secondLookService.approveAndSendSecondLook({
        estimateIds: [openEstId],
        performedBy: 'admin@wavespestcontrol.com',
        batchKey: 'pg-boundary-open',
        now,
      });
      expect(openRes.sent).toBe(1);
      expect(openRes.skipped).toBe(0);
      expect(providerSends).toEqual(['open-control-pg@example.invalid']);
      const openClaim = await scoped('estimate_second_look_sends')
        .where({ estimate_id: openEstId })
        .first('id', 'status', 'sent_at');
      expect(openClaim.status).toBe('sent');
      expect(openClaim.sent_at).toBeTruthy();

      // D (#8895 r3): the delivered send lands in the SHARED follow-up counters
      // so the engagement engine's 12h spacing guard sees it.
      const ledgerKey = `second_look:${openClaim.id}`;
      const countedEst = await scoped('estimates').where({ id: openEstId }).first('follow_up_count', 'last_follow_up_at');
      expect(Number(countedEst.follow_up_count)).toBe(1);
      expect(countedEst.last_follow_up_at).toBeTruthy();
      const ledgerRow = await scoped('estimate_followup_sends')
        .where({ estimate_id: openEstId, rule_key: ledgerKey })
        .first('template_key', 'counted_at');
      expect(ledgerRow).toMatchObject({ template_key: 'estimate.second_look' });
      expect(ledgerRow.counted_at).toBeTruthy();

      // Idempotent: re-recording the same claim changes nothing.
      await secondLookService._private.recordSecondLookInSharedCounters(openEstId, openClaim.id, new Date());
      expect(Number((await scoped('estimates').where({ id: openEstId }).first('follow_up_count')).follow_up_count)).toBe(1);

      // Repair: a lost record (no ledger row, counters never bumped) is healed once, never twice.
      await scoped('estimate_followup_sends').where({ estimate_id: openEstId, rule_key: ledgerKey }).del();
      await scoped('estimates').where({ id: openEstId }).update({ follow_up_count: 0, last_follow_up_at: null });
      await secondLookService.repairSecondLookSharedCounters();
      await secondLookService.repairSecondLookSharedCounters();
      const healedEst = await scoped('estimates').where({ id: openEstId }).first('follow_up_count', 'last_follow_up_at');
      expect(Number(healedEst.follow_up_count)).toBe(1);
      expect(healedEst.last_follow_up_at).toBeTruthy();
      const ledgerCount = await scoped('estimate_followup_sends')
        .where({ estimate_id: openEstId, rule_key: ledgerKey })
        .count({ c: '*' });
      expect(Number(ledgerCount[0].c)).toBe(1);
    } finally {
      if (savedGate === undefined) delete process.env.GATE_ESTIMATE_SECOND_LOOK;
      else process.env.GATE_ESTIMATE_SECOND_LOOK = savedGate;
    }
  });

  test('vetoes unlinked won-lead quotes and preserves retry eligibility for customer_mid_checkout vetoes (PostgreSQL)', async () => {
    const savedGate = process.env.GATE_ESTIMATE_SECOND_LOOK;
    process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';

    const now = new Date('2026-11-29T12:00:00Z');
    const sentAt = new Date('2026-10-25T12:00:00Z');
    const pastExpiry = new Date('2026-11-05T12:00:00Z');
    const pestData = JSON.stringify({
      result: {
        recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 },
        oneTime: { membershipFee: 0, total: 0 },
        totals: { year1: 660 },
      },
    });

    const leadEstId = randomUUID();
    const leadId = randomUUID();
    const checkoutEstId = randomUUID();

    await scoped('estimates').insert([
      {
        id: leadEstId,
        customer_id: null,
        customer_name: 'Unlinked Lead Won PG',
        customer_email: 'unlinked-won-pg@example.invalid',
        customer_phone: '(941) 555-7701',
        address: '101 Palm St, Bradenton, FL 34205',
        category: 'RESIDENTIAL',
        service_interest: 'Pest Control',
        monthly_total: 55,
        annual_total: 660,
        onetime_total: 0,
        token: `tok-lead-${leadEstId.slice(0, 10)}`,
        status: 'expired',
        sent_at: sentAt,
        viewed_at: sentAt,
        view_count: 1,
        expires_at: pastExpiry,
        disposition: 'expired_viewed',
        disposition_source: 'system',
        estimate_data: pestData,
        pricing_authority: 'SERVER',
        pricing_version: 'v4.2',
      },
      {
        id: checkoutEstId,
        customer_id: null,
        customer_name: 'Checkout Hold Retry PG',
        customer_email: 'checkout-retry-pg@example.invalid',
        customer_phone: '(941) 555-7702',
        address: '102 Palm St, Bradenton, FL 34205',
        category: 'RESIDENTIAL',
        service_interest: 'Pest Control',
        monthly_total: 55,
        annual_total: 660,
        onetime_total: 0,
        token: `tok-chk-${checkoutEstId.slice(0, 10)}`,
        status: 'expired',
        sent_at: sentAt,
        viewed_at: sentAt,
        view_count: 1,
        expires_at: pastExpiry,
        disposition: 'expired_viewed',
        disposition_source: 'system',
        estimate_data: pestData,
        pricing_authority: 'SERVER',
        pricing_version: 'v4.2',
      },
    ]);
    await scoped('leads').insert({
      id: leadId,
      estimate_id: leadEstId,
      first_name: 'Unlinked',
      last_name: 'Lead',
      email: 'unlinked-won-pg@example.invalid',
      phone: '9415557701',
      status: 'quoted',
    });

    const providerSends = [];
    let beforeBoundaryHook = null;
    const mockSendOne = jest.fn(async ({ to, estimateIds, database, providerBoundaryCheck }) => {
      if (typeof beforeBoundaryHook === 'function') {
        await beforeBoundaryHook({ to, estimateIds });
      }
      if (typeof providerBoundaryCheck === 'function') {
        await providerBoundaryCheck({ database });
      }
      providerSends.push(to);
      return { messageId: `sg-mock-extra-${providerSends.length}` };
    });

    let secondLookService;
    jest.dontMock('../services/email-template-library');
    jest.isolateModules(() => {
      jest.doMock('../models/db', () => scoped);
      jest.doMock('../models/marker-db', () => () => scoped);
      jest.doMock('../services/sendgrid-mail', () => {
        const actual = jest.requireActual('../services/sendgrid-mail');
        return { ...actual, sendOne: mockSendOne, newsletterGroupId: () => 424242 };
      });
      secondLookService = require('../services/estimate-second-look');
    });

    try {
      beforeBoundaryHook = async () => {
        await scoped('leads').where({ id: leadId }).update({ status: 'won', converted_at: now });
      };
      const wonLeadRes = await secondLookService.approveAndSendSecondLook({
        estimateIds: [leadEstId],
        performedBy: 'admin@wavespestcontrol.com',
        batchKey: 'pg-lead-won',
        now,
      });
      expect(wonLeadRes).toMatchObject({
        sent: 0,
        skipped: 1,
        failed: 0,
        results: [{ estimateId: leadEstId, status: 'skipped', reason: 'customer_converted:lead-converted', statusCode: 409 }],
      });

      beforeBoundaryHook = async () => {
        await scoped('estimate_checkout_events').insert({
          estimate_id: checkoutEstId,
          kind: 'checkout_started',
          updated_at: new Date(),
        });
      };
      const midCheckoutRes = await secondLookService.approveAndSendSecondLook({
        estimateIds: [checkoutEstId],
        performedBy: 'admin@wavespestcontrol.com',
        batchKey: 'pg-mid-checkout-1',
        now,
      });
      expect(midCheckoutRes).toMatchObject({
        sent: 0,
        skipped: 0,
        failed: 1,
        results: [{ estimateId: checkoutEstId, status: 'failed', reason: 'customer_mid_checkout', retryable: true, statusCode: 409 }],
      });
      const holdClaim = await scoped('estimate_second_look_sends')
        .where({ estimate_id: checkoutEstId })
        .first('status', 'error_message');
      expect(holdClaim).toMatchObject({ status: 'failed_retryable', error_message: 'customer_mid_checkout' });

      // Expire the checkout event > 35m ago -> still appears in candidate pool and succeeds on retry
      await scoped('estimate_checkout_events')
        .where({ estimate_id: checkoutEstId })
        .update({ updated_at: new Date(Date.now() - 45 * 60000) });
      const poolAfterHold = await secondLookService.listSecondLookCandidates({ now });
      expect(poolAfterHold.candidates.some((c) => c.estimateId === checkoutEstId && c.retryDelivery === true)).toBe(true);

      beforeBoundaryHook = null;
      const retryAfterHoldRes = await secondLookService.approveAndSendSecondLook({
        estimateIds: [checkoutEstId],
        performedBy: 'admin@wavespestcontrol.com',
        batchKey: 'pg-mid-checkout-2',
        now,
      });
      expect(retryAfterHoldRes).toMatchObject({
        sent: 1,
        skipped: 0,
        failed: 0,
        results: [{ estimateId: checkoutEstId, status: 'sent', reusedExtension: true }],
      });
      expect(providerSends).toEqual(['checkout-retry-pg@example.invalid']);
    } finally {
      if (savedGate === undefined) delete process.env.GATE_ESTIMATE_SECOND_LOOK;
      else process.env.GATE_ESTIMATE_SECOND_LOOK = savedGate;
    }
  });
});
