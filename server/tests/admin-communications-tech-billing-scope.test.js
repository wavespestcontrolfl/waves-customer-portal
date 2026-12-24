// What a technician reads in Messages (owner 2026-12-23: "I think we need to show them prices collectively").
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('twilio', () => jest.fn(() => ({ calls: { create: jest.fn() } })));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/twilio', () => ({}));
jest.mock('../config', () => ({ twilio: { accountSid: 'AC_test', authToken: 'auth_test' } }));
jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => true) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const router = require('../routes/admin-communications');
const { isTechnicianHiddenText } = require('../services/tech-visit-texts');

describe('texts a technician reads', () => {
  test.each([
    ['a text to a third party who pays', { message_type: 'payer_invoice', body: 'Hello there' }],
    ['the same text sent later', { message_type: 'manual', metadata: { original_message_type: 'payer_invoice' }, body: 'Hi' }],
    ['a card number', { message_type: 'inbound', body: 'Use 4242 4242 4242 4242 for my balance' }],
    ['card details', { message_type: 'inbound', body: 'CVV 482 exp 09/28' }],
    ['a bank account', { message_type: 'inbound', body: 'My routing is 021000021' }],
    ['a sign-in code', { message_type: 'inbound', body: 'Your verification code is 482913' }],
  ])('keeps %s with the office', (_label, row) => {
    expect(isTechnicianHiddenText(row)).toBe(true);
  });

  test.each([
    ['an invoice', { message_type: 'invoice', body: 'Your invoice for $187.25 is ready: https://portal.wavespestcontrol.com/l/aB3xY9' }],
    ['a failed payment', { message_type: 'manual', metadata: { original_message_type: 'autopay_failed', billingDeliveryCategory: 'payment_issue' }, body: 'Your payment of $49 did not go through.' }],
    ['a question about a price', { message_type: 'inbound', body: 'Can you confirm why it was $117?' }],
    ['a refund question', { message_type: 'inbound', body: 'Still waiting on my refund, I paid by check.' }],
    ['a Spanish payment text', { message_type: 'inbound', body: 'Ya hice el pago de la factura.' }],
    ['a bait station request', { message_type: 'inbound', body: 'Please check the bait station by the back gate.' }],
    ['an empty photo caption', { message_type: 'inbound', body: '' }],
  ])('shows %s', (_label, row) => {
    expect(isTechnicianHiddenText(row)).toBe(false);
  });

  test('a card number sent in parts is left out of a technician\'s Messages, also when the page holds one piece; one gate code stays', async () => {
    const { messagesForTechnician } = router._techTextPrivacy;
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

  test('prices and payment talk near a number still show', async () => {
    const { numberPieces } = require('../services/tech-visit-texts');
    const texts = ['Was it 187.25', '212.50', 'I paid $117 by check', '187.25'].map((message_body, i) => ({ from_phone: '+19415550101', message_body, created_at: `2026-12-22T15:0${i}:00Z`, twilio_sid: `SM${i}` }));
    const read = { select: async () => texts };
    for (const m of ['where', 'whereIn', 'whereBetween']) read[m] = () => read;
    expect(await numberPieces(() => read, texts.map((t) => ({ from: t.from_phone, body: t.message_body, at: t.created_at, sid: t.twilio_sid })))).toEqual([false, false, false, false]);
  });

  test('a technician\'s AI draft never reads a piece of a card number, and the office\'s draft reads every text', async () => {
    const { draftHistory } = router._techTextPrivacy;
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
