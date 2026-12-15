const mockSend = jest.fn();
const mockRaise = jest.fn();
const mockContext = jest.fn(async customer => ({ customerId: customer.id }));
const mockPipeline = jest.fn();
const mockMessage = jest.fn();
const mockBridge = jest.fn();
jest.mock('../services/twilio', () => ({ sendSMS: mockSend }));
jest.mock('../services/admin-alert-compose', () => ({
  ...jest.requireActual('../services/admin-alert-compose'),
  raiseAdminAlert: (...args) => mockRaise(...args),
}));
jest.mock('../services/context-aggregator', () => ({ getContextForCustomer: mockContext }));
jest.mock('../services/pipeline-manager', () => ({ onEvent: mockPipeline }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: mockMessage }));
jest.mock('../services/lead-funnel-bridge', () => ({ bridgeLeadFunnelStage: mockBridge }));
jest.mock('../services/short-url', () => ({}));
jest.mock('../services/pricing-authority-gate', () => ({}));
jest.mock('../services/estimate-automation-duplicates', () => ({
  blockIfAutomatedEstimateDuplicate: async () => null,
  withAutomatedEstimatePhoneLock: async (_phone, callback, { database }) => callback(database),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn() }));
// The first-touch claim (lead-auto-reply) has its own suite
// (lead-response-tools-first-touch.test.js); here every send is a won first
// touch so these cases keep exercising the send path itself.
jest.mock('../services/lead-auto-reply', () => ({
  claimLeadFirstTouch: async (phone) => ({ claimed: true, phoneDigits: String(phone).slice(-10) }),
  resolveLeadAutoReplyClaim: async () => {},
  clearServiceMenuIntakeState: async () => {},
  hasRecentVoicemailText: async () => false,
  isDeliveredSms: (result) => result?.sent === true && /^(SM|MM)/.test(String(result.providerMessageId || '')),
}));
const mockState = {};
const mockDb = jest.fn(table => {
  const filters = {};
  const clauses = [];
  let invocation;
  const builder = {
    where: jest.fn((key, value) => {
      if (typeof key === 'function') key(builder);
      else Object.assign(filters, typeof key === 'object' ? key : { [key]: value });
      return builder;
    }),
    whereIn: jest.fn((key, values) => { clauses.push(['whereIn', key, values]); return builder; }),
    whereNull: jest.fn(key => { filters[key] = null; clauses.push(['whereNull', key]); return builder; }),
    whereNotNull: jest.fn(key => { clauses.push(['whereNotNull', key]); return builder; }),
    orWhereNull: jest.fn(key => { clauses.push(['orWhereNull', key]); return builder; }),
    whereRaw: jest.fn((_sql, bindings) => { invocation = bindings; return builder; }),
    orderBy: jest.fn(() => builder),
    offset: jest.fn(() => builder),
    limit: jest.fn(async () => (table === 'estimates' ? (mockState.estimates || []) : [])),
    select: jest.fn(async () => (table === 'leads' && mockState.lead?.estimate_id ? [{ id: mockState.lead.id, estimate_id: mockState.lead.estimate_id }] : [])),
    forUpdate: jest.fn(() => builder),
    forNoKeyUpdate: jest.fn(() => builder),
    first: jest.fn(async () => {
      const row = table === 'leads' ? mockState.lead : table === 'customers' ? mockState.customer : mockState.activity;
      if (row && invocation) {
        const metadata = JSON.parse(row.metadata);
        if (metadata.sessionId !== invocation[0] || metadata.toolUseId !== invocation[1]) return undefined;
      }
      return row && Object.entries(filters).every(([key, value]) => (row[key] ?? null) === value) ? row : undefined;
    }),
    insert: jest.fn(value => {
      if (mockState.insertFails) throw new Error('storage unavailable');
      mockState.activity = { id: `activity-${++mockState.inserts}`, ...value };
      const promise = Promise.resolve([mockState.activity]);
      return { returning: async () => [mockState.activity], then: promise.then.bind(promise), catch: promise.catch.bind(promise) };
    }),
    update: jest.fn(async value => {
      mockState.updates.push({ table, value, clauses: [...clauses] });
      if (table === 'leads') {
        const guardedStatus = clauses.find(([method, key]) => method === 'whereIn' && key === 'status')?.[2];
        if (!guardedStatus || guardedStatus.includes(mockState.lead.status) || mockState.lead.status == null) {
          const patch = { ...value };
          if (patch.response_time_minutes?.sql === 'COALESCE(response_time_minutes, ?)') {
            patch.response_time_minutes = mockState.lead.response_time_minutes ?? patch.response_time_minutes.bindings[0];
          }
          Object.assign(mockState.lead, patch);
        }
      }
      if (table === 'lead_activities' && mockState.activity) {
        const metadata = JSON.parse(mockState.activity.metadata);
        if (typeof value.metadata === 'string') mockState.activity.metadata = value.metadata;
        else {
          delete metadata.alertClaimToken; delete metadata.alertLeaseUntil;
          mockState.activity.metadata = JSON.stringify({ ...metadata, alertStatus: value.metadata.bindings[0] });
        }
      }
      return 1;
    }),
  };
  return builder;
});
mockDb.transaction = jest.fn(async callback => callback(mockDb));
mockDb.raw = (sql, bindings) => ({ sql, bindings });
jest.mock('../models/db', () => mockDb);
const { executeLeadTool } = require('../services/lead-response-tools');
const { LEAD_RESPONSE_AGENT_CONFIG } = require('../services/lead-response-agent-config');
const context = { leadId: '00000000-0000-4000-8000-000000000001', customerId: '00000000-0000-4000-8000-000000000002', sessionId: 'session-1', toolUseId: 'tool-1' };
beforeEach(() => {
  jest.clearAllMocks();
  mockState.lead = { id: context.leadId, customer_id: context.customerId, phone: '+19415550100' };
  mockState.customer = { id: context.customerId, phone: '+19415550100' };
  mockState.activity = null;
  mockState.inserts = 0;
  mockState.updates = [];
  mockState.insertFails = false;
  mockRaise.mockReset().mockResolvedValue({ id: 'notification-1', deduped: false });
  mockMessage.mockReset().mockResolvedValue({ sent: false, blocked: true, code: 'QA_BLOCKED' });
});
test('requires server context before database lookup', async () => {
  expect(await executeLeadTool('get_customer_context', {})).toHaveProperty('error');
  expect(mockDb).not.toHaveBeenCalled();
});
test.each([
  { customer_id: '00000000-0000-4000-8000-000000000099' },
  { lead_id: '00000000-0000-4000-8000-000000000099' },
  { phone: '+19415550199' }, { phone: 'anonymous' }, { phone: '+4419415550100' },
])('rejects foreign or malformed target %j', async input => {
  expect(await executeLeadTool('get_customer_context', input, context)).toMatchObject({ error: expect.any(String), validationError: true });
  expect(mockContext).not.toHaveBeenCalled();
});
test.each(['deleted', 'repointed', 'customer_deleted'])('refuses %s subject', async mode => {
  if (mode === 'deleted') mockState.lead.deleted_at = new Date();
  if (mode === 'repointed') mockState.lead.customer_id = 'other';
  if (mode === 'customer_deleted') mockState.customer.deleted_at = new Date();
  expect(await executeLeadTool('get_customer_context', {}, context)).toHaveProperty('error');
  expect(mockContext).not.toHaveBeenCalled();
});
test('uses resolved customer without shared-phone lookup', async () => {
  expect(await executeLeadTool('get_customer_context', { phone: '(941) 555-0100' }, context)).toEqual({ customerId: context.customerId });
  expect(mockContext).toHaveBeenCalledWith(mockState.customer);
});
test.each([
  ['advanced status', { status: 'estimated', response_time_minutes: null }],
])('a sent auto-response preserves %s while recording delivery', async (_label, leadState) => {
  Object.assign(mockState.lead, { first_contact_at: new Date(Date.now() - 60000), ...leadState });
  mockMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM_fixture', auditLogId: 'audit-1' });

  expect(await executeLeadTool('send_lead_response', { message: 'Synthetic reply' }, context))
    .toMatchObject({ sent: true });

  expect(mockState.lead.status).toBe(leadState.status);
  expect(mockState.lead.response_time_minutes).toBe(leadState.response_time_minutes);
  const guardedUpdate = mockState.updates.find(({ table, clauses }) => table === 'leads'
    && clauses.some(([method, key]) => method === 'whereIn' && key === 'status'));
  expect(guardedUpdate.clauses).toEqual(expect.arrayContaining([
    ['whereIn', 'status', ['new', 'pending', 'started']],
    ['orWhereNull', 'status'],
  ]));
  expect(guardedUpdate.clauses).not.toContainEqual(['whereNull', 'response_time_minutes']);
  expect(guardedUpdate.value.response_time_minutes).toEqual({
    sql: 'COALESCE(response_time_minutes, ?)', bindings: [1],
  });
  expect(mockBridge).toHaveBeenCalledWith(context.leadId, 'contacted', mockDb);
});
test('a sent auto-response advances a pre-contact lead without replacing its existing SLA', async () => {
  Object.assign(mockState.lead, { status: 'new', response_time_minutes: 7, first_contact_at: new Date(Date.now() - 60000) });
  mockMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM_fixture', auditLogId: 'audit-1' });

  expect(await executeLeadTool('send_lead_response', { message: 'Synthetic reply' }, context))
    .toMatchObject({ sent: true });

  expect(mockState.lead.status).toBe('contacted');
  expect(mockState.lead.response_time_minutes).toBe(7);
});
test('a sent auto-response still stamps the first SLA on a pre-contact lead', async () => {
  Object.assign(mockState.lead, { status: 'new', response_time_minutes: null, first_contact_at: new Date(Date.now() - 60000) });
  mockMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM_fixture', auditLogId: 'audit-1' });

  expect(await executeLeadTool('send_lead_response', { message: 'Synthetic reply' }, context))
    .toMatchObject({ sent: true });

  expect(mockState.lead.status).toBe('contacted');
  expect(mockState.lead.response_time_minutes).toBe(1);
});
test('deferred settlement advances a pre-contact lead without replacing its existing SLA', async () => {
  Object.assign(mockState.lead, { status: 'pending', response_time_minutes: 7, first_contact_at: new Date(Date.now() - 60000) });

  await require('../services/lead-response-tools').recordLeadAutoReplyDelivered({ leadId: context.leadId });

  expect(mockState.lead.status).toBe('contacted');
  expect(mockState.lead.response_time_minutes).toBe(7);
});
test.each(['new_lead', 'service_completed', 'subscription_cancelled', '__proto__'])('rejects unsupported lead stage %s', async stage => {
  expect(await executeLeadTool('update_lead_pipeline', { stage }, context)).toHaveProperty('error');
  expect(mockPipeline).not.toHaveBeenCalled();
});
test('maps supported stage to assigned customer', async () => {
  expect(await executeLeadTool('update_lead_pipeline', { stage: 'contacted' }, context)).toEqual({ updated: true, stage: 'contacted' });
  expect(mockPipeline).toHaveBeenCalledWith(context.customerId, 'first_contact', {}, { database: mockDb });
});
test('failed insert cannot report queued or alert', async () => {
  mockState.insertFails = true;
  await expect(executeLeadTool('queue_for_adam', { reason: 'Review', draft_response: 'Draft' }, context)).rejects.toThrow('storage unavailable');
  expect(mockRaise).not.toHaveBeenCalled();
});
test('saved draft survives alert failure; retry delivers once and closes the receipt', async () => {
  mockRaise.mockRejectedValueOnce(new Error('bell unavailable'));
  const first = await executeLeadTool('queue_for_adam', { reason: 'Review', draft_response: 'Draft' }, context);
  expect(first).toMatchObject({ queued: true, activityId: 'activity-1', alertStatus: 'failed', failed: true, retryable: true });
  expect(await executeLeadTool('queue_for_adam', { reason: 'Changed retry' }, context)).toMatchObject({ queued: true, activityId: 'activity-1', replayed: true, alertStatus: 'notified' });
  expect(mockRaise.mock.calls[1][2].detail).toContain('Its draft reply: "Draft"');
  expect(await executeLeadTool('queue_for_adam', {}, context)).toMatchObject({ queued: true, replayed: true, alertStatus: 'notified' });
  expect(mockRaise).toHaveBeenCalledTimes(2);
  expect(mockState.inserts).toBe(1);
});

