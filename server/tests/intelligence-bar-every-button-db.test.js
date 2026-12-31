/**
 * Every Intelligence Bar write button, end to end (ask bar step 1, owner 2026-12-23).
 *
 * For each write tool: the real /query route proposes a card, the card is SAVED to ib_pending_actions and read back,
 * and the real /confirm-action route commits it. Then the changed rows are read straight from Postgres. Only the model
 * and the outside providers are scripted; the people are made up. It exists because on 2026-12-23 every plan-move card
 * was refused at Confirm: the saved copy came back with its keys in another order, and no test saved a card first.
 *
 * A new write tool with no case fails the first test below, with or without a database.
 */
const { randomUUID } = require('crypto');

const mockModel = jest.fn();
const mockSendViaTwilio = jest.fn();
const mockSendOne = jest.fn();
const mockStripe = require('./helpers/ib-button-stripe');
const mockOutside = require('./helpers/ib-button-outside');
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockModel } })));
jest.mock('stripe', () => jest.fn(() => mockStripe.client));
jest.mock('twilio', () => mockOutside.phoneSystem(jest.requireActual('twilio')));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({ ...jest.requireActual('../services/email/gmail-client'), sendMessage: jest.fn(), getSendAsSignature: jest.fn(async () => '<b>Waves</b>'), getAuthClient: jest.fn(async () => ({})), listAllMessages: jest.fn(async () => ({ messages: [] })) }));
const mockGmailFilters = { create: jest.fn(async () => ({ data: { id: 'stub-filter' } })), delete: jest.fn(async () => ({})) };
jest.mock('googleapis', () => ({ google: { ...jest.requireActual('googleapis').google, searchconsole: () => mockOutside.searchConsole, gmail: () => ({ users: { settings: { filters: mockGmailFilters } } }) } }));
jest.mock('../services/sendgrid-mail', () => ({ ...jest.requireActual('../services/sendgrid-mail'), isConfigured: () => true, sendOne: (...args) => mockSendOne(...args) }));
// The non-production mail fallback opens a socket the harness does not block: refuse it.
jest.mock('nodemailer', () => ({ createTransport: () => { throw new Error('no SMTP in this suite'); } }));
jest.mock('../services/messaging/providers/twilio-sms', () => ({
  ...jest.requireActual('../services/messaging/providers/twilio-sms'),
  sendViaTwilio: (...args) => mockSendViaTwilio(...args),
}));

const { UI_GATED_WRITE_TOOL_NAMES, CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES } = require('../services/intelligence-bar/write-gates');
const CASES = require('./helpers/ib-button-cases');

const toolOf = (key) => key.split(' (')[0];
const WRITE_TOOLS = [...UI_GATED_WRITE_TOOL_NAMES, ...CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES].sort();

describe('every write button has a case', () => {
  test('each write tool has a case, and each case names a real write tool', () => {
    expect(WRITE_TOOLS.filter((name) => !CASES[name])).toEqual([]);
    expect(Object.keys(CASES).filter((name) => !WRITE_TOOLS.includes(toolOf(name)))).toEqual([]);
  });
});

const databaseUrl = process.env.IB_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const only = process.env.IB_BUTTON_ONLY ? process.env.IB_BUTTON_ONLY.split(',') : null;

