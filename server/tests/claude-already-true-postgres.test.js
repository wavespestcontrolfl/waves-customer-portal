/** Requests from Claude the records already show as done (services/claude-already-true.js), on real Postgres. Needs DATABASE_URL.
 * Each kind is proven only when every field it asks for matches, and add, text, charge and delete kinds never are. Made-up people only. */
const crypto = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const suite = SKIP ? describe.skip : describe;

suite('already true', () => {
  const originalEnv = { ...process.env };
  const id = () => crypto.randomUUID();
  const mark = id().slice(0, 8);
  const actor = id(); const customer = id(); const lead = id(); const bill = id(); const product = id(); const paper = id(); const post = id();
  const NEW_WORDS = `Record a short clip at each visit, ${mark}.`;
  let db; let alreadyTrue; let clearAlreadyTrue; let VoiceWaiting;
  const proof = async (tool, input) => (await alreadyTrue([{ id: 'one', tool, input }])).get('one') || null;

  beforeAll(async () => {
    Object.assign(process.env, { GATE_IB_PLATFORM: 'true' });
    db = require('../models/db');
    ({ alreadyTrue, clearAlreadyTrue } = require('../services/claude-already-true'));
    VoiceWaiting = require('../services/intelligence-bar/voice-waiting');
    await db('customers').insert({ id: customer, first_name: 'Test', last_name: `Already${mark}`, phone: '+15550700021', address_line1: '1 Example Street', city: 'Venice', state: 'FL', zip: '34285', active: true });
    await db('leads').insert({ id: lead, first_name: 'Test', last_name: 'Already', phone: '+15550700022', status: 'duplicate' });
    await db('invoices').insert({ id: bill, customer_id: customer, invoice_number: `T-${mark}`.toUpperCase(), token: id().replace(/-/g, ''), status: 'sent', title: 'Test', line_items: '[]', subtotal: 1, total: 1 });
    await db('invoice_followup_sequences').insert({ invoice_id: bill, customer_id: customer, status: 'paused', paused_reason: 'Owner said hold these', step_index: 0 });
    await db('products_catalog').insert({ id: product, name: `Test product ${mark}`, inventory_on_hand: 2, inventory_unit: 'lb' });
    await db('document_templates').insert({ id: paper, template_key: `test_${mark}`, name: `Test paper ${mark}`, audience: 'staff', document_type: 'policy', staff_kind: 'policy', staff_access: 'admin' });
    await db('document_template_versions').insert({ template_id: paper, version_number: 1, title: `Test paper ${mark}`, body: `Start here. ${NEW_WORDS} The end.` });
    await db('social_media_posts').insert({ id: post, title: `Test post ${mark}`, status: 'draft', scheduled_for: null });
  }, 60000);
  afterEach(async () => {
    await db('ib_pending_actions').where({ requested_by: actor }).del();
    await db('ib_tasks').where({ actor_id: actor }).del();
  });
  afterAll(async () => {
    if (db) {
      await db('social_media_posts').where({ id: post }).del();
      await db('document_template_versions').where({ template_id: paper }).del();
      await db('document_templates').where({ id: paper }).del();
      await db('products_catalog').where({ id: product }).del();
      await db('invoice_followup_sequences').where({ invoice_id: bill }).del();
      await db('invoices').where({ id: bill }).del();
      await db('leads').where({ id: lead }).del();
      await db('customers').where({ id: customer }).del();
      await db.destroy();
    }
    process.env = originalEnv;
  }, 60000);

  test('each kind is proven when all it asks for is there', async () => {
    expect(await proof('pause_invoice_reminders', { invoice_id: bill, reason: 'Any words' })).toMatch(/already paused/);
    expect(await proof('update_lead_status', { lead_id: lead, lead_name: 'Test Already', new_status: 'duplicate' })).toMatch(/^Test Already is already/);
    expect(await proof('adjust_stock', { product_id: product, movement_type: 'correction', set_total: 32, unit: 'oz' })).toMatch(/already at 2 lb/);
    expect(await proof('draft_staff_document', { document: `Test paper ${mark}`, edits: [{ old_text: 'No filming.', new_text: NEW_WORDS }] })).toMatch(/already has these words/);
    expect(await proof('unschedule_social_post', { post: 'part of its name', post_id: post })).toMatch(/off the schedule/);
  });

  test.each([
    ['another reminder state', 'stop_invoice_reminders', () => ({ invoice_id: bill })],
    ['one bill\'s id with another bill\'s number', 'pause_invoice_reminders', () => ({ invoice_id: bill, invoice_number: 'T-OTHER' })],
    ['reminders on', 'resume_invoice_reminders', () => ({ invoice_id: bill })],
    ['another status', 'update_lead_status', () => ({ lead_id: lead, new_status: 'lost' })],
    ['the status of a lead with another name', 'update_lead_status', () => ({ lead_id: lead, lead_name: 'Someone Else', new_status: 'duplicate' })],
    ['a note as well', 'update_lead_status', () => ({ lead_id: lead, new_status: 'duplicate', notes: 'Call first' })],
    ['a lost reason that is not saved', 'update_lead_status', () => ({ lead_id: lead, new_status: 'duplicate', lost_reason: 'price' })],
    ['another count', 'adjust_stock', () => ({ product_id: product, movement_type: 'correction', set_total: 3, unit: 'lb' })],
    ['a count off by the smallest amount that is saved', 'adjust_stock', () => ({ product_id: product, movement_type: 'correction', set_total: 2.0001, unit: 'lb' })],
    ['a lot number as well', 'adjust_stock', () => ({ product_id: product, movement_type: 'correction', set_total: 2, unit: 'lb', lot_number: 'A1' })],
    ['stock added', 'adjust_stock', () => ({ product_id: product, movement_type: 'restock', quantity: 2, unit: 'lb' })],
    ['a change by an amount', 'adjust_stock', () => ({ product_id: product, movement_type: 'correction', delta: 2, unit: 'lb' })],
    ['one of two edits', 'draft_staff_document', () => ({ document: `Test paper ${mark}`, edits: [{ old_text: 'No filming.', new_text: NEW_WORDS }, { old_text: 'x', new_text: 'Words that are nowhere in it.' }] })],
    ['the same words at two places', 'draft_staff_document', () => ({ document: `Test paper ${mark}`, edits: [{ old_text: 'No filming.', new_text: NEW_WORDS }, { old_text: 'Another passage.', new_text: NEW_WORDS }] })],
    ['old words still there', 'draft_staff_document', () => ({ document: `Test paper ${mark}`, edits: [{ old_text: 'Start here.', new_text: NEW_WORDS }] })],
    ['words only taken out', 'draft_staff_document', () => ({ document: `Test paper ${mark}`, edits: [{ old_text: 'No filming.', new_text: '' }] })],
    ['a post known only by its name', 'unschedule_social_post', () => ({ post: `Test post ${mark}` })],
    ['a text', 'send_sms', () => ({ customer_id: customer, message: 'Hi' })],
    ['a charge', 'charge_saved_card', () => ({ invoice_id: bill })],
    ['a new customer', 'create_customer', () => ({ first_name: 'Test', phone: '+15550700021' })],
  ])('%s keeps waiting', async (_what, tool, input) => {
    expect(await proof(tool, input())).toBeNull();
  });

  test('a pause the portal made, or one with an end, is not the owner\'s pause', async () => {
    const seq = () => db('invoice_followup_sequences').where({ invoice_id: bill });
    await seq().update({ paused_reason: 'no_channel_delivered' });
    expect(await proof('pause_invoice_reminders', { invoice_id: bill })).toBeNull();
    await seq().update({ paused_reason: 'Owner said hold these', paused_until: new Date(Date.now() + 86400000) });
    expect(await proof('pause_invoice_reminders', { invoice_id: bill })).toBeNull();
    await seq().update({ paused_until: null });
  });

  test.each(['pause_invoice_reminders', 'stop_invoice_reminders'])('%s is done with once its bill is paid, with or without reminders, but not while the payment is on its way', async (tool) => {
    const seq = () => db('invoice_followup_sequences').where({ invoice_id: bill });
    const billIs = (status) => db('invoices').where({ id: bill }).update({ status });
    await seq().update({ status: 'active', paused_reason: null });
    expect(await proof(tool, { invoice_id: bill })).toBeNull();
    await billIs('processing');
    expect(await proof(tool, { invoice_id: bill })).toBeNull();
    await billIs('paid');
    expect(await proof(tool, { invoice_id: bill })).toMatch(/ is paid, so it gets no more reminders/);
    expect(await proof('resume_invoice_reminders', { invoice_id: bill })).toBeNull();
    await seq().del();
    expect(await proof(tool, { invoice_id: bill })).toMatch(/ is paid/);
    await db('invoice_followup_sequences').insert({ invoice_id: bill, customer_id: customer, status: 'paused', paused_reason: 'Owner said hold these', step_index: 0 });
    await billIs('sent');
  });

  test('only a stop somebody made by hand is a stop for good', async () => {
    const seq = () => db('invoice_followup_sequences').where({ invoice_id: bill });
    await seq().update({ status: 'stopped', stopped_reason: 'annual_prepay_covered' });
    expect(await proof('stop_invoice_reminders', { invoice_id: bill })).toBeNull();
    const [person] = await db('technicians').insert({ name: `Stopper ${mark}`, role: 'admin', active: true }).returning('id');
    await seq().update({ stopped_by_admin_id: person.id });
    expect(await proof('stop_invoice_reminders', { invoice_id: bill })).toMatch(/already stopped/);
    // A payment plan stops them too, and canceling the plan can start them again.
    await seq().update({ stopped_reason: 'payment_plan_created:1' });
    expect(await proof('stop_invoice_reminders', { invoice_id: bill })).toBeNull();
    await seq().update({ status: 'paused', stopped_reason: null, stopped_by_admin_id: null });
    await db('technicians').where({ id: person.id }).del();
  });

  test('a card whose post was taken off elsewhere clears by the id it holds', async () => {
    const card = await ask('unschedule_social_post', { post: 'post' }, { title: 'Stop it?', post_id: post });
    await clearAlreadyTrue(actor);
    expect(await list()).not.toContain(card);
  });

  test('a post that did not go out but is still planned keeps waiting', async () => {
    await db('social_media_posts').where({ id: post }).update({ status: 'compliance_rejected', scheduled_for: new Date() });
    expect(await proof('unschedule_social_post', { post_id: post })).toBeNull();
    await db('social_media_posts').where({ id: post }).update({ status: 'draft', scheduled_for: null });
  });

  const ask = async (tool, params, plain = { title: 'Sample?', button: 'Do it' }, request = {}) => {
    const [task] = await db('ib_tasks').insert({ actor_id: actor, session_id: id(), request_key: id(), request_hash: 'x', runner_token: id(), state: 'awaiting_approval', lease_expires_at: new Date(),
      page_context: '{}', request: JSON.stringify({ prompt: 'The owner asked for this', asked_by: 'claude', ...request }), expires_at: new Date(Date.now() + 86400000) }).returning('id');
    const [card] = await db('ib_pending_actions').insert({ requested_by: actor, task_id: task.id, step_key: 'one', tool_name: tool, params: JSON.stringify(params), params_hash: 'x', summary: 'Sample',
      contract: JSON.stringify({ plain }), contract_hash: 'x', status: 'pending', expires_at: new Date(Date.now() - 1000) }).returning('id');
    return card.id;
  };
  const list = async () => (await VoiceWaiting.list(actor, { from: 'claude' })).map((item) => item.id);

  test('a proven request moves to Finished with its proof, the rest stay, and one put back is never cleared again', async () => {
    const paused = await ask('pause_invoice_reminders', { invoice_id: bill, _pinned: { any: 1 } });
    const counted = await ask('adjust_stock', { product_id: product, movement_type: 'restock', quantity: 2, unit: 'lb' });
    expect(await clearAlreadyTrue(actor)).toBe(true);
    expect(await list()).toEqual([counted]);
    expect(await VoiceWaiting.finished(actor)).toEqual([expect.objectContaining({ id: paused, title: 'Sample', fact: expect.stringMatching(/already paused/), reopens: true })]);
    expect(await VoiceWaiting.reopen(id(), paused)).toBe(false);
    expect(await VoiceWaiting.reopen(actor, paused)).toBe(true);
    expect(await VoiceWaiting.reopen(actor, paused)).toBe(false);
    expect(await clearAlreadyTrue(actor)).toBe(false);
    expect((await list()).sort()).toEqual([paused, counted].sort());
  });

  test('a request the owner said no to cannot be put back', async () => {
    const card = await ask('pause_invoice_reminders', { invoice_id: bill });
    await db('ib_pending_actions').where({ id: card }).update({ status: 'cancelled' });
    expect(await VoiceWaiting.finished(actor)).toEqual([expect.objectContaining({ id: card, fact: 'Canceled. Nothing changed.', reopens: false })]);
    expect(await VoiceWaiting.reopen(actor, card)).toBe(false);
  });

  test('one put back while a slow read was clearing it stays, and every one that cleared itself can be found', async () => {
    const card = await ask('pause_invoice_reminders', { invoice_id: bill });
    const list = jest.spyOn(VoiceWaiting, 'list');
    list.mockImplementationOnce(async (...args) => {
      list.mockRestore();
      const seen = await VoiceWaiting.list(...args);
      await clearAlreadyTrue(actor);
      expect(await VoiceWaiting.reopen(actor, card)).toBe(true);
      return seen;
    });
    expect(await clearAlreadyTrue(actor)).toBe(false);
    expect((await VoiceWaiting.list(actor, { from: 'claude' })).map((item) => item.id)).toEqual([card]);
    await db('ib_tasks').where({ actor_id: actor }).del();
    for (let n = 0; n < 32; n += 1) await ask('pause_invoice_reminders', { invoice_id: bill });
    await clearAlreadyTrue(actor);
    expect(await VoiceWaiting.finished(actor)).toHaveLength(32);
  });

  test('a deadline comes first in the list, with why it was asked and the word for no', async () => {
    const plain = await ask('update_lead_status', { lead_id: lead, new_status: 'lost' }, { title: 'Move Test to Lost?', from: 'New', to: 'Lost', rows: [] });
    const later = await ask('create_customer', {}, { title: 'Add Bo?', place: 'Venice', rows: [] }, { due_at: '2099-01-05T17:00:00Z' });
    const soon = await ask('unschedule_social_post', {}, { title: 'Stop this post?', due: '2098-01-05T17:05:00Z', rows: [] });
    const items = await VoiceWaiting.list(actor, { from: 'claude' });
    expect(items.map((item) => item.id)).toEqual([soon, later, plain]);
    // The limit never cuts the nearest deadline, however old the request.
    await db('ib_tasks').where({ actor_id: actor }).whereRaw("request->>'due_at' IS NOT NULL").update({ created_at: new Date('2026-01-01') });
    expect((await VoiceWaiting.list(actor, { from: 'claude', limit: 2 })).map((item) => item.id)).toEqual([soon, later]);
    expect(items.map(({ no, due }) => [no, Boolean(due)])).toEqual([['Let it post', true], ["Don't add", true], ['Keep the status', false]]);
    expect(items.map(({ fact }) => fact)).toEqual([expect.stringMatching(/^Posts .*12:05 PM/), expect.stringMatching(/^By .*12:00 PM/), 'New → Lost']);
    expect(items[2]).toMatchObject({ title: 'Move Test to Lost?', why: 'The owner asked for this' });
    // Both times on one request: the first counts.
    await db('ib_tasks').where({ id: items[0].taskId }).update({ request: db.raw(`request || '{"due_at": "2098-01-05T15:00:00Z"}'::jsonb`) });
    expect((await VoiceWaiting.list(actor, { from: 'claude' }))[0]).toMatchObject({ due: '2098-01-05T15:00:00.000Z', fact: expect.stringMatching(/^By .*10:00 AM/) });
    // Half done, or handed over with no proof it arrived, is not called done.
    const ended = async (result) => {
      await db('ib_pending_actions').where({ id: plain }).update({ status: 'confirmed', result: JSON.stringify(result) });
      return (await VoiceWaiting.finished(actor)).find((item) => item.id === plain).fact;
    };
    expect(await ended({ success: true, warning: 'The receipt was not sent.' })).toMatch(/^Partly done/);
    expect(await ended({ state: 'provider_accepted' })).toMatch(/not known if it was delivered/);
    // A change made at once before requests said so.
    await db('ib_pending_actions').where({ id: plain }).update({ status: 'confirmed', result: JSON.stringify({ success: true }), params: JSON.stringify({ _ib_owner_direct: true }) });
    expect((await VoiceWaiting.finished(actor)).find((item) => item.id === plain).fact).not.toMatch(/You tapped/);
  });
});