// The owner never saw a held draft from Sep to Oct 2026: the old alert texted the owner's
// phone, and the bell policy drops those texts. The draft now rings the Leads bell instead.
test('a held draft rings one Leads bell that passes the alert rule, with the agent notes redacted', async () => {
  Object.assign(mockState.customer, { first_name: 'Pat', last_name: 'Sample' });
  const result = await executeLeadTool('queue_for_adam', {
    reason: 'Commercial: owner@example.com, (941) 555-0123, 4521 Sample Ridge Rd office.',
    draft_response: 'Hello Pat! We can walk the office at 4521 Sample Ridge Rd on Friday.',
    urgency: 'urgent',
  }, context);
  expect(result).toMatchObject({ queued: true, alertStatus: 'notified' });
  expect(mockRaise).toHaveBeenCalledTimes(1);
  expect(mockSend).not.toHaveBeenCalled();
  const [category, spec, opts] = mockRaise.mock.calls[0];
  expect(category).toBe('lead');
  const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');
  expect(composeAdminAlert(spec)).toMatchObject({
    headline: 'Leads — reply to Pat Sample',
    link: `/admin/leads?lead=${context.leadId}`,
    metadata: { area: 'Leads', severity: 'needs-you', subject: { type: 'lead', id: context.leadId }, doneWhen: 'lead_contacted', who: 'person' },
  });
  expect(opts).toMatchObject({
    bell: true, dedupeKey: `lead-agent-hold:${context.leadId}`, dedupeOpenOnly: true, refreshOnDedupe: true, bumpOnRefresh: true,
    metadata: { leadId: context.leadId, hold: 'lead_agent' },
  });
  expect(opts.detail).toContain('Why the AI held it: Commercial');
  expect(opts.detail).toContain('Its draft reply: "Hello Pat! We can walk the office');
  expect(opts.detail).toContain('reply within 15 minutes');
  for (const raw of ['owner@example.com', '555-0123', '4521 Sample Ridge Rd']) expect(opts.detail).not.toContain(raw);
});