suite('every write button works from card to saved row (scripted model)', () => {
  const { bootHarness } = require('./helpers/ib-workflow-harness');
  const { Cast, sweepStale } = require('./helpers/ib-workflow-fixtures');
  let h;

  beforeAll(async () => {
    // The suite edits shared catalogs, so it takes only a database of its own.
    if (!/^\/waves_ib_workflow_[a-z0-9_]+$/.test(new URL(databaseUrl).pathname)) throw new Error('An isolated waves_ib_workflow_* database is required');
    h = await bootHarness({ databaseUrl, mockModel, providers: { sms: mockSendViaTwilio }, routes: { '/admin/dispatch': 'admin-dispatch', '/admin/customers': 'admin-customers', '/admin/schedule': 'admin-schedule', '/admin/inventory': 'admin-inventory', '/admin/invoices': 'admin-invoices' } });
    require('../config').port = new URL(h.origin).port;
    h.providers.gmail = require('../services/email/gmail-client').sendMessage;
    const blocked = global.fetch;
    global.fetch = async (input, init) => mockOutside.handle(input, init) || blocked(input, init);
    await sweepStale(h.db, Object.values(h.actors).map((a) => a.id));
  }, 90000);
  afterAll(async () => { if (h) await h.close(); });
  beforeEach(() => {
    mockSendViaTwilio.mockReset().mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', providerMessageId: `SM${'b'.repeat(32)}` });
    mockSendOne.mockReset().mockResolvedValue({ messageId: 'stub-message' });
    h.providers.gmail.mockReset().mockResolvedValue({ id: 'stub-gmail', threadId: 'stub-thread' });
    mockStripe.calls.length = 0;
    mockOutside.asked.length = 0;
  });

  const emails = () => h.providers.gmail.mock.calls.length + mockSendOne.mock.calls.length;
  // The five owner-only buttons have no card: the owner's yes goes straight to /execute.
  const pressOwnerOnly = async (tool, c, s, before) => {
    const body = { action: tool, params: c.params(s), idempotency_key: `fixture-${randomUUID()}` };
    expect((await h.api(h.actors.owner, 'POST', '/execute', body)).status).toBe(400);
    expect((await h.api(h.actors.admin, 'POST', '/execute', { ...body, confirmed: true })).status).toBe(403);
    expect(await c.read(h, s)).toEqual(before);
    expect(mockStripe.writes()).toEqual([]);
    const pressed = await h.api(h.actors.owner, 'POST', '/execute', { ...body, confirmed: true });
    if (!pressed.body?.success) throw new Error(`Refused: ${pressed.status} ${JSON.stringify(pressed.body).slice(0, 700)}`);
    // A second press of the same yes does nothing more.
    const done = async () => ({ rows: await c.read(h, s), asked: mockOutside.asked.length, stripe: mockStripe.writes(), emails: emails() });
    const first = await done();
    await h.api(h.actors.owner, 'POST', '/execute', { ...body, confirmed: true });
    expect(await done()).toEqual(first);
  };

  test.each(Object.keys(CASES).filter((name) => !only || only.includes(toolOf(name))))('%s', async (name) => {
    const c = CASES[name];
    const tool = toolOf(name);
    const ownerOnly = CONFIRMED_ENDPOINT_WRITE_TOOL_NAMES.has(tool);
    const cast = new Cast(h.db);
    const ctx = h.newContext({ mode: c.direct ? 'owner_direct_on' : 'off' }, cast);
    const actor = h.actors[c.actor || 'owner'];
    const settings = { ...c.env, ...Object.fromEntries((c.gates || []).map((name) => [name, 'true'])) };
    const held = Object.keys(settings).map((name) => [name, process.env[name]]);
    Object.assign(process.env, settings);
    try {
      const s = await c.seed(cast, h);
      const before = await c.read(h, s);
      if (ownerOnly) {
        await pressOwnerOnly(tool, c, s, before);
        expect(await c.read(h, s)).toMatchObject(c.expect(s));
        expect([await h.settle(), emails(), mockStripe.writes()]).toEqual([0, 0, c.stripe ? c.stripe(s) : []]);
        return;
      }
      const turn = await h.turn(actor, { prompt: c.ask(s), page: c.page ? c.page(s) : {}, context: c.context, rounds: [{ tools: [[tool, c.input(s)]] }] }, ctx);
      const proposed = turn.toolCalls.map((t) => t.result);
      if (turn.cards.length !== 1) throw new Error(`no card: ${turn.status} ${JSON.stringify(proposed).slice(0, 700)} ${turn.toolCalls.length ? '' : JSON.stringify(turn.body).slice(0, 700)}`);
      expect(turn.card.tool).toBe(tool);
      expect(turn.card.contract.plain).toBeTruthy();
      for (const line of c.card || []) expect(JSON.stringify(turn.card.contract)).toMatch(line);
      // A card is a question: nothing changed and nobody was contacted before the tap.
      expect(await c.read(h, s)).toEqual(before);
      expect(mockSendViaTwilio).not.toHaveBeenCalled();
      expect(mockSendOne).not.toHaveBeenCalled();
      expect(h.providers.gmail).not.toHaveBeenCalled();
      expect(mockStripe.writes()).toEqual([]);

      if (c.meanwhile) await c.meanwhile(h, s);
      if (c.model) mockModel.mockImplementation(async () => c.model(s));
      const confirmed = await h.confirm(actor, turn.card);
      if (!confirmed.body?.success) throw new Error(`Confirm refused: ${confirmed.status} ${JSON.stringify(confirmed.body).slice(0, 700)}`);
      const receipt = await h.receipt(actor, turn.card);
      expect(receipt.body).toMatchObject({ success: true, tool });
      // Success alone also covers "partly done": the whole action must have finished.
      expect([confirmed.body.outcome, receipt.body.outcome]).toEqual([c.outcome || 'completed', c.outcome || 'completed']);
      const after = await c.read(h, s);
      expect(after).toMatchObject(c.expect(s));
      expect(after).not.toEqual(before);
      for (let i = 0; i < 50 && emails() < (c.emails || 0); i += 1) await new Promise((r) => setTimeout(r, 100));
      // The same card cannot run twice: the rows and outside calls stay as they were, and the texts, emails and Stripe
      // writes are exactly the declared ones, once.
      const asked = mockOutside.asked.length;
      expect((await h.confirm(actor, turn.card)).status).toBe(409);
      expect(await h.settle({ expect: c.sends || 0 })).toBe(c.sends || 0);
      expect(await c.read(h, s)).toEqual(after);
      expect(mockOutside.asked.length).toBe(asked);
      expect(emails()).toBe(c.emails || 0);
      expect(mockStripe.writes()).toEqual(c.stripe ? c.stripe(s) : []);
    } finally {
      for (const [name, value] of held) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      expect(await cast.retire()).toEqual([]);
    }
  }, 60000);
});
