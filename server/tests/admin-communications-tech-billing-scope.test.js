process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('twilio', () => jest.fn(() => ({ calls: { create: jest.fn() } })));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/twilio', () => ({}));
jest.mock('../config', () => ({ twilio: { accountSid: 'AC_test', authToken: 'auth_test' } }));
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => true) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const router = require('../routes/admin-communications');

describe('technician billing-SMS privacy filter (owner 2026-11-29)', () => {
  const { applyTechnicianBillingSmsFilter, isTechnicianHiddenBillingMessage } = router._techBillingPrivacy;

  test('applyTechnicianBillingSmsFilter leaves admin queries untouched', () => {
    const q = { whereRaw: jest.fn(() => q) };
    const out = applyTechnicianBillingSmsFilter(q, { techRole: 'admin' });
    expect(out).toBe(q);
    expect(q.whereRaw).not.toHaveBeenCalled();
  });

  test('applyTechnicianBillingSmsFilter constrains message_type, metadata, and body for technicians', () => {
    const q = { whereRaw: jest.fn(() => q), where: jest.fn((fn) => { if (typeof fn === 'function') fn.call(q); return q; }), whereNull: jest.fn(() => q), orWhere: jest.fn(() => q) };
    applyTechnicianBillingSmsFilter(q, { techRole: 'technician', technicianId: 'tech-1' });
    expect(q.whereRaw.mock.calls.length).toBeGreaterThanOrEqual(4);
    const sqls = q.whereRaw.mock.calls.map(([sql]) => sql).join('\n');
    expect(sqls).toContain('messages.message_type');
    expect(sqls).toContain('original_message_type');
    expect(sqls).toContain('billingDeliveryCategory');
    expect(sqls).toContain('messages.body');
  });

  test.each([
    ['invoice message_type', { message_type: 'invoice', body: 'Hello there' }],
    ['autopay original_message_type', { message_type: 'manual', metadata: { original_message_type: 'autopay_failed' }, body: 'Hi' }],
    ['billingDeliveryCategory metadata', { message_type: 'manual', metadata: { billingDeliveryCategory: 'payment_issue' }, body: 'Update' }],
    ['dollar amount in body', { message_type: 'inbound', body: 'Can you confirm why it was $117?' }],
    ['billing word in body', { message_type: 'inbound', body: 'Please update my autopay card on file.' }],
    ['refund word in body', { message_type: 'inbound', body: 'Still waiting on my refund from last week.' }],
    ['card credential in body', { message_type: 'inbound', body: 'CVV 482 exp 09/28' }],
    ['mailed check payment', { message_type: 'inbound', body: 'I mailed a check yesterday.' }],
    ['check received question', { message_type: 'inbound', body: 'Did you get my check?' }],
    ['takes checks question', { message_type: 'inbound', body: 'Do you take checks?' }],
    ['give a check question', { message_type: 'inbound', body: 'Can I give you a check?' }],
    ['check in the mailbox', { message_type: 'inbound', body: 'I put my check in the mailbox' }],
    ['receive the check', { message_type: 'inbound', body: 'Did you receive the check?' }],
    ['check next time', { message_type: 'inbound', body: 'Can I give a check next time?' }],
    ['pay by check', { message_type: 'inbound', body: 'I will do it by check, under the mat' }],
    ['check given for an amount', { message_type: 'inbound', body: 'I gave him a check for 125.00' }],
    ['accepts checks question', { message_type: 'inbound', body: 'Do you accept checks for lawn service?' }],
    ['money sent question', { message_type: 'inbound', body: 'Did you get the money I sent?' }],
    ['declined transaction', { message_type: 'inbound', body: 'My bank says the transaction was declined' }],
    ['PayPal question', { message_type: 'inbound', body: 'Can I use PayPal?' }],
    ['check in the mail', { message_type: 'inbound', body: 'My check is in the mail.' }],
    ['past due ACH transfer', { message_type: 'inbound', body: 'Account is past due, sending ACH transfer today.' }],
    ['Spanish billing text', { message_type: 'inbound', body: 'Ya hice el pago de la factura.' }],
  ])('hides %s from technicians', (_label, row) => {
    expect(isTechnicianHiddenBillingMessage(row)).toBe(true);
  });

  test.each([
    ['gate and dog note', { message_type: 'inbound', body: 'Back gate is unlocked and the dogs are inside.' }],
    ['bait station check request', { message_type: 'inbound', body: 'Please check the bait station by the back gate.' }],
    ['check-in request', { message_type: 'inbound', body: 'Can we move my check in to noon and have you check the attic?' }],
    ['have him check request', { message_type: 'inbound', body: 'Can you have him check for ants today?' }],
    ['give it a check', { message_type: 'inbound', body: 'Please give the garage a check for ants, and take a look with the check valve open' }],
    ['get the check done', { message_type: 'inbound', body: 'Did you get the check done? Please swing by, check the trap' }],
    ['stop by and check', { message_type: 'inbound', body: 'Could he stop by check on the wasps and get a check of the attic' }],
    ['yard check request', { message_type: 'inbound', body: 'Can you check my yard and do my check-up early?' }],
    ['ant photo receipt question', { message_type: 'inbound', body: 'I sent a photo of the ants, did you get it?' }],
    ['schedule confirmation', { message_type: 'appointment_rescheduled', body: 'Thursday morning works great, thanks!' }],
    ['ant sighting', { message_type: 'inbound', body: 'We are seeing ghost ants near the kitchen sink.' }],
    ['empty photo caption', { message_type: 'inbound', body: '' }],
  ])('keeps non-billing operational text (%s) visible to technicians', (_label, row) => {
    expect(isTechnicianHiddenBillingMessage(row)).toBe(false);
  });

  test('a card number sent in parts is left out of a technician\'s Messages, also when the page holds one piece; one gate code stays', async () => {
    const { messagesForTechnician } = router._techBillingPrivacy;
    const A = '+19415550101'; const B = '+19415550102';
    const at = (minute) => `2026-12-22T15:${minute}:00Z`;
    const logged = [[A, '4242', '01', 'SM1'], [A, '4343', '02', 'SM2'], [B, '4521', '02', 'SM4'], [A, '4521', '59', 'SM5']]
      .map(([from_phone, message_body, minute, twilio_sid]) => ({ from_phone, message_body, created_at: at(minute), twilio_sid }));
    const read = { select: async () => logged };
    for (const m of ['where', 'whereIn', 'whereBetween', 'whereRaw']) read[m] = () => read;
    const msg = (id, from, body, minute) => ({ id, body, direction: 'inbound', message_type: 'inbound', conversation_id: `c-${id}`, effective_contact_phone: from, twilio_sid: `SM${id}`, created_at: at(minute) });
    // The second piece (SM2) is not on this page, and it went to another Waves number.
    const rows = [msg(1, A, '4242', '01'), msg(3, A, 'See you soon', '03'), msg(4, B, '4521', '02'), msg(5, A, '4521', '59')];
    expect((await messagesForTechnician(() => read, rows)).map((row) => row.id)).toEqual([3, 4, 5]);
  });

  test('a technician\'s AI draft never reads a piece of a card number, and the office\'s draft reads every text', async () => {
    const { draftHistory } = router._techBillingPrivacy;
    const row = (sid, message_body, minute) => ({ from_phone: '+19415550101', direction: 'inbound', message_type: 'inbound', message_body, twilio_sid: sid, created_at: `2026-12-22T15:${minute}:00Z` });
    const rows = [row('SM3', 'See you soon', '03'), row('SM2', '4343', '02'), row('SM1', '4242', '01')];
    const read = { select: async () => rows };
    for (const m of ['where', 'whereIn', 'whereBetween']) read[m] = () => read;
    require('../models/db').mockImplementation(() => read);
    expect((await draftHistory({ techRole: 'technician', technicianId: 't1' }, rows)).map((r) => r.message_body)).toEqual(['See you soon']);
    expect(await draftHistory({ techRole: 'admin' }, rows)).toEqual(rows);
  });

  test('a card number typed one digit per text is a piece at both ends, among many other numbers', async () => {
    const { numberPieces } = require('../services/tech-visit-texts');
    const texts = [...Array.from({ length: 60 }, () => 'gate 1'), ...'4242424242424242'.split('').map((d) => `then ${d}`)]
      .map((message_body, i) => ({ from_phone: '+19415550101', message_body, created_at: new Date(Date.UTC(2026, 11, 22, 15, 0, i)), twilio_sid: `SM${i}` }));
    const read = { select: async () => texts };
    for (const m of ['where', 'whereIn', 'whereBetween']) read[m] = () => read;
    const ask = [60, 75].map((i) => ({ from: texts[i].from_phone, body: texts[i].message_body, at: texts[i].created_at, sid: texts[i].twilio_sid }));
    expect(await numberPieces(() => read, ask)).toEqual([true, true]);
  });
});