test('a second hold for the same lead raises the same bell again with its new draft', async () => {
  await executeLeadTool('queue_for_adam', { reason: 'Bundle', draft_response: 'First draft' }, context);
  await executeLeadTool('queue_for_adam', { reason: 'Bundle', draft_response: 'Second draft', urgency: 'urgent' }, { ...context, toolUseId: 'tool-2' });
  expect(mockRaise).toHaveBeenCalledTimes(2);
  const [first, second] = mockRaise.mock.calls.map(([, , opts]) => opts);
  expect(second.dedupeKey).toBe(first.dedupeKey);
  expect(second).toMatchObject({ refreshOnDedupe: true, bumpOnRefresh: true });
  expect(second.detail).toContain('Its draft reply: "Second draft"');
  expect(second.detail).toContain('reply within 15 minutes');
});

test('a lead with no name still gets a bell that passes the alert rule', async () => {
  await executeLeadTool('queue_for_adam', { reason: 'Review' }, context);
  const { composeAdminAlert } = jest.requireActual('../services/admin-alert-compose');
  expect(composeAdminAlert(mockRaise.mock.calls[0][1]).headline).toBe('Leads — reply to a new web lead');
  expect(mockRaise.mock.calls[0][2].detail).toContain('The AI saved no draft.');
});

