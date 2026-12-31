'use strict';

const { editable, withChanges, nowAsks, sameRecord } = require('../services/intelligence-bar/card-edits');
const ActionRegistry = require('../services/intelligence-bar/action-registry');

const ID = '11111111-1111-4111-8111-111111111111';
const CARDS = {
  update_lead_status: { lead_id: ID, new_status: 'contacted' },
  create_customer: { first_name: 'Test', phone: '+15550700001', city: 'Venice' },
  adjust_stock: { product_id: ID, movement_type: 'correction', set_total: 0, unit: 'oz' },
  draft_staff_document: { document: 'Sample page', edits: [{ old_text: 'old', new_text: 'new' }, { old_text: 'more', new_text: 'less' }] },
  send_sms: { customer_id: ID, message: 'Hello' },
  schedule_sms: { customer_id: ID, message: 'Hello', send_date: '2099-01-05', send_time: '09:00' },
  reply_via_sms: { customer_id: ID, message: 'Hello' },
  compose_email: { customer_id: ID, subject: 'Hi', body: 'Hello' },
  send_email_reply: { email_id: ID, body: 'Hello' },
};
const NAMES_A_RECORD = /(_id|^document|old_text|email_address|customer_name)$/;

test('no field names who or what the card is about, and each one is a field its tool takes', () => {
  for (const [tool, input] of Object.entries(CARDS)) {
    const fields = editable(tool, input);
    const takes = ActionRegistry.actions.get(tool).definition.input_schema.properties;
    expect(fields.length).toBeGreaterThan(0);
    fields.forEach(({ key }) => {
      expect(key).not.toMatch(NAMES_A_RECORD);
      expect(takes).toHaveProperty(key.split('.')[0]);
    });
  }
});

test('a kind that is not listed has nothing to edit, and neither has a card that found its record by words', () => {
  expect(editable('charge_saved_card', { customer_id: ID, amount: 5 })).toEqual([]);
  expect(editable('unschedule_social_post', { post_id: ID })).toEqual([]);
  expect(editable('constructor', {})).toEqual([]);
  expect(editable('send_sms', { customer_name: 'Test', message: 'Hello' })).toEqual([]);
  expect(withChanges('charge_saved_card', { amount: 5 }, { amount: 1 })).toMatchObject({ code: 'not_editable' });
});

test('another customer, lead or document is refused, alone or beside a good change', () => {
  for (const [tool, changes] of [['send_sms', { customer_id: 'x' }], ['send_sms', { message: 'Hi', phone: '+15550700002' }], ['update_lead_status', { new_status: 'won', lead_id: 'x' }],
    ['draft_staff_document', { 'edits.0.old_text': 'x' }], ['draft_staff_document', { 'edits.7.new_text': 'x' }], ['send_sms', { __proto__: null, constructor: 'x' }], ['send_sms', {}], ['send_sms', null], ['send_sms', ['message']]]) {
    expect(withChanges(tool, CARDS[tool], changes)).toMatchObject({ code: 'not_editable' });
  }
});

test('a value that does not fit its field is refused', () => {
  for (const [tool, changes] of [['update_lead_status', { new_status: 'gone' }], ['update_lead_status', { new_status: 'handled' }], ['update_lead_status', { new_status: 'lost' }],
    ['adjust_stock', { set_total: '-1' }], ['adjust_stock', { set_total: 'four' }], ['adjust_stock', { set_total: '' }], ['adjust_stock', { set_total: null }],
    ['send_sms', { message: '  ' }], ['send_sms', { message: 'x'.repeat(1601) }], ['send_sms', { message: 5 }], ['create_customer', { phone: '' }]]) {
    expect(withChanges(tool, CARDS[tool], changes)).toMatchObject({ code: 'invalid_value' });
  }
});

test('a change goes in where it belongs, the rest stays, and the card itself is not touched', () => {
  const card = structuredClone(CARDS.draft_staff_document);
  expect(withChanges('draft_staff_document', card, { 'edits.1.new_text': 'fewer' }).input.edits).toEqual([card.edits[0], { old_text: 'more', new_text: 'fewer' }]);
  expect(card).toEqual(CARDS.draft_staff_document);
  expect(withChanges('adjust_stock', CARDS.adjust_stock, { set_total: '4.5' }).input).toEqual({ ...CARDS.adjust_stock, set_total: 4.5 });
  expect(withChanges('create_customer', CARDS.create_customer, { city: '', last_name: ' Sample ' }).input).toEqual({ first_name: 'Test', phone: '+15550700001', last_name: 'Sample' });
  expect(withChanges('update_lead_status', { ...CARDS.update_lead_status, lost_reason: 'Price' }, { new_status: 'lost' }).input.new_status).toBe('lost');
});

test('document words are kept to the letter, and an edit that only takes words out does not stop the rest', () => {
  const card = { document: 'Sample page', edits: [{ old_text: 'old', new_text: '' }, { old_text: 'more', new_text: 'less' }] };
  expect(editable('draft_staff_document', card).every(({ required }) => !required)).toBe(true);
  expect(withChanges('draft_staff_document', card, { 'edits.1.new_text': ' fewer\n' }).input.edits).toEqual([card.edits[0], { old_text: 'more', new_text: ' fewer\n' }]);
  expect(withChanges('draft_staff_document', card, { 'edits.1.new_text': '' }).input.edits[1]).toEqual({ old_text: 'more', new_text: '' });
});

test('a lead moved to anything but Lost keeps no reason for a loss', () => {
  expect(withChanges('update_lead_status', { lead_id: ID, new_status: 'lost', lost_reason: 'Price' }, { new_status: 'won' }).input).toEqual({ lead_id: ID, new_status: 'won' });
});

test('a title that moved to another document is not the same record', () => {
  const pin = (id) => ({ plain: { document_id: id } });
  expect(sameRecord('draft_staff_document', pin('a'), pin('a'))).toBe(true);
  expect(sameRecord('draft_staff_document', pin('a'), pin('b'))).toBe(false);
  expect(sameRecord('draft_staff_document', pin('a'), {})).toBe(false);
  expect(sameRecord('charge_saved_card', pin('a'), pin('b'))).toBe(true);
  expect(sameRecord('send_sms', {}, {})).toBe(true);
});

test('what the chat asked for takes the change too, in the chat\'s own words for who it is about', () => {
  expect(nowAsks('send_sms', { asked: { customer_name: 'Test', message: 'Hello' } }, { message: 'Hi' }, CARDS.send_sms)).toEqual({ customer_name: 'Test', message: 'Hi' });
  expect(nowAsks('send_sms', { asked: { customer_name: 'Test', message: 'Hello' }, edited: { customer_name: 'Test', message: 'Hey' } }, { message: 'Hi' }, CARDS.send_sms).message).toBe('Hi');
  expect(nowAsks('send_sms', {}, { message: 'Hi' }, CARDS.send_sms)).toEqual({ message: 'Hi' });
});
