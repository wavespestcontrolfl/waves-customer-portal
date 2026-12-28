const {
  answerEstimateQuestionFallback,
  needsFixedAnswer,
} = require('../services/estimate-assistant');

const context = {
  company: { phone: '(555) 010-0000' },
  waveGuardTier: 'Silver',
  serviceMode: 'recurring',
  billing: { amountText: '$55/month', billedAfterVisit: true },
  services: [{ name: 'Pest control', summary: 'quarterly pest control' }],
  guarantees: { recurringTermsEligible: true },
};
const answer = (question) => answerEstimateQuestionFallback(question, context);
const LABEL = /follow the product label directions/;
const PAYMENT = /encrypted and processed by Stripe/;

describe('estimate assistant: paying safely and product questions', () => {
  test.each([
    'Is it safe to enter my credit card here?',
    'Is it safe to accept this estimate?',
    'Is my card information secure?',
    'Is this website safe?',
    'Is it safe to re-enter my password?',
  ])('"%s" gets the payment answer, not label copy', (question) => {
    expect(needsFixedAnswer(question)).toBe(true);
    expect(answer(question)).toMatch(PAYMENT);
    expect(answer(question)).not.toMatch(LABEL);
  });

  test.each([
    'What pesticide does this plan include?',
    'Which products are included?',
    'What pesticides do you use?',
    'What chemicals do you use?',
    'What sprays do you use?',
    'What do you use?',
    'Do you use glyphosate?',
    'Is this pesticide toxic?',
    'Is it harmful to my baby?',
    'Will it hurt my fish?',
    'Is it organic?',
    'Is the plan safe for my dog?',
    'Is it safe to pay online with kids around?',
    'Is it safe to re-enter after treatment?',
    'Is it safe to be in the house after I pay?',
  ])('"%s" never reaches a model and gets the label answer', (question) => {
    expect(needsFixedAnswer(question)).toBe(true);
    expect(answer(question)).toMatch(LABEL);
    expect(answer(question)).not.toMatch(PAYMENT);
  });

  test.each([
    'When can you come?',
    'How much is it per month?',
    'What is included?',
    'Is there a security deposit?',
    'Do you remove poison ivy?',
  ])('"%s" keeps its normal route', (question) => {
    expect(needsFixedAnswer(question)).toBe(false);
    expect(answer(question)).not.toMatch(LABEL);
    expect(answer(question)).not.toMatch(PAYMENT);
  });

  test('a product question about price keeps the price answer', () => {
    expect(answer('How much does the product cost?')).toMatch(/\$55\/month/);
  });
});
