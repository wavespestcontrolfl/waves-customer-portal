/**
 * Trust-boundary tests for UI-backed write confirmation (issue #1568).
 *
 * The invariants under test:
 *  1. With GATE_IB_UI_CONFIRM on, gated writes are never executed from the
 *     model loop — even when the model supplies confirmed: true (echo attack).
 *  2. The pending-action id appears ONLY in the response's pendingActions
 *     payload — never in any content sent to the Anthropic API and never in
 *     the model-visible parts of the response.
 *  3. /confirm-action is the only commit path: it claims atomically, applies
 *     role rules, attaches server-derived confirmation, and executes the
 *     STORED params.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.ANTHROPIC_API_KEY = 'test-key';

const mockMessagesCreate = jest.fn();
const mockExecuteTool = jest.fn();
const mockCreatePendingAction = jest.fn();
const mockClaimForConfirm = jest.fn();
const mockCancelPendingAction = jest.fn();
const mockRecordResult = jest.fn();
const mockDbInsert = jest.fn(async () => undefined);
const mockResolveCommsCustomer = jest.fn();
const mockSendSmsProposalRefusal = jest.fn(async () => null);
const mockSendEmailReplyProposalRefusal = jest.fn(async () => null);
const mockReplyViaSmsProposalRefusal = jest.fn(async () => null);
const mockLoadReviewRecipient = jest.fn();
const mockResolveTechnician = jest.fn();
const mockResolveTechnicianById = jest.fn();
// The create_appointment price + billing verdict (ADMIN-BUG-R12, owner
// 2026-09-27): unpriced and billable by default, so these proposals reach
// their card; the priced and refusal cases set their own.
const mockIbBookingProposal = jest.fn(async () => ({ price: null, source: null, serviceId: null, serviceName: null }));
// Whether another visit already overlaps the time (owner 2026-10-05): no timed window = no pin by default.
const mockIbBookingOverlapProposal = jest.fn(async () => null);
// Who the overlapping visit is (card text only): nobody named by default.
const mockIbBookingOverlapWho = jest.fn(async () => []);
// Default: no property choice needed (one property).
const mockIbBookingPropertyProposal = jest.fn(async () => ({ stamp: null }));
const mockRateChangeProposal = jest.fn(async () => null);
const mockTierEmailProposal = jest.fn(async () => null);
const mockResolveLeadForUpdate = jest.fn();
const mockPreviewBulkLeadUpdate = jest.fn();

jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
  messages: { create: (...args) => mockMessagesCreate(...args) },
})));

jest.mock('../models/db', () => jest.fn(() => ({ insert: mockDbInsert })));
const mockBillingEditProposal = jest.fn();
jest.mock('../services/intelligence-bar/billing-mode-change', () => ({
  ...jest.requireActual('../services/intelligence-bar/billing-mode-change'),
  billingEditProposal: (...a) => mockBillingEditProposal(...a),
}));
jest.mock('../services/intelligence-bar/rate-change', () => ({
  rateChangeProposal: (...a) => mockRateChangeProposal(...a),
  money: (n) => `$${Number(n || 0).toFixed(2)}`,
}));
// The tier-upgrade email decision (GATE_IB_TIER_UPGRADE_EMAIL): null = not
// promised, which is also what the real module answers while its gate is off.
jest.mock('../services/intelligence-bar/tier-upgrade-email', () => ({
  ...jest.requireActual('../services/intelligence-bar/tier-upgrade-email'),
  proposal: (...a) => mockTierEmailProposal(...a),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/intelligence-bar/circuit-breaker', () => ({
  getBreaker: jest.fn(() => ({
    isTripped: jest.fn(() => false),
    fastFailResult: jest.fn(),
    recordFailure: jest.fn(),
    recordSuccess: jest.fn(),
  })),
}));
jest.mock('../services/intelligence-bar/tool-events', () => ({ recordToolEvent: jest.fn() }));
jest.mock('../config/models', () => ({ FLAGSHIP: 'test-model', anthropicThinkingAlwaysOn: () => false }));

jest.mock('../services/intelligence-bar/tools', () => ({
  TOOLS: [],
  // Mirror of the executor's sanitizer allowlist — the proposal's
  // refuse-don't-drop key check (GH r20 P2) reads it.
  UPDATABLE_FIELDS: {
    first_name: 'first_name', last_name: 'last_name', email: 'email',
    phone: 'phone', city: 'city', state: 'state', zip: 'zip',
    address_line1: 'address_line1', address_line2: 'address_line2', waveguard_tier: 'waveguard_tier',
    pipeline_stage: 'pipeline_stage', lead_source: 'lead_source',
    monthly_rate: 'monthly_rate', active: 'active', notes: 'crm_notes',
  },
  executeTool: (...args) => mockExecuteTool(...args),
  resolveTechnicianByName: (...args) => mockResolveTechnician(...args),
  resolveActiveTechnicianById: (...args) => mockResolveTechnicianById(...args),
  ibBookingProposal: (...args) => mockIbBookingProposal(...args),
  ibBookingOverlapProposal: (...args) => mockIbBookingOverlapProposal(...args),
  ibBookingOverlapWho: (...args) => mockIbBookingOverlapWho(...args),
  ibBookingPropertyProposal: (...args) => mockIbBookingPropertyProposal(...args),
  bookingPropertyLabel: (stamp) => (stamp ? `${stamp.service_address_line1}, ${stamp.service_address_city}` : null),
}));
jest.mock('../services/intelligence-bar/schedule-tools', () => ({ SCHEDULE_TOOLS: [], executeScheduleTool: jest.fn() }));
jest.mock('../services/intelligence-bar/dashboard-tools', () => ({ DASHBOARD_TOOLS: [], executeDashboardTool: jest.fn() }));
jest.mock('../services/intelligence-bar/seo-tools', () => ({ SEO_TOOLS: [], executeSeoTool: jest.fn() }));
jest.mock('../services/intelligence-bar/procurement-tools', () => ({ PROCUREMENT_TOOLS: [], executeProcurementTool: jest.fn() }));
jest.mock('../services/intelligence-bar/revenue-tools', () => ({ REVENUE_TOOLS: [], executeRevenueTool: jest.fn() }));
jest.mock('../services/intelligence-bar/tech-tools', () => ({ TECH_TOOLS: [], executeTechTool: jest.fn() }));
jest.mock('../services/intelligence-bar/review-tools', () => ({
  REVIEW_TOOLS: [], executeReviewTool: jest.fn(), hasRecentReviewRequest: jest.fn(async () => false),
  loadReviewRecipient: (...args) => mockLoadReviewRecipient(...args),
}));
jest.mock('../services/intelligence-bar/comms-tools', () => ({
  COMMS_TOOLS: [], COMMS_READ_TOOLS: [], executeCommsTool: jest.fn(),
  resolveCustomer: (...args) => mockResolveCommsCustomer(...args),
  sendSmsProposalRefusal: (...args) => mockSendSmsProposalRefusal(...args),
}));
jest.mock('../services/intelligence-bar/tax-tools', () => ({ TAX_TOOLS: [], executeTaxTool: jest.fn() }));
jest.mock('../services/intelligence-bar/leads-tools', () => ({
  LEADS_TOOLS: [], executeLeadsTool: jest.fn(),
  resolveLeadForUpdate: (...args) => mockResolveLeadForUpdate(...args),
  previewBulkLeadUpdate: (...args) => mockPreviewBulkLeadUpdate(...args),
  BULK_LEAD_UPDATE_CAP: 500,
}));
jest.mock('../services/intelligence-bar/email-tools', () => ({
  EMAIL_TOOLS: [], executeEmailTool: jest.fn(),
  sendEmailReplyProposalRefusal: (...args) => mockSendEmailReplyProposalRefusal(...args),
  replyViaSmsProposalRefusal: (...args) => mockReplyViaSmsProposalRefusal(...args),
}));
jest.mock('../services/intelligence-bar/estimate-tools', () => ({ ESTIMATE_TOOLS: [], executeEstimateTool: jest.fn() }));
jest.mock('../services/intelligence-bar/banking-tools', () => ({
  BANKING_TOOLS: [], BANKING_QUERY_TOOLS: [], executeBankingTool: jest.fn(),
}));
jest.mock('../services/intelligence-bar/pending-actions', () => ({
  TTL_MINUTES: 10,
  createPendingAction: (...args) => mockCreatePendingAction(...args),
  claimForConfirm: (...args) => mockClaimForConfirm(...args),
  cancelPendingAction: (...args) => mockCancelPendingAction(...args),
  recordResult: (...args) => mockRecordResult(...args),
}));
// create_appointment proposals project the customer's inspection credit
// (W0B disclosure) — keep it off the db stub here.
jest.mock('../services/inspection-credit', () => ({ projectRedeemableOfferAmount: jest.fn(async () => ({ amount: 0 })) }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const users = {
      admin: { id: 'admin-1', role: 'admin' },
      tech: { id: 'tech-1', role: 'technician' },
    };
    const user = users[token];
    if (!user) return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = user;
    req.technicianId = user.id;
    req.techRole = user.role;
    return next();
  },
  requireTechOrAdmin: (req, res, next) => (
    ['admin', 'technician'].includes(req.techRole) ? next() : res.status(403).json({ error: 'Staff access required' })
  ),
}));

const express = require('express');
const intelligenceRouter = require('../routes/admin-intelligence-bar');

const PENDING_ID = '7e1c2f7a-1111-2222-3333-deadbeef0001';

function appServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/admin/intelligence-bar', intelligenceRouter);
  app.use((err, _req, res, _next) => {
    // Stack rides on the response so an unexpected 500 names its cause in the
    // assertion output — this suite's 500s are otherwise invisible (the route
    // logs through the mocked logger).
    res.status(err.status || 500).json({ error: err.message, stack: err.stack });
  });
  const server = app.listen(0);
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function scriptModelTurns(turns) {
  mockMessagesCreate.mockReset();
  for (const content of turns) {
    mockMessagesCreate.mockResolvedValueOnce({ content });
  }
}

async function postQuery(baseUrl, body, token = 'admin') {
  const res = await fetch(`${baseUrl}/admin/intelligence-bar/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe('UI-confirm gate in /query (GATE_IB_UI_CONFIRM=true)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_IB_UI_CONFIRM = 'true';
    mockCreatePendingAction.mockResolvedValue({
      id: PENDING_ID,
      tool_name: 'create_customer',
      summary: 'create_customer — first_name: Jeff',
      expires_at: new Date(Date.now() + 600000).toISOString(),
    });
  });

  afterAll(() => {
    delete process.env.GATE_IB_UI_CONFIRM;
    // W0B r8: update_customer proposals resolve the target to a name for
    // the card — the pin resolver must return a row or the proposal refuses.
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Jeff', last_name: 'V' });
  });

  test('echo attack: model-supplied confirmed:true is stripped, write is proposed not executed, id never reaches the model', async () => {
    mockExecuteTool.mockResolvedValue({ preview: true, would_create: { first_name: 'Jeff' } });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_customer', input: { first_name: 'Jeff', phone: '9415550100', confirmed: true } }],
      [{ type: 'text', text: 'Proposed — confirm in the card.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { status, body } = await postQuery(baseUrl, { prompt: 'add Jeff, go ahead', context: 'customers' });
      expect(status).toBe(200);

      // Preview ran WITHOUT any confirmation flag (echo stripped)…
      expect(mockExecuteTool).toHaveBeenCalledTimes(1);
      const [toolName, params] = mockExecuteTool.mock.calls[0];
      expect(toolName).toBe('create_customer');
      expect(params).toEqual({ first_name: 'Jeff', phone: '9415550100', confirmed: false });
      expect(params.confirmed).toBe(false);

      // …the stored proposal also carries no confirmation flag…
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.confirmed).toBeUndefined();
      expect(stored.requestedBy).toBe('admin-1');

      // …the client payload carries the id…
      expect(body.pendingActions).toHaveLength(1);
      expect(body.pendingActions[0].id).toBe(PENDING_ID);

      // …and the id appears NOWHERE the model can see: not in any message
      // sent to the Anthropic API, not in the model-visible response fields.
      const allModelTraffic = JSON.stringify(mockMessagesCreate.mock.calls);
      expect(allModelTraffic).not.toContain(PENDING_ID);
      expect(JSON.stringify({ r: body.response, t: body.toolCalls, s: body.structuredData, h: body.conversationHistory }))
        .not.toContain(PENDING_ID);

      // The model-visible tool result says pending, never success.
      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult.pending_confirmation).toBe(true);
      expect(toolResult.success).toBeUndefined();
    });
  });

  test('a blocked route optimizer preview creates no confirmation card', async () => {
    mockExecuteTool.mockResolvedValue({ blocked: true, message: 'No services found for this date.' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'blocked-route', name: 'optimize_all_routes', input: { date: '2099-01-01' } }],
      [{ type: 'text', text: 'No route was changed.' }],
    ]);
    await withServer(async baseUrl => {
      const response = await postQuery(baseUrl, { prompt: 'Optimize the route', context: 'schedule' });
      expect(response.status).toBe(200);
      expect(response.body.pendingActions || []).toHaveLength(0);
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
    });
  });

  test('legacy bare write (update_customer) is never executed from the loop — proposal synthesized', async () => {
    // W0B r8: update_customer proposals resolve the target to a name for
    // the card — the pin resolver must return a row or the proposal refuses.
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Jeff', last_name: 'V' });
    mockCreatePendingAction.mockResolvedValue({
      id: PENDING_ID, tool_name: 'update_customer', summary: 'update_customer', expires_at: new Date(Date.now() + 600000).toISOString(),
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input: { customer_id: 'c1', updates: { city: 'Venice' } } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'set city', context: 'customers' });
      expect(mockExecuteTool).not.toHaveBeenCalled();
      expect(mockCreatePendingAction).toHaveBeenCalledTimes(1);
      expect(body.pendingActions).toHaveLength(1);
    });
  });

  test('reads pass through untouched while the gate is on', async () => {
    mockExecuteTool.mockResolvedValue({ customers: [], total_matching: 0 });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'query_customers', input: { search: 'Jeff' } }],
      [{ type: 'text', text: 'No matches.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'find Jeff', context: 'customers' });
      // Base tools receive the route-derived action context as a third
      // argument (cancel_plan records the operator from it) — never the
      // model's own claims.
      expect(mockExecuteTool).toHaveBeenCalledWith('query_customers', { search: 'Jeff' }, expect.any(Object));
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);
    });
  });

  test('system prompt carries UI-mode write guidance when the gate is on, conversational guidance when off', async () => {
    mockExecuteTool.mockResolvedValue({ customers: [] });

    scriptModelTurns([[{ type: 'text', text: 'hi' }]]);
    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'hello', context: 'customers' });
    });
    // system is a cache_control block array (prompt caching) — unwrap the text.
    const onPrompt = mockMessagesCreate.mock.calls[0][0].system.map((b) => b.text).join('\n');
    expect(onPrompt).toContain('WRITE CONFIRMATION (UI mode)');
    expect(onPrompt).not.toContain('WRITE CONFIRMATION (conversational mode)');

    // The boundary is structural: the retired GATE_IB_UI_CONFIRM value is
    // ignored — UI mode holds no matter what the env says.
    process.env.GATE_IB_UI_CONFIRM = 'false';
    scriptModelTurns([[{ type: 'text', text: 'hi' }]]);
    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'hello', context: 'customers' });
    });
    const offPrompt = mockMessagesCreate.mock.calls[0][0].system.map((b) => b.text).join('\n');
    expect(offPrompt).toContain('WRITE CONFIRMATION (UI mode)');
    expect(offPrompt).not.toContain('WRITE CONFIRMATION (conversational mode)');
  });

  test('system prompt carries the number read-back rule: a changed amount, date, time, quantity or rate gets one question naming both, and no card', async () => {
    mockExecuteTool.mockResolvedValue({ customers: [] });
    scriptModelTurns([[{ type: 'text', text: 'hi' }]]);
    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'hello', context: 'schedule' });
    });
    const prompt = mockMessagesCreate.mock.calls[0][0].system.map((b) => b.text).join('\n');
    expect(prompt).toContain('Number read-back:');
    expect(prompt).toMatch(/money amount, date, time, quantity or rate that differs from a value you stated or asked them to confirm/);
    expect(prompt).toMatch(/act on neither/);
    expect(prompt).toMatch(/You said \$60\.33, but earlier it was \$61\.33\. Which one\?/);
    expect(prompt).toMatch(/prepare no card until they answer/);
    expect(prompt).toMatch(/Voice dictation often mishears digits/);
  });

  describe('a dictated message\'s amounts', () => {
    const ASK = "The operator's dictated amount '6133' is ambiguous: ask with offer_choices between $61.33 and $6,133 before using it.";
    const READ = 'The operator dictated "sixty-one thirty-three", which may mean $61.33. Before using an amount from this dictation, read it back ("I heard $61.33, is that right?") unless a confirmation card shows it.';
    const promptFor = async (body) => {
      mockExecuteTool.mockResolvedValue({ customers: [] });
      scriptModelTurns([[{ type: 'text', text: 'hi' }]]);
      await withServer(async (baseUrl) => { await postQuery(baseUrl, { prompt: 'charge 6133 a month', context: 'customers', ...body }); });
      return mockMessagesCreate.mock.calls[0][0].system.map((b) => b.text).join('\n');
    };

    test('dictation_used: an unclear amount in the question gets the ask, once', async () => {
      const prompt = await promptFor({ dictation_used: true });
      expect(prompt).toContain(ASK);
      expect(prompt.split(ASK)).toHaveLength(2);
    });

    test('dictation_used: a clear reading gets the read-back note, from the server\'s own parse', async () => {
      const prompt = await promptFor({ prompt: 'charge sixty-one thirty-three a month', dictation_used: true, dictation_money: [{ heard: 'x', suggested: '$1,000,000' }] });
      expect(prompt).toContain(READ);
      expect(prompt).not.toContain('1,000,000');
    });

    test('a typed message (no dictation_used) gets no note, whatever it says', async () => {
      expect(await promptFor({})).not.toContain('dictated');
      expect(await promptFor({ dictation_used: 'true' })).not.toContain('dictated');
      expect(await promptFor({ dictation_used: 1 })).not.toContain('dictated');
    });

    test('a dictated question with no amount in it adds nothing', async () => {
      expect(await promptFor({ prompt: 'gate code sixty-one thirty-three', dictation_used: true })).not.toContain('dictated');
    });
  });

  test.each(['get_customer_detail', 'query_customers', 'get_schedule_view'])('%s redacts query telemetry', async name => {
    mockExecuteTool.mockResolvedValue({ address: '200 Test Street' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_pii', name, input: { customer_id: 'fixture-customer' } }],
      [{ type: 'text', text: '200 Test Street' }],
    ]);
    await withServer(async baseUrl => {
      await postQuery(baseUrl, { prompt: 'show the address', context: 'customers' });
    });
    expect(mockDbInsert).toHaveBeenCalledWith(expect.objectContaining({
      prompt: '[redacted — PII-bearing tools used]', response: '[redacted — PII-bearing tools used]',
    }));
  });

  test('current ET date refreshes after midnight without reloading the route', async () => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'performance'] });
    try {
      scriptModelTurns([[{ type: 'text', text: 'Ready.' }], [{ type: 'text', text: 'Ready.' }]]);
      await withServer(async baseUrl => {
        jest.setSystemTime(new Date('2099-01-01T23:59:00-05:00'));
        await postQuery(baseUrl, { prompt: 'today', context: 'customers' });
        jest.setSystemTime(new Date('2099-01-02T00:01:00-05:00'));
        await postQuery(baseUrl, { prompt: 'today', context: 'customers' });
      });
      expect(JSON.stringify(mockMessagesCreate.mock.calls[0][0].messages)).toContain('CURRENT EASTERN DATE: 2099-01-01');
      expect(JSON.stringify(mockMessagesCreate.mock.calls[1][0].messages)).toContain('CURRENT EASTERN DATE: 2099-01-02');
    } finally { jest.useRealTimers(); }
  });

  test('prompt caching: system block breakpoint, one message breakpoint per round (no accumulation), pageData on the user turn not the system prompt', async () => {
    mockExecuteTool.mockResolvedValue({ preview: true });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_customer', input: { first_name: 'Jeff' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, {
        prompt: 'add Jeff',
        context: 'customers',
        pageData: { current_date: '2026-07-07', open_jobs: 3 },
      });
    });
    expect(mockMessagesCreate).toHaveBeenCalledTimes(2);

    for (const [call] of mockMessagesCreate.mock.calls) {
      // system: single text block carrying the 1h-TTL breakpoint (operator
      // queries arrive >5 min apart, so the default TTL expired between
      // queries and every one paid a cache write with no read), no pageData.
      expect(call.system).toHaveLength(1);
      expect(call.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
      expect(call.system[0].text).not.toContain('CURRENT PAGE STATE');

      // messages: exactly one breakpoint, on the last block of the last message.
      const markers = call.messages.flatMap((m) => (
        Array.isArray(m.content) ? m.content.filter((b) => b.cache_control) : []
      ));
      expect(markers).toHaveLength(1);
      const lastMsg = call.messages[call.messages.length - 1];
      expect(lastMsg.content[lastMsg.content.length - 1].cache_control).toEqual({ type: 'ephemeral' });
    }

    // pageData rides on the current user turn (first call's last message).
    const firstUserTurn = mockMessagesCreate.mock.calls[0][0].messages.at(-1);
    expect(JSON.stringify(firstUserTurn.content)).toContain('CURRENT PAGE STATE');
    expect(JSON.stringify(firstUserTurn.content)).toContain('open_jobs');
  });

  test('dictated money amounts sit in an uncached second system block after the 1h cache breakpoint', async () => {
    scriptModelTurns([
      { content: [{ type: 'text', text: 'I heard $61.33, is that right?' }], stop_reason: 'end_turn' },
      { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' },
    ]);
    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, {
        prompt: 'charge 61 33 for Jeff',
        context: 'customers',
        dictation_used: true,
      });
      await postQuery(baseUrl, {
        prompt: 'check Jeff',
        context: 'customers',
        dictation_used: false,
      });
    });
    expect(mockMessagesCreate).toHaveBeenCalledTimes(2);
    const [dictatedCall] = mockMessagesCreate.mock.calls[0];
    const [plainCall] = mockMessagesCreate.mock.calls[1];

    expect(dictatedCall.system).toHaveLength(2);
    expect(dictatedCall.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(dictatedCall.system[0].text).not.toContain('DICTATED AMOUNTS:');
    expect(dictatedCall.system[0].text).toBe(plainCall.system[0].text);
    expect(dictatedCall.system[1].cache_control).toBeUndefined();
    expect(dictatedCall.system[1].text).toContain('DICTATED AMOUNTS:');

    expect(plainCall.system).toHaveLength(1);
    expect(plainCall.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  test('gate is FAIL-CLOSED: env unset still proposes instead of executing (owner ruling 2026-08-30)', async () => {
    // An unset/missing env var must behave as gate ON — only the explicit
    // 'false' kill switch restores legacy direct execution.
    delete process.env.GATE_IB_UI_CONFIRM;
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input: { customer_id: 'c1', updates: { city: 'Venice' } } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { status, body } = await postQuery(baseUrl, { prompt: 'move them to Venice', context: 'customers' });
      expect(status).toBe(200);
      // Legacy bare write: never executed from the loop under the gate.
      expect(mockExecuteTool).not.toHaveBeenCalled();
      expect(mockCreatePendingAction).toHaveBeenCalledTimes(1);
      expect(body.pendingActions).toHaveLength(1);
    });
  });

  test('NO env value restores direct model-loop writes: retired gate=false still proposes', async () => {
    process.env.GATE_IB_UI_CONFIRM = 'false';
    // W0B r8: update_customer proposals resolve the target to a name for
    // the card — the pin resolver must return a row or the proposal refuses.
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Jeff', last_name: 'V' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input: { customer_id: 'c1', updates: { city: 'Venice' } } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'set city', context: 'customers' });
      expect(mockExecuteTool).not.toHaveBeenCalled();
      expect(mockCreatePendingAction).toHaveBeenCalledTimes(1);
      expect(body.pendingActions).toHaveLength(1);
    });
  });

  test('IB_WRITES_DISABLED freezes writes: no execution, no proposal — reads unaffected', async () => {
    process.env.IB_WRITES_DISABLED = 'true';
    try {
      scriptModelTurns([
        [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input: { customer_id: 'c1', updates: { city: 'Venice' } } }],
        [{ type: 'text', text: 'Writes are disabled.' }],
      ]);

      await withServer(async (baseUrl) => {
        const { body } = await postQuery(baseUrl, { prompt: 'set city', context: 'customers' });
        expect(mockExecuteTool).not.toHaveBeenCalled();
        expect(mockCreatePendingAction).not.toHaveBeenCalled();
        expect(body.pendingActions).toEqual([]);

        // The model-visible tool result explains the freeze.
        const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
        const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
        expect(toolResult.error).toContain('disabled');
      });
    } finally {
      delete process.env.IB_WRITES_DISABLED;
    }
  });

  test('image-backed turns send valid vision blocks, drop invalid images, and redact persisted telemetry', async () => {
    const prompt = 'read this invoice';
    const validImageData = Buffer.from('fake-png-bytes').toString('base64');
    const oversizedImageData = 'A'.repeat(Math.ceil(((5 * 1024 * 1024) + 1) * 4 / 3 / 4) * 4);
    scriptModelTurns([[{ type: 'text', text: 'The invoice shows a balance.' }]]);

    await withServer(async (baseUrl) => {
      const { status, body } = await postQuery(baseUrl, {
        prompt,
        context: 'customers',
        images: [
          { mediaType: 'image/png', data: validImageData },
          { mediaType: 'image/heic', data: validImageData },
          { mediaType: 'image/jpeg', data: 'not-base64!' },
          { mediaType: 'image/jpeg', data: oversizedImageData },
        ],
      });

      expect({ status, error: body.error, stack: body.stack }).toEqual({ status: 200, error: undefined, stack: undefined });
      const firstCallMessages = mockMessagesCreate.mock.calls[0][0].messages;
      const userTurn = firstCallMessages[firstCallMessages.length - 1];
      expect(userTurn.content).toEqual([
        { type: 'text', text: expect.stringContaining('CURRENT EASTERN DATE:') },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: validImageData },
        },
        // Last block of the last message carries the per-round cache breakpoint.
        { type: 'text', text: expect.stringContaining(`\n\n${prompt}`), cache_control: { type: 'ephemeral' } },
      ]);

      expect(body.conversationHistory[0].content).toBe(
        `${prompt}\n[Operator attached 1 image]\n[Image attachment context may contain PII]`,
      );
      expect(body.conversationHistory[1].content).toBe(
        'The invoice shows a balance.\n[Image attachment context may contain PII]',
      );
      expect(JSON.stringify(body.conversationHistory)).not.toContain(validImageData);
    });

    expect(mockDbInsert).toHaveBeenCalledWith(expect.objectContaining({
      prompt: '[redacted — image attachment may contain PII]',
      response: '[redacted — image attachment may contain PII]',
    }));
  });

  test('image-tainted follow-ups stay redacted even when the current turn has no images', async () => {
    const taintedHistory = [
      { role: 'user', content: 'read this invoice\n[Operator attached 1 image]\n[Image attachment context may contain PII]' },
      { role: 'assistant', content: 'The invoice is for Jane Customer at 123 Main St.\n[Image attachment context may contain PII]' },
    ];
    scriptModelTurns([[{ type: 'text', text: 'Jane Customer, 123 Main St.' }]]);

    await withServer(async (baseUrl) => {
      const { status, body } = await postQuery(baseUrl, {
        prompt: 'repeat the name and address from that invoice',
        context: 'customers',
        conversationHistory: taintedHistory,
      });

      expect({ status, error: body.error, stack: body.stack }).toEqual({ status: 200, error: undefined, stack: undefined });
      const firstCallMessages = mockMessagesCreate.mock.calls[0][0].messages;
      expect(JSON.stringify(firstCallMessages)).not.toContain('[Image attachment context may contain PII]');
      expect(body.conversationHistory.at(-2).content).toBe(
        'repeat the name and address from that invoice\n[Image attachment context may contain PII]',
      );
      expect(body.conversationHistory.at(-1).content).toBe(
        'Jane Customer, 123 Main St.\n[Image attachment context may contain PII]',
      );
    });

    expect(mockDbInsert).toHaveBeenCalledWith(expect.objectContaining({
      prompt: '[redacted — image attachment may contain PII]',
      response: '[redacted — image attachment may contain PII]',
    }));
  });
});

describe('/confirm-action commit path', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_IB_UI_CONFIRM = 'true';
  });

  afterAll(() => {
    delete process.env.GATE_IB_UI_CONFIRM;
  });

  test.each([
    { success: false, blocked: true, reason: 'duplicate_estimate', message: 'A draft already exists' },
    { failed: true, reason: 'validation_failed' },
    { blocked: true, reason: 'approval_required' },
  ])('does not report a refused domain outcome as completed: %j', async (outcome) => {
    mockClaimForConfirm.mockResolvedValue({
      action: { id: PENDING_ID, tool_name: 'create_customer', params: { first_name: 'Synthetic', last_name: 'Fixture' } },
    });
    mockExecuteTool.mockResolvedValue(outcome);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.result).toEqual(outcome);
      expect(mockRecordResult).toHaveBeenCalledWith(PENDING_ID, outcome, { keepRecoveryFinal: true });
    });
  });

  test('claims, attaches server-derived confirmed for two-step tools, executes stored params', async () => {
    mockClaimForConfirm.mockResolvedValue({
      action: { id: PENDING_ID, tool_name: 'create_customer', params: { first_name: 'Jeff', phone: '9415550100' } },
    });
    mockExecuteTool.mockResolvedValue({ success: true, customer_id: 'cust-1' });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(mockClaimForConfirm).toHaveBeenCalledWith(PENDING_ID, 'admin-1', { contractHash: null, excludeContexts: ['settings_gate_flip'] });
      expect(mockExecuteTool).toHaveBeenCalledWith(
        'create_customer',
        { first_name: 'Jeff', phone: '9415550100', confirmed: true },
        expect.objectContaining({ confirmed: true, technicianId: 'admin-1' }),
      );
      expect(mockRecordResult).toHaveBeenCalledWith(PENDING_ID, expect.objectContaining({ success: true }), { keepRecoveryFinal: true });
    });
  });

  test('legacy bare writes execute stored params without a confirmed flag', async () => {
    mockClaimForConfirm.mockResolvedValue({
      action: { id: PENDING_ID, tool_name: 'update_customer', params: { customer_id: 'c1', updates: { city: 'Venice' } } },
    });
    mockExecuteTool.mockResolvedValue({ success: true });

    await withServer(async (baseUrl) => {
      await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      const params = mockExecuteTool.mock.calls[0][1];
      expect(params).toEqual({ customer_id: 'c1', updates: { city: 'Venice' } });
      expect(params.confirmed).toBeUndefined();
    });
  });

  test('a blocked committed action returns unsuccessful while preserving its actual result', async () => {
    mockClaimForConfirm.mockResolvedValue({
      action: { id: PENDING_ID, tool_name: 'update_customer', params: { customer_id: 'synthetic-customer', updates: { city: 'Test City' } } },
    });
    const result = { blocked: true, message: 'The requested update is unavailable.' };
    mockExecuteTool.mockResolvedValue(result);
    await withServer(async baseUrl => {
      const response = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      expect(await response.json()).toMatchObject({ success: false, result });
      expect(mockRecordResult).toHaveBeenCalledWith(PENDING_ID, result, { keepRecoveryFinal: true });
    });
  });

  test('an accepted-but-unconfirmed send returns unsuccessful with an explicit unknown outcome', async () => {
    mockClaimForConfirm.mockResolvedValue({
      action: { id: PENDING_ID, tool_name: 'send_email_reply', params: { email_id: 'synthetic-email', body: 'Synthetic reply' } },
    });
    const result = { outcome_unknown: true, warning: 'Gmail did not confirm the send outcome. Check the sent thread before creating another send.' };
    mockExecuteTool.mockResolvedValue(result);
    await withServer(async baseUrl => {
      const response = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ success: false, outcome: 'outcome_unknown', result });
      expect(mockRecordResult).toHaveBeenCalledWith(PENDING_ID, result, { keepRecoveryFinal: true });
    });
  });

  test.each([
    ['not_found', 404],
    ['actor_mismatch', 403],
    ['already_used', 409],
    ['cancelled', 409],
    ['expired', 409],
    ['hash_mismatch', 409],
  ])('claim error %s maps to HTTP %i and nothing executes', async (error, status) => {
    mockClaimForConfirm.mockResolvedValue({ error });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      expect(res.status).toBe(status);
      expect(mockExecuteTool).not.toHaveBeenCalled();
    });
  });

  test('admin-only tools cannot be confirmed by a technician even after a successful claim', async () => {
    mockClaimForConfirm.mockResolvedValue({
      action: { id: PENDING_ID, tool_name: 'create_customer', params: { first_name: 'Jeff', phone: '9415550100' } },
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      expect(res.status).toBe(403);
      expect(mockExecuteTool).not.toHaveBeenCalled();
      expect(mockRecordResult).toHaveBeenCalledWith(PENDING_ID, expect.objectContaining({ blocked: true, code: 'permission_denied' }));
    });
  });

  test('/execute cannot bypass the gate: gated writes are rejected while GATE_IB_UI_CONFIRM is on', async () => {
    await withServer(async (baseUrl) => {
      for (const action of ['create_customer', 'update_customer', 'send_sms']) {
        const res = await fetch(`${baseUrl}/admin/intelligence-bar/execute`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, params: { any: 'thing' }, confirmed: true }),
        });
        expect(res.status).toBe(409);
      }
      expect(mockExecuteTool).not.toHaveBeenCalled();
    });
  });

  test('/execute refuses gated writes regardless of the retired env value — no bypass exists', async () => {
    process.env.GATE_IB_UI_CONFIRM = 'false';
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/execute`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'update_customer', params: { customer_id: 'c1', updates: { city: 'Venice' } } }),
      });
      expect(res.status).toBe(409);
      expect(mockExecuteTool).not.toHaveBeenCalled();
    });
  });

  test('IB_WRITES_DISABLED: /confirm-action refuses commits of already-proposed actions', async () => {
    process.env.IB_WRITES_DISABLED = 'true';
    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ pending_action_id: PENDING_ID }),
        });
        expect(res.status).toBe(409);
        expect(mockClaimForConfirm).not.toHaveBeenCalled();
        expect(mockExecuteTool).not.toHaveBeenCalled();
      });
    } finally {
      delete process.env.IB_WRITES_DISABLED;
    }
  });

  test('missing pending_action_id is a 400', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
    });
  });
});

describe('/cancel-action', () => {
  beforeEach(() => jest.clearAllMocks());

  test('cancels your own pending action', async () => {
    mockCancelPendingAction.mockResolvedValue({ cancelled: true });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/cancel-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      expect(res.status).toBe(200);
      expect(mockCancelPendingAction).toHaveBeenCalledWith(PENDING_ID, 'admin-1');
    });
  });

  test('non-cancellable rows are a 409', async () => {
    mockCancelPendingAction.mockResolvedValue({ cancelled: false });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/cancel-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      expect(res.status).toBe(409);
    });
  });
});

// 07-19 admin audit (P1-1): this router is requireTechOrAdmin, so a technician
// token can reach /query; a forged `context` must not widen their surface. The
// route hard-pins context='tech' for non-admin tokens. Observable: the tech
// context uses max_tokens 1024 (every other context uses 4096), so a technician
// who posts context='revenue' still gets the 1024-token tech call.
describe('technician context is hard-pinned to tech (P0-1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GATE_IB_UI_CONFIRM;
  });

  test('forged non-tech context from a technician is coerced to tech', async () => {
    scriptModelTurns([[{ type: 'text', text: 'Your next stop is 123 Main St.' }]]);
    await withServer(async (baseUrl) => {
      const { status } = await postQuery(baseUrl, { prompt: 'revenue this month', context: 'revenue' }, 'tech');
      expect(status).toBe(200);
      expect(mockMessagesCreate).toHaveBeenCalledTimes(1);
      expect(mockMessagesCreate.mock.calls[0][0].max_tokens).toBe(1024);
    });
  });

  test('an admin keeps the requested context (revenue → 4096-token call)', async () => {
    scriptModelTurns([[{ type: 'text', text: 'Revenue is up 12% MoM.' }]]);
    await withServer(async (baseUrl) => {
      const { status } = await postQuery(baseUrl, { prompt: 'revenue this month', context: 'revenue' }, 'admin');
      expect(status).toBe(200);
      expect(mockMessagesCreate.mock.calls[0][0].max_tokens).toBe(4096);
    });
  });
});

// The context pin only limits which tools /query OFFERS. /execute and
// /confirm-action take the tool name straight from the client, so they need
// their own default-deny check — a technician may execute ONLY tech tools.
// (TECH_TOOLS is mocked empty here, so every non-tech action is denied.)
describe('technician tool execution is default-deny (P0)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GATE_IB_UI_CONFIRM;
  });

  test.each(['get_customer_detail', 'query_customers', 'get_top_revenue_customers', 'update_customer'])(
    '/execute rejects %s for a technician token', async (action) => {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/intelligence-bar/execute`, {
          method: 'POST',
          headers: { Authorization: 'Bearer tech', 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, params: {}, confirmed: true }),
        });
        expect(res.status).toBe(403);
        expect(mockExecuteTool).not.toHaveBeenCalled();
      });
    },
  );

  test('/execute lets an admin run a customer-PII read (passes the role gate)', async () => {
    mockExecuteTool.mockResolvedValue({ customers: [], total_matching: 0 });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/execute`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'query_customers', params: { search: 'Jeff' } }),
      });
      expect(res.status).toBe(200);
      // Base tools receive the route-derived action context as a third
      // argument (cancel_plan records the operator from it) — never the
      // model's own claims.
      expect(mockExecuteTool).toHaveBeenCalledWith('query_customers', { search: 'Jeff' }, expect.any(Object));
    });
  });

  test('/confirm-action rejects a non-tech stored action for a technician', async () => {
    mockClaimForConfirm.mockResolvedValue({ action: { id: 'pa-1', tool_name: 'query_customers', params: {} } });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: 'pa-1' }),
      });
      expect(res.status).toBe(403);
      expect(mockExecuteTool).not.toHaveBeenCalled();
    });
  });
});

// Proposal-time identity pinning: name→row resolution happens when the card
// is BUILT, not when it is confirmed — the operator approves a pinned id, and
// /confirm-action executes exactly what the card showed. bulk_update_leads
// additionally pins the previewed id set and forces dry_run:false into the
// stored params (its executor defaults dry_run TRUE, so a confirmed card used
// to run as a dry run and report success — a silent no-op).
describe('proposal-time identity pinning (name-match fixes)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_IB_UI_CONFIRM = 'true';
    mockCreatePendingAction.mockImplementation(async ({ toolName, summary }) => ({
      id: PENDING_ID, tool_name: toolName, summary, expires_at: new Date(Date.now() + 600000).toISOString(),
    }));
  });

  afterAll(() => {
    delete process.env.GATE_IB_UI_CONFIRM;
  });

  test('send_sms by partial name: resolved BEFORE storing — pinned customer_id in stored params, identity on the card', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'cust-9', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'send_sms', input: { customer_name: 'Alpha', message: 'hi', message_type: 'manual' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'text Alpha', context: 'comms' });
      expect(mockResolveCommsCustomer).toHaveBeenCalledWith({ customer_name: 'Alpha' });

      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.customer_id).toBe('cust-9');
      expect(stored.params.customer_name).toBe('Testa Alpha');
      // The APPROVED phone is pinned too, and execution must verify the
      // record still carries it (phone-drift refusal in sendSms).
      expect(stored.params.phone).toBe('+19415551234');
      expect(stored.params._require_phone_match).toBe(true);

      expect(body.pendingActions).toHaveLength(1);
      expect(body.pendingActions[0].params.recipient).toBe('Testa Alpha (…1234)');
    });
  });

  test('send_sms to a number the send path will refuse: no card, the tool refusal goes back to the model (opt-out at the proposal)', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'cust-9', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockSendSmsProposalRefusal.mockResolvedValueOnce({
      success: false, error: 'Recipient has opted out of SMS (sms_enabled=false on notification_prefs)', blocked: true, code: 'SMS_OPTED_OUT',
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'send_sms', input: { customer_id: 'cust-9', message: 'hi', message_type: 'manual' } }],
      [{ type: 'text', text: 'They have opted out of texts.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'text Alpha', context: 'comms' });
      // The refusal is asked with the pinned params, after the recipient pin.
      expect(mockSendSmsProposalRefusal).toHaveBeenCalledWith(expect.objectContaining({ customer_id: 'cust-9', phone: '+19415551234', message: 'hi' }));
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);

      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult).toMatchObject({ blocked: true, code: 'SMS_OPTED_OUT' });
      expect(toolResult.error).toMatch(/opted out of SMS/);
    });
  });

  test.each([
    ['opted-out', { success: false, error: 'Recipient has opted out of SMS (sms_enabled=false on notification_prefs)', blocked: true, code: 'SMS_OPTED_OUT' }],
  ])('send_sms to a direct %s number with no customer: the proposal refusal still runs, no card', async (_label, refusal) => {
    mockSendSmsProposalRefusal.mockResolvedValueOnce(refusal);
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'send_sms', input: { phone: '+19415550123', message: 'hi', message_type: 'manual' } }],
      [{ type: 'text', text: 'That number cannot be texted right now.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'text 941-555-0123', context: 'comms' });
      expect(mockResolveCommsCustomer).not.toHaveBeenCalled();
      expect(mockSendSmsProposalRefusal).toHaveBeenCalledWith(expect.objectContaining({ phone: '+19415550123', message: 'hi' }));
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);

      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult).toMatchObject({ blocked: true, code: refusal.code });
    });
  });

  test('send_email_reply with a portal link in the body: no card, the refusal goes back to the model; a clean body still gets its card', async () => {
    mockSendEmailReplyProposalRefusal.mockResolvedValueOnce({
      success: false, error: 'An email reply cannot carry a portal link', blocked: true, code: 'customer_link_composer_only',
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'send_email_reply', input: { email_id: 'synthetic-email', body: 'Receipt: portal.wavespestcontrol.com/receipt/AbCdEfGhIjKlMnOpQrSt' } }],
      [{ type: 'text', text: 'I cannot put a portal link in an email.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'email them the receipt', context: 'comms' });
      expect(mockSendEmailReplyProposalRefusal).toHaveBeenCalledWith(expect.objectContaining({ email_id: 'synthetic-email', body: expect.stringContaining('/receipt/') }));
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);

      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult).toMatchObject({ blocked: true, code: 'customer_link_composer_only' });
    });
  });

  test('reply_via_sms with a customer link the send would refuse: no card, nothing pinned, the refusal goes back to the model', async () => {
    mockReplyViaSmsProposalRefusal.mockResolvedValueOnce({
      success: false, error: 'This text carries a customer link the Communications composer must send', blocked: true, code: 'customer_link_composer_only',
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'reply_via_sms', input: { customer_name: 'Alpha', message: 'Prep: portal.wavespestcontrol.com/prep/abc' } }],
      [{ type: 'text', text: 'That link has to go from the composer.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'text Alpha the prep guide', context: 'comms' });
      // Asked with the proposal's own params, before the recipient is resolved and pinned.
      expect(mockReplyViaSmsProposalRefusal).toHaveBeenCalledWith(expect.objectContaining({ customer_name: 'Alpha', message: expect.stringContaining('/prep/') }));
      expect(mockResolveCommsCustomer).not.toHaveBeenCalled();
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);

      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult).toMatchObject({ blocked: true, code: 'customer_link_composer_only' });
    });
  });

  test('create_appointment by tech name: pinned technician_id in stored params, tech NAME on the card', async () => {
    mockResolveTechnician.mockResolvedValue({ id: 'tech-uuid-9', name: 'Testd Tech' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Quarterly Pest Control Service', technician_name: 'testd' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book it with testd', context: 'schedule' });
      expect(mockResolveTechnician).toHaveBeenCalledWith('testd');

      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.technician_id).toBe('tech-uuid-9');
      expect(stored.params.technician_name).toBe('Testd Tech');

      expect(body.pendingActions).toHaveLength(1);
      // The card names the tech; the opaque uuid stays off the display.
      expect(body.pendingActions[0].params.technician).toBe('Testd Tech');
      expect(body.pendingActions[0].params.technician_id).toBeUndefined();
    });
  });

  test('create_appointment by model-supplied technician_id: resolved + canonicalized — the card names the tech, never an opaque uuid', async () => {
    mockResolveTechnicianById.mockResolvedValue({ id: 'tech-uuid-9', name: 'Testd Tech' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Quarterly Pest Control Service', technician_id: 'tech-uuid-9' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book it', context: 'schedule' });
      expect(mockResolveTechnicianById).toHaveBeenCalledWith('tech-uuid-9');

      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.technician_id).toBe('tech-uuid-9');
      expect(stored.params.technician_name).toBe('Testd Tech');
      // The summary is built from the CURATED display params: it names the
      // tech and never carries the opaque uuid.
      expect(stored.summary).toContain('Testd Tech');
      expect(stored.summary).not.toContain('tech-uuid-9');

      expect(body.pendingActions).toHaveLength(1);
      expect(body.pendingActions[0].params.technician).toBe('Testd Tech');
      expect(body.pendingActions[0].params.technician_id).toBeUndefined();
    });
  });

  test('create_appointment with an unknown/inactive technician_id: proposal fails, nothing stored', async () => {
    mockResolveTechnicianById.mockResolvedValue(undefined);
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Quarterly Pest Control Service', technician_id: 'tech-uuid-gone' } }],
      [{ type: 'text', text: 'No match.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book it', context: 'schedule' });
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);
    });
  });

  test('create_appointment with a 2:30 PM start: the window refusal and its code reach the model, no pending action (W5-dev-03)', async () => {
    mockIbBookingProposal.mockResolvedValueOnce({ error: 'Visits start on the hour. Use 2:00 PM or 3:00 PM.', code: 'window_not_on_the_hour' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Quarterly Pest Control Service', time_window: '2:30 PM' } }],
      [{ type: 'text', text: 'Visits start on the hour.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book it at 2:30', context: 'schedule' });
      expect(mockIbBookingProposal).toHaveBeenCalledWith('c1', 'Quarterly Pest Control Service', undefined, undefined, '2:30 PM', undefined);
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);
      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult).toMatchObject({ error: 'Visits start on the hour. Use 2:00 PM or 3:00 PM.', code: 'window_not_on_the_hour' });
    });
  });

  test('create_appointment ambiguous tech name: no pending action, ambiguity error to the model', async () => {
    mockResolveTechnician.mockResolvedValue({
      error: 'Multiple technicians match that name. Ask the operator which one, then retry with technician_id.',
      ambiguous: true,
      candidates: [{ id: 't1', name: 'Testd A' }, { id: 't2', name: 'Testd B' }],
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Quarterly Pest Control Service', technician_name: 'testd' } }],
      [{ type: 'text', text: 'Which one?' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book it with testd', context: 'schedule' });
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);

      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult.ambiguous).toBe(true);
      expect(toolResult.candidates).toHaveLength(2);
    });
  });

  test('create_appointment for a customer whose billing needs a visit price: no card, the ask goes back to the model (ADMIN-BUG-R12)', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({ error: 'This visit needs a price: "Termite Liquid Treatment Service" has no catalog price, and nothing in this customer\'s billing would invoice it. Ask the user for the visit price and propose the booking again with price. Nothing was booked.' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Termite Liquid Treatment Service' } }],
      [{ type: 'text', text: 'What price should I use?' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book a termite liquid treatment', context: 'schedule' });
      expect(mockIbBookingProposal).toHaveBeenCalledWith('c1', 'Termite Liquid Treatment Service', undefined, undefined, undefined, undefined);
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);

      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult.error).toMatch(/needs a price/);
      expect(toolResult.error).not.toMatch(/Schedule screen/);
    });
  });

  test('create_appointment whose price or billing cannot be read: the proposal fails closed, no card', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockRejectedValueOnce(new Error('connection terminated'));
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Quarterly Pest Control Service' } }],
      [{ type: 'text', text: 'Could not verify.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book it', context: 'schedule' });
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);

      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult.error).toMatch(/Could not work out this visit's price/);
    });
  });

  test('create_appointment on a re-service: the reason reaches the proposal check, and the card and the stored params carry it as it will be saved', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({ price: null, source: null, serviceId: 'svc-prs', serviceName: 'Pest Control Re-Service', customerRequest: 'ants back in the kitchen' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Pest Control Re-Service', customer_request: '  ants back in the kitchen  ' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book a re-service, ants back in the kitchen', context: 'schedule' });
      expect(mockIbBookingProposal).toHaveBeenCalledWith('c1', 'Pest Control Re-Service', undefined, '  ants back in the kitchen  ', undefined, undefined);
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.customer_request).toBe('ants back in the kitchen');
      expect(body.pendingActions).toHaveLength(1);
      expect(body.pendingActions[0].params.customer_request).toBe('ants back in the kitchen');
    });
  });

  test('create_appointment with a blank reason: the empty value never reaches the stored params or the card', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({ price: null, source: null, serviceId: 'svc-prs', serviceName: 'Pest Control Re-Service', customerRequest: null });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Pest Control Re-Service', customer_request: '   ' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book a re-service', context: 'schedule' });
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params).not.toHaveProperty('customer_request');
      expect(body.pendingActions[0].params).not.toHaveProperty('customer_request');
    });
  });

  test('create_appointment with a catalog price: the price and catalog link are pinned server-side and the card shows the price (owner 2026-09-27)', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({ price: 250, source: 'catalog', serviceId: 'svc-otp', serviceName: 'One-Time Pest Control Service' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'One-Time Pest Control Service' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book a one-time pest visit', context: 'schedule' });
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params._booking_price).toBe(250);
      expect(stored.params._booking_service_id).toBe('svc-otp');

      expect(body.pendingActions).toHaveLength(1);
      expect(body.pendingActions[0].params.price).toBe('$250.00 (catalog price, One-Time Pest Control Service) — invoiced when the visit is completed');
      // The summary is built from the same curated display params.
      expect(stored.summary).toContain('$250.00');
      // The pins are execution guards, never disclosures: the card payload,
      // the summary and the contract all drop `_`-prefixed keys.
      expect(Object.keys(body.pendingActions[0].params).filter((k) => k.startsWith('_'))).toEqual([]);
      expect(stored.summary).not.toMatch(/_booking|svc-otp/);
      expect(JSON.stringify(body.pendingActions[0].contract)).not.toMatch(/_booking|svc-otp/);
    });
  });

  test('create_appointment at a named property: the card shows its address, the stamp is pinned server-side, a model-supplied pin never survives', async () => {
    const stamp = { property_id: 'prop-rental', service_address_line1: '12 Sample Ct', service_address_line2: '', service_address_city: 'Bradenton', service_address_state: 'FL', service_address_zip: '34202', lat: null, lng: null };
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({ price: 250, source: 'catalog', serviceId: 'svc-otp', serviceName: 'One-Time Pest Control Service' });
    mockIbBookingPropertyProposal.mockResolvedValueOnce({ stamp });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'One-Time Pest Control Service', property_id: 'prop-rental', _booking_property: { property_id: 'forged' } } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book a one-time pest visit at the rental', context: 'schedule' });
      expect(mockIbBookingPropertyProposal).toHaveBeenCalledWith('c1', 'prop-rental');
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.property_id).toBe('prop-rental');
      expect(stored.params._booking_property).toEqual(stamp);
      expect(body.pendingActions[0].params.address).toBe('12 Sample Ct, Bradenton');
      expect(body.pendingActions[0].params).not.toHaveProperty('property_id');
    });
  });

  test('create_appointment for a customer with several properties and none named: the model is asked which one, and no card is made', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({ price: 250, source: 'catalog', serviceId: 'svc-otp', serviceName: 'One-Time Pest Control Service' });
    mockIbBookingPropertyProposal.mockResolvedValueOnce({ error: 'This customer has 2 active properties.', code: 'property_choice_required', properties: [] });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'One-Time Pest Control Service' } }],
      [{ type: 'text', text: 'Which property?' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book a one-time pest visit', context: 'schedule' });
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions || []).toHaveLength(0);
    });
  });

  test('create_appointment with a stated price: the price reaches the pricing check, shows as stated, and a model-supplied pin never survives', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({ price: 180, source: 'stated', serviceId: null, serviceName: null });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Flea Control Service', price: 180, _booking_price: 1, _booking_service_id: 'svc-forged' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book flea control for $180', context: 'schedule' });
      expect(mockIbBookingProposal).toHaveBeenCalledWith('c1', 'Flea Control Service', 180, undefined, undefined, undefined);
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params._booking_price).toBe(180);
      expect(stored.params._booking_service_id).toBeNull();

      expect(body.pendingActions).toHaveLength(1);
      expect(body.pendingActions[0].params.price).toBe('$180.00 (price you gave) — invoiced when the visit is completed');
    });
  });

  test('create_appointment for a WDO inspection with no stated price: the card names the table price for the home, what it read and the office note (owner 2026-11-27)', async () => {
    const PROPERTY = '7a1d2e90-4c5b-4d0e-8b21-9e0f3a6c5d77';
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({
      price: 150, source: 'wdo_table', serviceId: 'svc-wdo', serviceName: 'WDO Inspection Service',
      priceBasis: 'no home size on record, construction not verified', priceNote: 'No home size on record: priced as 2,000 sq ft.',
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'WDO Inspection Service', property_id: PROPERTY } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book a WDO inspection', context: 'schedule' });
      // The property the call names is the home the table price is read at.
      expect(mockIbBookingProposal).toHaveBeenCalledWith('c1', 'WDO Inspection Service', undefined, undefined, undefined, PROPERTY);
      expect(body.pendingActions).toHaveLength(1);
      expect(body.pendingActions[0].params.price).toBe('$150.00 (table price by home size and construction: no home size on record, construction not verified) — invoiced when the visit is completed. No home size on record: priced as 2,000 sq ft.');
    });
  });

  test('create_appointment with a close service name: the card and the stored call carry the exact catalog name the proposal resolved', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({
      price: 125, source: 'stated', serviceId: 'svc-slab', serviceName: 'Slab Pre-Treat Termite Service', bookedServiceType: 'Slab Pre-Treat Termite Service',
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'a pre-slab termite treatment', price: 125 } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book a pre-slab termite treatment for $125', context: 'schedule' });
      expect(mockIbBookingProposal).toHaveBeenCalledWith('c1', 'a pre-slab termite treatment', 125, undefined, undefined, undefined);
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.service_type).toBe('Slab Pre-Treat Termite Service');
      expect(stored.params._booking_service_id).toBe('svc-slab');
      expect(body.pendingActions[0].params.service).toBe('Slab Pre-Treat Termite Service');
    });
  });

  test('create_appointment for a member\'s one-off: the card names the member discount and the list price it came off (owner 2026-09-27)', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingProposal.mockResolvedValueOnce({
      price: 212.5, source: 'catalog', serviceId: 'svc-otp', serviceName: 'One-Time Pest Control Service',
      listPrice: 250, discountName: 'WaveGuard Member Discount', discountPercent: 15,
      discountId: 'disc-member', discountType: 'percentage', discountAmount: 15,
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'One-Time Pest Control Service', time_window: '9:00 AM' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book a one-time pest visit at 9', context: 'schedule' });
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params._booking_price).toBe(212.5);
      // The discount's own identity/terms are pinned alongside the net
      // price (Codex r2 on #5093, P1) — the executor compares these at
      // commit, refusing on drift the same way it already does for price.
      expect(stored.params._booking_list_price).toBe(250);
      expect(stored.params._booking_discount_id).toBe('disc-member');
      // The discount's NAME rides the pin too (Codex r3 on #5093, P2): id/
      // type/amount alone miss a preset renamed between this proposal and
      // the commit — the executor's fingerprint compares the name as well.
      expect(stored.params._booking_discount_name).toBe('WaveGuard Member Discount');
      expect(stored.params._booking_discount_type).toBe('percentage');
      expect(stored.params._booking_discount_amount).toBe(15);
      expect(body.pendingActions[0].params.price).toBe('$212.50 (catalog price $250.00 less 15% WaveGuard Member Discount) — invoiced when the visit is completed');
      // The pins are execution guards, never disclosures.
      expect(Object.keys(body.pendingActions[0].params).filter((k) => k.startsWith('_'))).toEqual([]);
      // A timed booking texts its confirmation — the contract says so.
      const labels = (body.pendingActions[0].contract?.effects || []).map((e) => e.label);
      expect(labels).toContain('Booking confirmation goes out by text or email, per their settings.');
      expect(labels).toContain('Texts after 8 PM wait until 8 AM; an email goes right away.');
      // Plain field names with a capital, the customer by name (no raw id).
      expect(labels).toContain('Service: One-Time Pest Control Service');
      expect(labels).toContain('When: Monday, Jan 5, 9:00 AM');
      expect(labels).toContain('Booked for: Testa Alpha');
      expect(labels.some((l) => /customer id|scheduled date|service type|time window/i.test(l))).toBe(false);
    });
  });

  test('create_appointment pins whether the time already overlaps another visit (owner 2026-10-05); a model-supplied pin never survives', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingOverlapProposal.mockResolvedValueOnce(false);
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Pest Control', time_window: '10:00 AM', _booking_overlap: true } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book pest at 10', context: 'schedule' });
      expect(mockIbBookingOverlapProposal).toHaveBeenCalledWith('2099-01-05', '10:00 AM', null);
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params._booking_overlap).toBe(false);
      const labels = (body.pendingActions[0].contract?.effects || []).map((e) => e.label);
      expect(labels.some((l) => /already overlaps this time/.test(l))).toBe(false);
      expect(Object.keys(body.pendingActions[0].params).filter((k) => k.startsWith('_'))).toEqual([]);
    });
  });

  test('create_appointment with a technician: the overlap pin and the card line probe with that pinned technician (the confirm probes with the same one)', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockResolveTechnician.mockResolvedValue({ id: 'tech-uuid-9', name: 'Testd Tech' });
    mockIbBookingOverlapProposal.mockResolvedValueOnce(true);
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Pest Control', time_window: '10:00 AM', technician_name: 'testd' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'book pest at 10 with testd', context: 'schedule' });
      expect(mockIbBookingOverlapProposal).toHaveBeenCalledWith('2099-01-05', '10:00 AM', 'tech-uuid-9');
      expect(mockIbBookingOverlapWho).toHaveBeenCalledWith('2099-01-05', '10:00 AM', 'tech-uuid-9');
      expect(mockCreatePendingAction.mock.calls[0][0].params.technician_id).toBe('tech-uuid-9');
    });
  });

  test('create_appointment on a time another visit already holds: the pin is true and the fresh card says so', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingOverlapProposal.mockResolvedValueOnce(true);
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Pest Control', time_window: '10:00 AM' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book pest at 10', context: 'schedule' });
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params._booking_overlap).toBe(true);
      const labels = (body.pendingActions[0].contract?.effects || []).map((e) => e.label);
      expect(labels).toContain('Another visit is at this time. Both stay on the calendar.');
    });
  });

  test('create_appointment on a taken time names the visit that holds it; the _booking_overlap pin stays a plain boolean', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingOverlapProposal.mockResolvedValueOnce(true);
    mockIbBookingOverlapWho.mockResolvedValueOnce([{ id: 'visit-beta', customer: 'Testa Beta', service: 'Lawn Care', window: '10:00 AM-11:00 AM', fact: 'visit-beta|Testa Beta|Lawn Care|2099-01-05|10:00 AM-11:00 AM' }]);
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Pest Control', time_window: '10:00 AM', _booking_overlap_facts: ['forged'] } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book pest at 10', context: 'schedule' });
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params._booking_overlap).toBe(true);
      // What the card shows about the visit is pinned; a model-supplied pin never survives.
      expect(stored.params._booking_overlap_facts).toEqual(['visit-beta|Testa Beta|Lawn Care|2099-01-05|10:00 AM-11:00 AM']);
      expect(Object.keys(body.pendingActions[0].params).filter((k) => k.startsWith('_'))).toEqual([]);
      const labels = (body.pendingActions[0].contract?.effects || []).map((e) => e.label);
      expect(labels).toContain('Another visit is at this time: Testa Beta, Lawn Care, 10:00 AM-11:00 AM. Both stay on the calendar.');
    });
  });

  describe('create_appointment price read-back (owner 2026-10-06): price_confirmed is verified by the server', () => {
    const READ_BACK_TEXT = 'You gave $60.33, but the catalog price is $61.33. Ask the user which price to use. If they confirm $60.33, propose again with price_confirmed: true. Nothing was booked.';
    const proposal = (price) => ({ price, source: 'stated', serviceId: 'svc-lawn', serviceName: 'Monthly Lawn Care Service', catalogPrice: 61.33 });
    const call = (id, extra = {}) => ({ type: 'tool_use', id, name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Monthly Lawn Care Service', price: 60.33, ...extra } });
    const toolResultAt = (n) => JSON.parse(mockMessagesCreate.mock.calls[n][0].messages.slice(-1)[0].content[0].content);
    const nextRequest = () => new Promise((resolve) => setTimeout(resolve, 5));
    beforeEach(() => {
      require('../services/intelligence-bar/price-read-back')._resetForTests();
      mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
      mockIbBookingProposal.mockImplementation(async (_c, _s, stated) => proposal(stated ?? 60.33));
    });
    afterEach(() => {
      mockIbBookingProposal.mockReset();
      mockIbBookingProposal.mockImplementation(async () => ({ price: null, source: null, serviceId: null, serviceName: null }));
    });

    test('a first call with price_confirmed is still refused: the model cannot skip the question', async () => {
      scriptModelTurns([[call('tu_1', { price_confirmed: true })], [{ type: 'text', text: 'Which price?' }]]);
      await withServer(async (baseUrl) => {
        const { body } = await postQuery(baseUrl, { prompt: 'book lawn at 60.33', context: 'schedule' });
        expect(body.pendingActions).toEqual([]);
        expect(mockCreatePendingAction).not.toHaveBeenCalled();
        expect(toolResultAt(1)).toEqual({ error: READ_BACK_TEXT, code: 'price_read_back' });
      });
    });

    test('a retry with price_confirmed in the SAME request is still refused', async () => {
      scriptModelTurns([[call('tu_1')], [call('tu_2', { price_confirmed: true })], [{ type: 'text', text: 'Which price?' }]]);
      await withServer(async (baseUrl) => {
        const { body } = await postQuery(baseUrl, { prompt: 'book lawn at 60.33', context: 'schedule' });
        expect(body.pendingActions).toEqual([]);
        expect(mockCreatePendingAction).not.toHaveBeenCalled();
        expect(toolResultAt(1).code).toBe('price_read_back');
        expect(toolResultAt(2).code).toBe('price_read_back');
      });
    });

    test('the NEXT request confirms: the card shows both prices; the flag is never stored, shown or pinned', async () => {
      scriptModelTurns([[call('tu_1')], [{ type: 'text', text: 'Which price?' }]]);
      await withServer(async (baseUrl) => {
        await postQuery(baseUrl, { prompt: 'book lawn at 60.33', context: 'schedule' });
        expect(mockCreatePendingAction).not.toHaveBeenCalled();
      });
      await nextRequest();
      scriptModelTurns([[call('tu_2', { price_confirmed: true })], [{ type: 'text', text: 'Proposed.' }]]);
      await withServer(async (baseUrl) => {
        const { body } = await postQuery(baseUrl, { prompt: 'yes, 60.33', context: 'schedule' });
        expect(body.pendingActions[0].params.price).toBe('$60.33 (price you gave) — catalog price is $61.33. Invoiced when the visit is completed');
        const stored = mockCreatePendingAction.mock.calls[0][0];
        expect(stored.params._booking_price).toBe(60.33);
        expect(stored.params.price_confirmed).toBeUndefined();
        expect(body.pendingActions[0].params.price_confirmed).toBeUndefined();
        expect(JSON.stringify(body.pendingActions[0].contract)).not.toMatch(/price confirmed/i);
      });
    });

    test('a confirmation for a DIFFERENT price is refused and asks again', async () => {
      scriptModelTurns([[call('tu_1')], [{ type: 'text', text: 'Which price?' }]]);
      await withServer(async (baseUrl) => { await postQuery(baseUrl, { prompt: 'book lawn at 60.33', context: 'schedule' }); });
      await nextRequest();
      mockMessagesCreate.mockClear();
      scriptModelTurns([[call('tu_2', { price: 55, price_confirmed: true })], [{ type: 'text', text: 'Which price?' }]]);
      await withServer(async (baseUrl) => {
        const { body } = await postQuery(baseUrl, { prompt: 'make it 55', context: 'schedule' });
        expect(body.pendingActions).toEqual([]);
        expect(mockCreatePendingAction).not.toHaveBeenCalled();
        expect(toolResultAt(1).code).toBe('price_read_back');
        expect(toolResultAt(1).error).toMatch(/^You gave \$55\.00, but the catalog price is \$61\.33\./);
      });
    });
  });

  test('model-supplied when/service/technician/price fields cannot change the booking card (any case)', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockResolveTechnician.mockResolvedValue({ id: 'tech-1', name: 'Testa Tech' });
    mockIbBookingProposal.mockResolvedValueOnce({ price: 90, source: 'catalog', serviceId: 'svc-lawn', serviceName: 'Monthly Lawn Care Service' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: {
        customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Monthly Lawn Care Service', technician_name: 'Testa Tech',
        when: 'Friday, never', Service: 'Free Service', technician: 'Someone Else', Technician: 'Another', PRICE: '$1.00',
      } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);
    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book lawn', context: 'schedule' });
      const card = body.pendingActions[0].params;
      expect(card.when).toBe('Monday, Jan 5');
      expect(card.service).toBe('Monthly Lawn Care Service');
      expect(card.technician).toBe('Testa Tech');
      expect(card.price).toBe('$90.00 (catalog price, Monthly Lawn Care Service) — invoiced when the visit is completed');
      expect(card.Service).toBeUndefined();
      expect(card.PRICE).toBeUndefined();
      expect(card.Technician).toBeUndefined();
      const labels = (body.pendingActions[0].contract?.effects || []).map((e) => e.label);
      expect(labels.some((l) => /never|Free Service|Someone Else|Another|\$1\.00/.test(l))).toBe(false);
    });
  });

  test('create_appointment price read-back: an equal catalog price or no catalog price goes straight to a card', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    for (const catalogPrice of [null, undefined]) {
      mockCreatePendingAction.mockClear();
      mockIbBookingProposal.mockResolvedValueOnce({ price: 61.33, source: 'stated', serviceId: 'svc-lawn', serviceName: 'Monthly Lawn Care Service', catalogPrice });
      scriptModelTurns([
        [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Monthly Lawn Care Service', price: 61.33 } }],
        [{ type: 'text', text: 'Proposed.' }],
      ]);
      await withServer(async (baseUrl) => {
        const { body } = await postQuery(baseUrl, { prompt: 'book lawn at 61.33', context: 'schedule' });
        expect(body.pendingActions).toHaveLength(1);
        expect(body.pendingActions[0].params.price).toBe('$61.33 (price you gave) — invoiced when the visit is completed');
      });
    }
  });

  test('create_appointment with no timed window: no overlap pin, and a model-supplied one is dropped', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Pest Control', _booking_overlap: false } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'book pest', context: 'schedule' });
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params).not.toHaveProperty('_booking_overlap');
    });
  });

  test('create_appointment: an unreadable schedule pins nothing and still shows a normal card (a staff save never blocks)', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    mockIbBookingOverlapProposal.mockRejectedValueOnce(new Error('connection terminated'));
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Pest Control', time_window: '10:00 AM', _booking_overlap: false } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book pest at 10', context: 'schedule' });
      expect(mockCreatePendingAction).toHaveBeenCalledTimes(1);
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params).not.toHaveProperty('_booking_overlap');
      expect(body.pendingActions).toHaveLength(1);
      const labels = (body.pendingActions[0].contract?.effects || []).map((e) => e.label);
      expect(labels.some((l) => /already overlaps this time/.test(l))).toBe(false);
    });
  });

  test('create_appointment with no price for a dues-billed member: the card says so', async () => {
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Testa', last_name: 'Alpha', phone: '+19415551234' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'create_appointment', input: { customer_id: 'c1', scheduled_date: '2099-01-05', service_type: 'Quarterly Pest Control Service' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'book their quarterly visit', context: 'schedule' });
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params._booking_price).toBeNull();
      expect(body.pendingActions[0].params.price).toMatch(/^none on the visit/);
    });
  });

  test('send_sms ambiguous name: no pending action is created, the ambiguity error goes back to the model', async () => {
    mockResolveCommsCustomer.mockResolvedValue({
      error: 'Multiple customers match "Alpha". Ask the operator which one, then retry with customer_id.',
      ambiguous: true,
      candidates: [
        { id: 'c1', name: 'Testa Alpha', phone_last4: '1111' },
        { id: 'c2', name: 'Testb Alpha', phone_last4: '2222' },
      ],
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'send_sms', input: { customer_name: 'Alpha', message: 'hi' } }],
      [{ type: 'text', text: 'Which one?' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'text Alpha', context: 'comms' });
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);

      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult.ambiguous).toBe(true);
      expect(toolResult.candidates).toHaveLength(2);
    });
  });

  test('update_lead_status by name pins lead_id at proposal', async () => {
    mockResolveLeadForUpdate.mockResolvedValue({ id: 'lead-3', first_name: 'Testc', last_name: 'Beta', status: 'contacted' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'update_lead_status', input: { lead_name: 'Beta', new_status: 'lost', lost_reason: 'competitor' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'mark Beta lost', context: 'leads' });
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.lead_id).toBe('lead-3');
      expect(stored.params.lead_name).toBe('Testc Beta');
      // The approved transition's starting status is pinned — execution
      // refuses if the lead moved inside the pending window.
      expect(stored.params._expected_status).toBe('contacted');
      expect(body.pendingActions[0].params.lead).toBe('Testc Beta — contacted → lost');
    });
  });

  test('bulk_update_leads: dry-run runs at proposal, stored params carry dry_run:false + the pinned id set', async () => {
    mockPreviewBulkLeadUpdate.mockResolvedValue({
      all_names: ['lead a', 'lead b', 'lead c'].slice(0, 3), dry_run: true,
      matches: 3,
      matched_ids: ['l1', 'l2', 'l3'],
      preview: [{ name: 'Testa A' }, { name: 'Testb B' }],
      action: 'Would move 3 leads from "unresponsive" to "lost"',
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'bulk_update_leads', input: { current_status: 'unresponsive', new_status: 'lost' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'close them out', context: 'leads' });
      const stored = mockCreatePendingAction.mock.calls[0][0];
      expect(stored.params.dry_run).toBe(false);
      expect(stored.params.lead_ids).toEqual(['l1', 'l2', 'l3']);
      expect(body.pendingActions[0].params.leads_to_update).toBe(3);
    });
  });

  test('bulk_update_leads with zero matches proposes nothing', async () => {
    mockPreviewBulkLeadUpdate.mockResolvedValue({ all_names: ['lead a', 'lead b', 'lead c'].slice(0, 3), dry_run: true, matches: 0, matched_ids: [], preview: [] });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'bulk_update_leads', input: { current_status: 'unresponsive', new_status: 'lost' } }],
      [{ type: 'text', text: 'Nothing to do.' }],
    ]);

    await withServer(async (baseUrl) => {
      const { body } = await postQuery(baseUrl, { prompt: 'close them out', context: 'leads' });
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(body.pendingActions).toEqual([]);
    });
  });

  test('confirmed bulk_update_leads executes the STORED pinned set (dry_run:false rides the stored params)', async () => {
    mockClaimForConfirm.mockResolvedValue({
      action: {
        id: PENDING_ID,
        tool_name: 'bulk_update_leads',
        params: { current_status: 'unresponsive', new_status: 'lost', dry_run: false, lead_ids: ['l1', 'l2'] },
      },
    });
    // W0B set recheck: every pinned lead must still match at Confirm.
    mockPreviewBulkLeadUpdate.mockResolvedValue({ matched_ids: ['l1', 'l2'] });
    mockExecuteTool.mockResolvedValue({ success: true, updated: 2 });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/intelligence-bar/confirm-action`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: PENDING_ID }),
      });
      expect(res.status).toBe(200);
      const [toolName, params] = mockExecuteTool.mock.calls[0];
      expect(toolName).toBe('bulk_update_leads');
      expect(params.dry_run).toBe(false);
      expect(params._approved_lead_ids).toEqual(['l1', 'l2']);
    });
  });
});


// Owner 2026-10-06: a monthly-rate edit names the service that changes and the
// card shows the whole bill (rate-change.js has the rules; this is the wiring).
describe('update_customer monthly-rate proposals', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_IB_UI_CONFIRM = 'true';
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Jeff', last_name: 'V' });
    mockCreatePendingAction.mockResolvedValue({
      id: PENDING_ID, tool_name: 'update_customer', summary: 'update_customer', expires_at: new Date(Date.now() + 600000).toISOString(),
    });
  });
  afterEach(() => { delete process.env.GATE_IB_UI_CONFIRM; });

  test('a refused rate edit makes no card', async () => {
    mockRateChangeProposal.mockResolvedValueOnce({ error: 'monthly_rate is this customer\'s whole monthly bill', code: 'rate_family_required' });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input: { customer_id: 'c1', updates: { monthly_rate: 60.33 } } }],
      [{ type: 'text', text: 'Which service?' }],
    ]);
    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'set her rate', context: 'customers' });
      expect(mockRateChangeProposal).toHaveBeenCalledWith('c1', 60.33, undefined);
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
    });
  });

  test('a split rate edit pins the line and the ledger, drops rate_service, and lists the bill on the card', async () => {
    mockRateChangeProposal.mockResolvedValueOnce({
      family: 'lawn_care',
      pin: '41.33|pest_control=41.33',
      display: {
        billing_mode: 'monthly_membership', replaces_whole_bill: false,
        lines: [{ label: 'Pest control', before: 41.33, after: 41.33 }, { label: 'Lawn care', before: 0, after: 61.33 }],
        total_before: 41.33, total_after: 102.66,
      },
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input: { customer_id: 'c1', updates: { monthly_rate: 102.66 }, rate_service: 'lawn' } }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);
    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'add lawn', context: 'customers' });
      expect(mockRateChangeProposal).toHaveBeenCalledWith('c1', 102.66, 'lawn');
      expect(mockCreatePendingAction).toHaveBeenCalledTimes(1);
      const { params, contract } = mockCreatePendingAction.mock.calls[0][0];
      expect(params).toMatchObject({ _rate_family: 'lawn_care', _rate_ledger_pin: '41.33|pest_control=41.33' });
      expect(params).not.toHaveProperty('rate_service');
      const labels = contract.effects.map((e) => e.label);
      expect(labels).toContain('Lawn care: $0.00 → $61.33 a month');
      expect(labels).toContain('Monthly bill total: $41.33 → $102.66');
    });
  });

  // Tier-upgrade email (owner 2026-10-08, GATE_IB_TIER_UPGRADE_EMAIL): the
  // card names the email before Confirm and the decision is a server pin.
  describe('tier-upgrade email on an update_customer card', () => {
    const RATE = {
      family: 'whole_bill',
      pin: '100.00|pest_control=100.00',
      display: {
        billing_mode: 'monthly_membership', replaces_whole_bill: true,
        lines: [{ label: 'Pest control', before: 100, after: 90 }],
        total_before: 100, total_after: 90,
      },
    };
    const NO_NOTICE = 'No price-change notice is sent to the customer';
    const EMAIL_LINE = "Emails Taylor the Silver upgrade notice after the update is saved (plan moved up from Bronze, with the new monthly rate). Attempted, not guaranteed: it does not go if their email is turned off or the send fails, and the customer's interaction history records the result";
    const propose = async (input) => {
      scriptModelTurns([
        [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input }],
        [{ type: 'text', text: 'Proposed.' }],
      ]);
      let response;
      await withServer(async (baseUrl) => {
        response = await postQuery(baseUrl, { prompt: 'move her up to Silver at $90', context: 'customers' });
      });
      return response;
    };
    const UPGRADE = { customer_id: 'c1', updates: { waveguard_tier: 'Silver', monthly_rate: 90 }, rate_service: 'whole_bill' };

    test('promised: the pin is stored, the card shows the email line in place of the no-notice line, and the model is told', async () => {
      mockRateChangeProposal.mockResolvedValueOnce(RATE);
      mockTierEmailProposal.mockResolvedValueOnce({
        pin: { from: 'bronze', to: 'silver' },
        display: { first_name: 'Taylor', from_tier: 'Bronze', to_tier: 'Silver', note: 'After Confirm, the customer is emailed.' },
      });
      const { body } = await propose(UPGRADE);
      expect(mockTierEmailProposal).toHaveBeenCalledWith('c1', { waveguard_tier: 'Silver', monthly_rate: 90 });
      const { params, contract } = mockCreatePendingAction.mock.calls[0][0];
      expect(params._tier_upgrade_email).toEqual({ from: 'bronze', to: 'silver' });
      expect(contract.effects).toContainEqual({ kind: 'comms', label: EMAIL_LINE });
      expect(contract.effects.map((e) => e.label)).not.toContain(NO_NOTICE);
      expect(contract.notifies_customer).toBe(true);
      // An email cannot be taken back.
      expect(contract.irreversible).toBe(true);
      // The pin is a server guard: never among the card's listed params.
      expect(JSON.stringify(body.pendingActions[0].params)).not.toContain('_tier_upgrade_email');
      const secondCallMessages = mockMessagesCreate.mock.calls[1][0].messages;
      const toolResult = JSON.parse(secondCallMessages[secondCallMessages.length - 1].content[0].content);
      expect(toolResult.tier_upgrade_email).toMatchObject({ to_tier: 'Silver' });
    });

    test('not promised (gate off, or the card does not qualify): no pin, no email line, the card is today\'s card', async () => {
      mockRateChangeProposal.mockResolvedValueOnce(RATE);
      await propose(UPGRADE);
      const { params, contract } = mockCreatePendingAction.mock.calls[0][0];
      expect(params).not.toHaveProperty('_tier_upgrade_email');
      expect(contract.effects.filter((e) => e.kind === 'comms')).toEqual([]);
      expect(contract.effects.map((e) => e.label)).toContain(NO_NOTICE);
      expect(contract.notifies_customer).toBe(false);
    });

    test('a pin supplied by the model is dropped: only the server decision can set it', async () => {
      mockRateChangeProposal.mockResolvedValueOnce(RATE);
      await propose({ ...UPGRADE, _tier_upgrade_email: { from: 'bronze', to: 'silver' } });
      const { params, contract } = mockCreatePendingAction.mock.calls[0][0];
      expect(params).not.toHaveProperty('_tier_upgrade_email');
      expect(contract.notifies_customer).toBe(false);
    });

    test('a tier change with no rate change on the card never asks for the email', async () => {
      await propose({ customer_id: 'c1', updates: { waveguard_tier: 'Silver' }, _tier_upgrade_email: { from: 'bronze', to: 'silver' } });
      expect(mockTierEmailProposal).not.toHaveBeenCalled();
      expect(mockCreatePendingAction.mock.calls[0][0].params).not.toHaveProperty('_tier_upgrade_email');
    });

    test('an unreadable customer at proposal time: the card is still made, with no email promised', async () => {
      mockRateChangeProposal.mockResolvedValueOnce(RATE);
      mockTierEmailProposal.mockRejectedValueOnce(new Error('read failed'));
      await propose(UPGRADE);
      const { params, contract } = mockCreatePendingAction.mock.calls[0][0];
      expect(params).not.toHaveProperty('_tier_upgrade_email');
      expect(contract.effects.map((e) => e.label)).toContain(NO_NOTICE);
    });
  });
});


// Owner D5 2026-10-06: update_customer may change the billing type and
// per-application fee behind GATE_IB_BILLING_MODE_EDIT (billing-mode-change.js
// has the rules; this is the wiring).
describe('update_customer billing type proposals', () => {
  const billingCall = { customer_id: 'c1', updates: { billing_mode: 'per_application', per_application_fee: 147 } };
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_IB_UI_CONFIRM = 'true';
    mockResolveCommsCustomer.mockResolvedValue({ id: 'c1', first_name: 'Jeff', last_name: 'V' });
    mockCreatePendingAction.mockResolvedValue({
      id: PENDING_ID, tool_name: 'update_customer', summary: 'update_customer', expires_at: new Date(Date.now() + 600000).toISOString(),
    });
  });
  afterEach(() => {
    delete process.env.GATE_IB_UI_CONFIRM;
    delete process.env.GATE_IB_BILLING_MODE_EDIT;
  });

  test('gate off: billing_mode and per_application_fee stay refused as unsupported fields, no card', async () => {
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input: billingCall }],
      [{ type: 'text', text: 'Not supported.' }],
    ]);
    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'switch to per application at 147', context: 'customers' });
      expect(mockBillingEditProposal).not.toHaveBeenCalled();
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      const toolResult = JSON.stringify(mockMessagesCreate.mock.calls[1][0].messages);
      expect(toolResult).toContain('These fields cannot be updated by this tool: billing_mode, per_application_fee');
    });
  });

  test('gate on: a refused billing edit makes no card', async () => {
    process.env.GATE_IB_BILLING_MODE_EDIT = 'true';
    mockBillingEditProposal.mockResolvedValueOnce({ error: 'Set a per-application fee first.', code: 'billing_mode_rule', blocking_visits: [{ id: 'visit-blocking-1' }] });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input: billingCall }],
      [{ type: 'text', text: 'Refused.' }],
    ]);
    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'switch to per application', context: 'customers' });
      expect(mockBillingEditProposal).toHaveBeenCalledWith('c1', billingCall.updates);
      expect(mockCreatePendingAction).not.toHaveBeenCalled();
      expect(JSON.stringify(mockMessagesCreate.mock.calls[1][0].messages)).toContain('visit-blocking-1');
    });
  });

  test('gate on: the card pins the billing fields and the customer version and shows the change in words', async () => {
    process.env.GATE_IB_BILLING_MODE_EDIT = 'true';
    mockBillingEditProposal.mockResolvedValueOnce({
      pin: '["per_visit",null,"0.00",null,null]',
      version: '2026-10-07 10:00:00.000001+00',
      display: {
        billing_type: { before: "billed per visit (each visit's own price)", after: 'billed per application (each visit)' },
        fee: { before: 'none on file', after: '$147.00' },
        next_visits: ['Each completed visit is charged its own scheduled price, or $147.00 when it has none.'],
      },
    });
    scriptModelTurns([
      [{ type: 'tool_use', id: 'tu_1', name: 'update_customer', input: billingCall }],
      [{ type: 'text', text: 'Proposed.' }],
    ]);
    await withServer(async (baseUrl) => {
      await postQuery(baseUrl, { prompt: 'switch to per application at 147', context: 'customers' });
      expect(mockCreatePendingAction).toHaveBeenCalledTimes(1);
      const { params, contract } = mockCreatePendingAction.mock.calls[0][0];
      expect(params).toMatchObject({
        _ib_billing_pin: '["per_visit",null,"0.00",null,null]',
        _ib_customer_version: '2026-10-07 10:00:00.000001+00',
      });
      const labels = contract.effects.map((e) => e.label);
      expect(labels).toContain("Billing type: billed per visit (each visit's own price) → billed per application (each visit)");
      expect(labels).toContain('Per-application fee: none on file → $147.00');
      expect(labels).toContain('No customer message is sent');
    });
  });
});
