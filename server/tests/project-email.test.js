jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(async () => ({
    sent: true,
    message: { provider_message_id: 'sg-123', status: 'sent', sent_at: '2026-05-20T12:00:00.000Z' },
  })),
}));
// sendPrepGuide mints a public /prep/:token via ensurePrepToken (projects
// select + prep_template_key update) — stub the db so the token resolves
// without a live connection.
jest.mock('../models/db', () => jest.fn());
// The slot-1 contact's own email master switch (contact login): declined =
// the mail goes to the account holder instead.
// …and the address-wide re-read at the dispatch boundary (codex r22).
jest.mock('../services/contact-notification-prefs', () => ({
  contactDeclinesChannel: jest.fn(async () => false),
  contactEmailDeclines: jest.fn(async () => false),
}));

const db = require('../models/db');
const { contactDeclinesChannel, contactEmailDeclines } = require('../services/contact-notification-prefs');
const EmailTemplates = require('../services/email-template-library');
const ProjectEmail = require('../services/project-email');

function dbChain(firstResult) {
  const q = {};
  ['select', 'where', 'whereNull', 'update', 'insert'].forEach((method) => {
    q[method] = jest.fn(() => q);
  });
  q.first = jest.fn(async () => firstResult);
  q.returning = jest.fn(async () => []);
  q.then = (resolve, reject) => Promise.resolve(undefined).then(resolve, reject);
  return q;
}

function customer(overrides = {}) {
  return {
    id: 'cust-1',
    first_name: 'Taylor',
    last_name: 'Morgan',
    email: 'primary@example.com',
    phone: '+19415550101',
    address_line1: '123 Palm Ave',
    city: 'Bradenton',
    state: 'FL',
    zip: '34211',
    ...overrides,
  };
}

function project(overrides = {}) {
  return {
    id: 'project-1',
    customer_id: 'cust-1',
    project_type: 'rodent_exclusion',
    title: 'Rodent exclusion report',
    project_date: '2026-05-20',
    report_token: 'abcdef123456abcdef123456abcdef12',
    findings: { entry_points_found: 'Garage door seal' },
    ...overrides,
  };
}