test('intentional alert suppression does not report a tool failure or retry delivery', async () => {
  mockRaise.mockResolvedValue({ id: null, suppressed: true, reason: 'bell_policy' });
  for (let replay = 0; replay < 2; replay++) {
    const result = await executeLeadTool('queue_for_adam', { reason: 'Review' }, context);
    expect(result).toMatchObject({ queued: true, alertStatus: 'suppressed' });
    expect(result.failed).toBeUndefined();
    expect(result.error).toBeUndefined();
  }
  expect(mockRaise).toHaveBeenCalledTimes(1);
});

test('a bell that was not written keeps the draft retryable until it lands', async () => {
  mockRaise.mockResolvedValueOnce(null);
  const first = await executeLeadTool('queue_for_adam', { reason: 'Review', draft_response: 'Saved draft' }, context);
  expect(first).toMatchObject({ queued: true, failed: true, retryable: true, alertStatus: 'failed' });
  expect(await executeLeadTool('queue_for_adam', {}, context)).toMatchObject({
    queued: true, replayed: true, activityId: first.activityId, alertStatus: 'notified',
  });
  expect(mockState.inserts).toBe(1);
  expect(mockRaise).toHaveBeenCalledTimes(2);
});

test('a concurrent replay reports pending delivery without treating the active claim as an outage', async () => {
  let started; let release;
  const delivering = new Promise(resolve => { started = resolve; });
  mockRaise.mockImplementationOnce(() => { started(); return new Promise(resolve => { release = resolve; }); });
  const first = executeLeadTool('queue_for_adam', { reason: 'Review' }, context);
  await delivering;
  try {
    const replay = await executeLeadTool('queue_for_adam', {}, context);
    expect(replay).toMatchObject({ queued: true, replayed: true, alertStatus: 'pending', retryable: true });
    expect(replay.failed).toBeUndefined();
    expect(replay.error).toBeUndefined();
    expect(mockRaise).toHaveBeenCalledTimes(1);
  } finally { release({ id: 'notification-1', deduped: false }); await first; }
});
test('rechecks relationship inside draft transaction', async () => {
  mockDb.transaction.mockImplementationOnce(async callback => {
    mockState.lead.customer_id = 'other';
    return callback(mockDb);
  });
  expect(await executeLeadTool('queue_for_adam', {}, context)).toHaveProperty('error');
  expect(mockState.activity).toBeNull();
  expect(mockRaise).not.toHaveBeenCalled();
});
test('report persistence failure reports unsaved', async () => {
  mockState.insertFails = true;
  expect(await executeLeadTool('save_lead_response_report', {}, context)).toEqual({ saved: false, error: 'Lead response report could not be saved' });
});


