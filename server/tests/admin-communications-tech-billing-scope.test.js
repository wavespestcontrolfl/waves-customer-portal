// What a technician reads in Messages (owner 2026-12-23: "I think we need to show them prices collectively").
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
});