describe('project email service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    contactDeclinesChannel.mockResolvedValue(false);
    contactEmailDeclines.mockResolvedValue(false);
    // Project already carries a prep_token, so ensurePrepToken's select
    // returns it and no mint/update path runs.
    db.mockImplementation(() => dbChain({ prep_token: 'preptok123' }));
  });

  test('the dispatch boundary re-reads the contact\'s email switch: a decline that lands during the library\'s awaits aborts before the provider (codex #6363 r22)', async () => {
    const withContact = customer({ service_contact_email: 'tenant@example.com', service_contact_name: 'Terry Tenant', service_contact_phone: '+19415550202' });
    // The library resolves template / idempotency / suppression, then asks
    // onQueued; false aborts before the provider.
    EmailTemplates.sendTemplate.mockImplementationOnce(async (opts) => {
      if (opts.onQueued && (await opts.onQueued()) === false) return { sent: false, aborted: true, reason: 'aborted_by_caller_before_dispatch' };
      return { sent: true, message: { provider_message_id: 'sg-1' } };
    });
    contactEmailDeclines.mockResolvedValueOnce(true);
    const res = await ProjectEmail.sendProjectReportReady({ project: project(), customer: withContact, reportUrl: 'https://portal.wavespestcontrol.com/report/project/x' });
    expect(res).toEqual({ ok: false, blocked: true, deduped: false, reason: 'contact_declined', messageId: null });
    // A recipient resolved as a service contact must still occupy a slot at the handoff (codex r26 security P2).
    expect(contactEmailDeclines).toHaveBeenCalledWith('cust-1', 'tenant@example.com', { requireSlot: true });
    // Allowed at the handoff: the send goes through as before.
    EmailTemplates.sendTemplate.mockImplementationOnce(async (opts) => {
      expect(await opts.onQueued()).toBe(true);
      return { sent: true, message: { provider_message_id: 'sg-2' } };
    });
    expect(await ProjectEmail.sendProjectReportReady({ project: project(), customer: withContact, reportUrl: 'https://x' })).toMatchObject({ ok: true, messageId: 'sg-2' });
  });

  test('the handoff asks only for a recipient resolved AS a service contact: the payer\'s invoice email goes out even when a contact sharing the payer\'s address turned email off (codex r32 security P2)', async () => {
    const withContact = customer({ service_contact_email: 'ap@payer.example', service_contact_name: 'Terry Tenant', service_contact_phone: '+19415550202' });
    contactEmailDeclines.mockResolvedValue(true);
    EmailTemplates.sendTemplate.mockImplementationOnce(async (opts) => {
      expect(await opts.onQueued()).toBe(true);
      return { sent: true, message: { provider_message_id: 'sg-payer' } };
    });
    const res = await ProjectEmail.sendProjectReportReady({
      project: project(), customer: withContact, reportUrl: 'https://x', recipient: { email: 'ap@payer.example', name: 'AP', role: 'payer' },
    });
    expect(res).toMatchObject({ ok: true, messageId: 'sg-payer' });
    expect(contactEmailDeclines).not.toHaveBeenCalled();
  });

  describe('invoice-before-report: the handoff gate and the failure outcome', () => {
    const send = (extra = {}) => ProjectEmail.sendProjectInvoiceBeforeReport({
      project: project(), customer: customer(), payUrl: 'https://x/pay', invoice: { id: 'inv-1', invoice_number: 'WPC-1', total: 175 }, ...extra,
    });
    // The library runs the caller's withProviderHandoff around the provider request; a verdict that is not ok aborts it.
    const libraryRunsHandoff = () => EmailTemplates.sendTemplate.mockImplementationOnce(async (opts) => {
      if (opts.withProviderHandoff) {
        let dispatched = false;
        const verdict = await opts.withProviderHandoff(async () => { dispatched = true; });
        if (verdict?.ok !== true || !dispatched) return { sent: false, aborted: true, reason: 'aborted_by_caller_before_dispatch' };
      }
      return { sent: true, message: { provider_message_id: 'sg-ok' } };
    });

    test('a handoff that refuses stops the email before the provider (blocked, never handed over)', async () => {
      libraryRunsHandoff();
      const handoffState = { boundaryBlock: null };
      const withProviderHandoff = async () => { handoffState.boundaryBlock = { code: 'HELD_INVOICE_CHANGED' }; return { ok: false }; };
      expect(await send({ withProviderHandoff, handoffState })).toEqual({ ok: false, blocked: true, deduped: false, reason: 'handoff_refused', messageId: null });
    });

    test('a handoff that dispatches sends as before, and the handoff reaches the library', async () => {
      libraryRunsHandoff();
      const withProviderHandoff = jest.fn(async (dispatch) => { await dispatch(); return { ok: true }; });
      expect(await send({ withProviderHandoff, handoffState: { boundaryBlock: null } })).toMatchObject({ ok: true, messageId: 'sg-ok' });
      expect(withProviderHandoff).toHaveBeenCalledTimes(1);
    });

    test('a failure the library marks as after the provider handoff is uncertain; an earlier failure is not', async () => {
      EmailTemplates.thrownSendDeliveryOutcome = jest.fn((err) => (err.providerHandoffStarted === true ? 'uncertain' : 'not_sent'));
      EmailTemplates.sendTemplate.mockRejectedValueOnce(Object.assign(new Error('render failed'), { providerHandoffStarted: false }));
      expect(await send()).toMatchObject({ ok: false, deliveryOutcome: 'not_sent' });
      EmailTemplates.sendTemplate.mockRejectedValueOnce(Object.assign(new Error('timeout'), { providerHandoffStarted: true }));
      expect(await send()).toMatchObject({ ok: false, deliveryOutcome: 'uncertain' });
      delete EmailTemplates.thrownSendDeliveryOutcome;
    });
  });

  test('sends project report ready through the template library', async () => {
    const result = await ProjectEmail.sendProjectReportReady({
      project: project(),
      customer: customer({ service_contact_email: 'service@example.com', service_contact_name: 'Sam Service' }),
      reportUrl: 'https://portal.wavespestcontrol.com/report/project/taylor-morgan-abcdef123456',
    });

    expect(result).toMatchObject({ ok: true, messageId: 'sg-123' });
    expect(EmailTemplates.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({
      templateKey: 'project.report_ready',
      to: 'service@example.com',
      suppressionGroupKey: 'service_operational',
      idempotencyKey: 'project.report_ready:project-1:initial:abcdef123456abcdef123456abcdef12',
      payload: expect.objectContaining({
        first_name: 'Sam',
        report_url: 'https://portal.wavespestcontrol.com/report/project/taylor-morgan-abcdef123456',
        report_type: 'Rodent Exclusion',
        project_type: 'Rodent Exclusion',
        project_title: 'Rodent exclusion report',
        property_address: '123 Palm Ave Bradenton, FL 34211',
      }),
    }));
  });

  test('a slot-1 contact whose email switch is off is skipped for the holder: reports, the invoice-bearing variant and prep guides alike (codex #6363 r6 P1)', async () => {
    contactDeclinesChannel.mockResolvedValue(true);
    const withContact = customer({ service_contact_email: 'service@example.com', service_contact_name: 'Sam Service', service_contact_phone: '+19415550202' });
    await ProjectEmail.sendProjectReportReady({ project: project(), customer: withContact, reportUrl: 'https://portal.wavespestcontrol.com/report/project/x' });
    await ProjectEmail.sendProjectReportWithInvoice({ project: project(), customer: withContact, reportUrl: 'https://x', payUrl: 'https://pay', invoice: { id: 'inv-1', invoice_number: 'INV-1', total: 100 } });
    await ProjectEmail.sendPrepGuide({ project: project(), customer: withContact });
    expect(EmailTemplates.sendTemplate).toHaveBeenCalledTimes(3);
    for (const [args] of EmailTemplates.sendTemplate.mock.calls) {
      expect(args.to).toBe('primary@example.com');
      expect(args.payload.first_name).toBe('Taylor');
    }
    expect(contactDeclinesChannel).toHaveBeenCalledWith('cust-1', { phone: '+19415550202', role: 'service_contact' }, 'email');
    // An explicit recipient (a report copy, the payer) is never re-routed.
    EmailTemplates.sendTemplate.mockClear();
    await ProjectEmail.sendProjectReportReady({ project: project(), customer: withContact, reportUrl: 'https://x', recipient: { email: 'ap@payer.example', name: 'AP', role: 'payer' } });
    expect(EmailTemplates.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ to: 'ap@payer.example' }));
    // Switch on (the default): the contact gets it, and the holder is never asked.
    contactDeclinesChannel.mockResolvedValue(false);
    EmailTemplates.sendTemplate.mockClear();
    await ProjectEmail.sendProjectReportReady({ project: project(), customer: withContact, reportUrl: 'https://x' });
    expect(EmailTemplates.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ to: 'service@example.com', payload: expect.objectContaining({ first_name: 'Sam' }) }));
  });

  test('sends mapped prep guide with supplied idempotency key', async () => {
    await ProjectEmail.sendPrepGuide({
      project: project(),
      customer: customer(),
      idempotencyKey: 'project.prep:test',
    });

    expect(EmailTemplates.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({
      templateKey: 'prep.rodent',
      to: 'primary@example.com',
      suppressionGroupKey: 'service_operational',
      idempotencyKey: 'project.prep:test',
      payload: expect.objectContaining({
        service_date: 'May 20, 2026',
        // Public prep-guide page link (#1199) — tokenized, not the portal tab.
        prep_url: 'https://portal.wavespestcontrol.com/prep/preptok123',
      }),
    }));
  });

  test('uses a fresh default idempotency key for manual prep guide resends', async () => {
    await ProjectEmail.sendPrepGuide({ project: project(), customer: customer() });
    await ProjectEmail.sendPrepGuide({ project: project(), customer: customer() });

    const keys = EmailTemplates.sendTemplate.mock.calls.map(([args]) => args.idempotencyKey);
    expect(keys[0]).toMatch(/^project\.prep:project-1:prep\.rodent:/);
    expect(keys[1]).toMatch(/^project\.prep:project-1:prep\.rodent:/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  test('skips prep guide when no template is mapped for the project type', async () => {
    // bed_bug gained a prep template (prep.bed_bug); WDO inspections have no
    // prep guide, so they exercise the unsupported path now.
    const result = await ProjectEmail.sendPrepGuide({
      project: project({ project_type: 'wdo_inspection' }),
      customer: customer(),
    });

    expect(result).toMatchObject({ ok: false, skipped: true, reason: 'unsupported_prep_template' });
    expect(EmailTemplates.sendTemplate).not.toHaveBeenCalled();
  });

  test('sends portal invite as a required account notice', async () => {
    await ProjectEmail.sendPortalInvite({
      project: project(),
      customer: customer({ service_contact_email: 'service@example.com', service_contact_name: 'Sam Service' }),
      idempotencyKey: 'portal.invite:test',
    });

    expect(EmailTemplates.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({
      templateKey: 'portal.invite',
      to: 'primary@example.com',
      suppressionGroupKey: 'transactional_required',
      idempotencyKey: 'portal.invite:test',
      payload: expect.objectContaining({
        first_name: 'Taylor',
        customer_email: 'primary@example.com',
        portal_invite_url: 'https://portal.wavespestcontrol.com/login?next=%2F%3Ftab%3Ddashboard',
        customer_portal_url: 'https://portal.wavespestcontrol.com/?tab=dashboard',
      }),
    }));
  });

  test('does not send when the customer has no valid email', async () => {
    const result = await ProjectEmail.sendPortalInvite({
      project: project(),
      customer: customer({ email: '', service_contact_email: 'not-an-email' }),
    });

    expect(result).toMatchObject({ ok: false, skipped: true, reason: 'missing_email' });
    expect(EmailTemplates.sendTemplate).not.toHaveBeenCalled();
  });

  test('returns a failed result when template delivery throws', async () => {
    EmailTemplates.sendTemplate.mockRejectedValueOnce(new Error('template missing'));

    const result = await ProjectEmail.sendProjectReportReady({
      project: project(),
      customer: customer(),
      reportUrl: 'https://portal.wavespestcontrol.com/report/project/taylor',
    });

    expect(result).toMatchObject({ ok: false, error: 'template missing' });
  });
});

describe('resolveProjectEmailRecipient: the tenant report rule', () => {
  const base = {
    first_name: 'Dana', email: 'dana@example.com', phone: '+19415550100',
    service_contact_name: 'Riley Occupant', service_contact_email: 'riley@example.com',
  };

  test('the slot-1 contact gets the project email, as before, on an owner account', () => {
    expect(ProjectEmail.resolveProjectEmailRecipient(base, { applyReportRule: true }).email).toBe('riley@example.com');
  });

  test('a tenant, real estate agent, home seller, or an occupant on a manager account, never gets it: the account holder does', () => {
    const rule = { applyReportRule: true };
    expect(ProjectEmail.resolveProjectEmailRecipient({ ...base, service_contact_role: 'tenant' }, rule))
      .toMatchObject({ email: 'dana@example.com', role: 'primary' });
    for (const role of ['real_estate_agent', 'realtor', 'listing_agent', 'home_seller']) {
      expect(ProjectEmail.resolveProjectEmailRecipient({ ...base, service_contact_role: role }, rule))
        .toMatchObject({ email: 'dana@example.com', role: 'primary' });
    }
    expect(ProjectEmail.resolveProjectEmailRecipient({ ...base, contact_role: 'property_manager' }, rule).email).toBe('dana@example.com');
    // A manager listed as the slot-1 contact still gets it.
    expect(ProjectEmail.resolveProjectEmailRecipient({ ...base, contact_role: 'property_manager', service_contact_role: 'property_manager' }, rule).email)
      .toBe('riley@example.com');
  });

  test('deny wins: slot 1\'s address is withheld when a tenant slot repeats it', () => {
    expect(ProjectEmail.resolveProjectEmailRecipient({
      ...base, service_contact2_name: 'Riley', service_contact2_email: 'Riley@example.com', service_contact2_role: 'tenant',
    }, { applyReportRule: true }).email).toBe('dana@example.com');
  });

  test('prep mail with no findings (the default) still reaches the on-site tenant', () => {
    expect(ProjectEmail.resolveProjectEmailRecipient({ ...base, service_contact_role: 'tenant' }).email).toBe('riley@example.com');
  });

  test('the report senders apply the rule; an explicit copy recipient is kept', async () => {
    EmailTemplates.sendTemplate.mockResolvedValue({ sent: true, message: { id: 'm1' } });
    const project = { id: 'p1', project_type: 'termite_inspection', title: 'Inspection' };
    await ProjectEmail.sendProjectReportReady({ project, customer: { ...base, service_contact_role: 'tenant' }, reportUrl: 'https://portal.example/r' });
    expect(EmailTemplates.sendTemplate.mock.calls.at(-1)[0].to).toBe('dana@example.com');
    await ProjectEmail.sendProjectReportReady({ project, customer: { ...base, service_contact_role: 'tenant' }, reportUrl: 'https://portal.example/r',
      recipient: { email: 'copy@example.com', name: 'there', role: 'report_copy' } });
    expect(EmailTemplates.sendTemplate.mock.calls.at(-1)[0].to).toBe('copy@example.com');
  });
});