test.each([
  [undefined, 'failed'],
  [null, 'failed'],
  [{ id: null }, 'failed'],
  [{ id: 'notification-1', deduped: false }, 'notified'],
  [{ id: 'notification-1', deduped: true }, 'notified'],
  [{ id: null, suppressed: true, reason: 'bell_policy' }, 'suppressed'],
])('records what the bell write answered for %j', async (result, alertStatus) => {
  mockRaise.mockResolvedValue(result);
  expect(await executeLeadTool('queue_for_adam', { reason: 'Review' }, context)).toMatchObject({ queued: true, alertStatus });
});
test.each([{ sessionId: 'session-2' }, { toolUseId: 'tool-2' }])('keeps independent queue invocations separate: %j', async different => {
  const first = await executeLeadTool('queue_for_adam', { reason: 'Review' }, context);
  const second = await executeLeadTool('queue_for_adam', { reason: 'Review' }, { ...context, ...different });
  expect(first.activityId).not.toBe(second.activityId);
  expect(mockState.inserts).toBe(2);
  expect(mockRaise).toHaveBeenCalledTimes(2);
});


test.each(['update_lead_pipeline', 'flag_for_estimate', 'save_lead_response_report'])('revalidates the lead under the write lock for %s', async tool => {
  mockDb.transaction.mockImplementationOnce(async callback => {
    mockState.lead.customer_id = 'other';
    return callback(mockDb);
  });
  expect(await executeLeadTool(tool, { stage: 'won' }, context)).toMatchObject({ error: expect.any(String), validationError: true });
  expect(mockMessage).not.toHaveBeenCalled();
  expect(mockPipeline).not.toHaveBeenCalled();
  expect(mockState.inserts).toBe(0);
});
test.each(['send_lead_response', 'queue_for_adam', 'update_lead_pipeline', 'flag_for_estimate', 'save_lead_response_report'])(
  'rejects a foreign model target before %s can read or write it', async tool => {
    expect(await executeLeadTool(tool, { customer_id: 'foreign' }, context)).toMatchObject({ validationError: true });
    expect(mockDb).not.toHaveBeenCalled();
  },
);

test.each(['bookkeeping', 'audit'])('a known provider acceptance survives %s failure', async failure => {
  mockMessage.mockImplementation(async () => {
    mockState.lead.customer_id = 'reassigned';
    const outcome = { sent: true, providerMessageId: 'SM_accepted' };
    if (failure === 'audit') throw Object.assign(new Error('audit unavailable'), { providerOutcome: outcome });
    return outcome;
  });
  expect(await executeLeadTool('send_lead_response', { message: 'Synthetic reply' }, context)).toMatchObject({ sent: true });
  expect(mockPipeline).not.toHaveBeenCalled();
  expect(mockState.inserts).toBe(0);
});

test.each(['SMS_HANDOFF_CHECK_FAILED', 'CONSENT_LOOKUP_FAILED', 'SUPPRESSION_LOOKUP_FAILED'])('retryable %s counts as a tool failure', async code => {
  mockMessage.mockResolvedValue({ sent: false, blocked: true, code, retryable: true });
  expect(await executeLeadTool('send_lead_response', { message: 'Synthetic reply' }, context))
    .toMatchObject({ sent: false, blocked: true, code, retryable: true, failed: true, error: code });
  expect(mockPipeline).not.toHaveBeenCalled();
});


test.each(['SMS_OPTED_OUT', 'LEAD_SUBJECT_CHANGED'])('deterministic %s does not count as a tool failure', async code => {
  mockMessage.mockResolvedValue({ sent: false, blocked: true, code });
  const result = await executeLeadTool('send_lead_response', { message: 'Synthetic reply' }, context);
  expect(result).toMatchObject({ sent: false, blocked: true, code });
  expect(result.error).toBeUndefined();
  expect(result.failed).toBeUndefined();
  expect(mockPipeline).not.toHaveBeenCalled();
});


// Owner ruling 2026-09-26: customer texts are never signed.
describe('lead texts carry no sign-off', () => {
  test('the SMS actually sent is the stripped text, and the result hands that text back to the agent', async () => {
    mockMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM_fixture', auditLogId: 'audit-1' });
    const result = await executeLeadTool('send_lead_response', { message: 'Ants are very treatable this time of year. Best,\nAdam' }, context);
    // Stripped of its sign-off, then the first-touch opt-out line (#4915).
    expect(mockMessage).toHaveBeenCalledWith(expect.objectContaining({ body: 'Ants are very treatable this time of year.\n\nReply STOP to opt out.' }));
    expect(result).toMatchObject({ sent: true, message: 'Ants are very treatable this time of year.' });
  });

  test('the text handed back matches the pipeline-normalized body (curly quotes, URL scheme)', async () => {
    mockMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM_fixture', auditLogId: 'audit-1' });
    const result = await executeLeadTool('send_lead_response', { message: 'We\u2019ll text you \u2014 see https://wavespestcontrol.com/ants' }, context);
    expect(result.message).toBe("We'll text you - see wavespestcontrol.com/ants");
  });

  test('a message that is only a sign-off is refused before anything is sent', async () => {
    expect(await executeLeadTool('send_lead_response', { message: '— Adam, Waves Pest Control' }, context))
      .toMatchObject({ error: expect.any(String), validationError: true });
    expect(mockMessage).not.toHaveBeenCalled();
  });

  test('the agent prompt forbids signing and the send tool no longer asks for it', () => {
    expect(LEAD_RESPONSE_AGENT_CONFIG.system).not.toMatch(/always sign/i);
    expect(LEAD_RESPONSE_AGENT_CONFIG.system).toMatch(/NO SIGNATURE: never sign/);
    const sendTool = LEAD_RESPONSE_AGENT_CONFIG.tools.find(t => t.name === 'send_lead_response');
    expect(sendTool.input_schema.properties.message.description).not.toMatch(/signed as/i);
  });

  test('the agent prompt allows stating exact prices via verbatim priceSentences while routing unquoted new work', () => {
    expect(LEAD_RESPONSE_AGENT_CONFIG.system).not.toMatch(/Never quote exact prices — route to an estimate flow instead/);
    expect(LEAD_RESPONSE_AGENT_CONFIG.system).toMatch(/check_existing_estimates/);
    expect(LEAD_RESPONSE_AGENT_CONFIG.system).toMatch(/pricing\.priceSentences word for word/i);
    expect(LEAD_RESPONSE_AGENT_CONFIG.system).toMatch(/never a monthly average as an application price/i);
    expect(LEAD_RESPONSE_AGENT_CONFIG.system).toMatch(/share viewUrl only when check_existing_estimates returns a non-null viewUrl/i);
    expect(LEAD_RESPONSE_AGENT_CONFIG.system).toMatch(/queue_for_adam/i);
    expect(LEAD_RESPONSE_AGENT_CONFIG.system).toMatch(/never quote exact prices for unquoted NEW work/i);
  });

  test('send_lead_response blocks unverified prices, returns queued:true for leadActionTaken when persisted, and reports queueRequired when missing', async () => {
    const res = await executeLeadTool(
      'send_lead_response',
      { message: 'Hello Pat! Your Pest Control plan is $149 per month.' },
      context,
    );
    expect(res).toMatchObject({
      sent: false,
      blocked: true,
      queued: true,
      queuedForReview: true,
      code: 'UNVERIFIED_PRICE_IN_MESSAGE',
    });
    expect(mockMessage).not.toHaveBeenCalled();
    expect(mockPipeline).not.toHaveBeenCalled();

    const noSessionRes = await executeLeadTool(
      'send_lead_response',
      { message: 'Hello Pat! Your Pest Control plan is $149 per month.' },
      { leadId: context.leadId, customerId: context.customerId },
    );
    expect(noSessionRes).toMatchObject({
      sent: false,
      blocked: true,
      queuedForReview: false,
      queueRequired: true,
      code: 'UNVERIFIED_PRICE_IN_MESSAGE',
    });
  });
});
