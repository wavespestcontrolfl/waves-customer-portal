// Owner ruling 2026-09-27: on an estimate without estimate-wide terms, every
// guarantee question gets the deterministic per-service answer. A live model
// must never decide which service a question means (Codex #4982: "What
// warranty did I buy?" reached the models, whose answers were not checked
// against guarantees.serviceTerms).
jest.mock('../services/llm/call', () => ({ dispatch: jest.fn() }));

const { dispatch } = require('../services/llm/call');
const { answerEstimateQuestion } = require('../services/estimate-assistant');

const BOND = 'Purchased termite bond: 5-year term covering re-treatment and repair of new subterranean termite damage, up to $1,000,000 in total.';

describe('Ask Waves routes guarantee questions before the live models', () => {
  beforeEach(() => {
    dispatch.mockReset();
    dispatch.mockResolvedValue({ ok: true, text: 'model answer' });
  });

  test('a termite estimate answers deterministically, with each service under its own name', async () => {
    const result = await answerEstimateQuestion({
      database: null,
      question: 'What warranty did I buy?',
      estimate: { id: 'synthetic-estimate', status: 'sent', monthly_total: 38 },
      estData: { result: { recurring: { services: [
        { service: 'termite_bond', name: 'Termite Bond (5-Year Term)', annual: 216 },
        { service: 'rodent_bait', name: 'Rodent Bait Stations', monthly: 20 },
      ] } } },
      noGuaranteeClaims: true,
    });
    expect(result.source).toBe('fallback');
    expect(dispatch).not.toHaveBeenCalled();
    expect(result.answer).toContain(`Termite Bond: ${BOND}`);
  });

  test.each([
    'What happens if the termites come back?',
    'Will you treat them again if they return?',
    'What coverage comes with this?',
    // Adjectival and pronoun forms (Codex #4982): a terse model reply such as
    // "Yes, it is" would carry no claim wording for the output guard to see.
    'Is this guaranteed?',
    'Am I covered?',
    'Is it warrantied?',
    'What if they come back?',
    // Named guarantee terms beside scheduling or "how much" wording.
    'Is my next visit covered by the warranty?',
    'How much warranty coverage do I get?',
  ])('recurrence wording is routed too: %s', async (question) => {
    const result = await answerEstimateQuestion({
      database: null,
      question,
      estimate: { id: 'synthetic-estimate', status: 'sent', monthly_total: 38 },
      estData: { result: { recurring: { services: [
        { service: 'termite_bond', name: 'Termite Bond (5-Year Term)', annual: 216 },
      ] } } },
      noGuaranteeClaims: true,
    });
    expect(result.source).toBe('fallback');
    expect(dispatch).not.toHaveBeenCalled();
    expect(result.answer).toContain(`Termite Bond: ${BOND}`);
  });

  const ask = (services, question) => answerEstimateQuestion({
    database: null, question, estimate: { id: 'synthetic-estimate', status: 'sent', monthly_total: 38 },
    estData: { result: { recurring: { services } } }, noGuaranteeClaims: true,
  });
  const WITH_BOND = [{ service: 'termite_bond', name: 'Termite Bond (5-Year Term)', annual: 216 }];
  const WITHOUT_BOND = [{ service: 'termite_bait', name: 'Termite Bait Stations', monthly: 35 }];

  test.each(['Will you repair termite damage?', 'Do you fix wood they ate?', 'If there is damage, who repairs it?', 'Will you pay for the damage?', 'Are repairs included?', 'Do you cover termite damage?', 'How much will you pay for termite damage?', 'How much will you pay for repairs?', 'How much of the repair cost is covered?', 'How much will the bond pay for repairs?', 'Will you fix my house if termites eat it?', 'Will you replace wood eaten by termites?', 'How much is the repair deductible on the bond?', 'What is the repair cost limit on this bond?', 'Will you fix my floors if termites eat them?', 'How much is the deductible?'])('repair is a term of the bond only: %s', async (question) => {
    expect((await ask(WITH_BOND, question)).answer).toContain(`Termite Bond: ${BOND}`);
    const without = await ask(WITHOUT_BOND, question);
    expect(without.source).toBe('fallback');
    expect(without.answer).not.toMatch(/repair/i);
    expect(dispatch).not.toHaveBeenCalled();
  });

  test.each(['How much does the repair bond cost?', 'What is the price of the repair warranty?'])('the price of the bond is still a price question: %s', async (question) => {
    await ask(WITH_BOND, question);
    expect(dispatch).toHaveBeenCalled();
  });

  test('a right price that calls the bond by its name is served; one that adds a repair promise is not', async () => {
    const price = 'The 5-year repair bond costs $54 per application.';
    dispatch.mockResolvedValue({ ok: true, text: price });
    expect((await ask(WITH_BOND, 'How much does the repair bond cost?')).answer).toBe(price);
    dispatch.mockResolvedValue({ ok: true, text: `${price} It repairs everything.` });
    expect((await ask(WITH_BOND, 'How much does the repair bond cost?')).source).toBe('fallback');
  });

  test.each(['We repair all termite damage.', 'Yes, repairs are included up to $1,000,000.', 'Yes, we cover up to $1,000,000 in termite damage.', 'Yes, we replace the wood for free.'])('a model answer that promises repair is never served: %s', async (text) => {
    dispatch.mockResolvedValue({ ok: true, text });
    const result = await ask(WITHOUT_BOND, 'Tell me about the company.');
    expect(dispatch).toHaveBeenCalled();
    expect(result.source).toBe('fallback');
    expect(result.answer).not.toMatch(/repair/i);
  });

  test.each(['trenching', 'foam_drill', 'bora_care'])('a termite job under its own name is guarded too: %s', async (service) => {
    const args = {
      database: null,
      estimate: { id: 'synthetic-estimate', status: 'sent', onetime_total: 900 },
      pricingBundle: { anchorOneTimePrice: 900, oneTimeBreakdown: { items: [{ service, label: 'Perimeter work', amount: 900 }] } },
      serviceMode: 'one_time',
    };
    expect((await answerEstimateQuestion({ ...args, question: 'Do you repair damage?' })).source).toBe('fallback');
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockResolvedValue({ ok: true, text: 'Yes, we repair the damage for free.' });
    const result = await answerEstimateQuestion({ ...args, question: 'Tell me about the company.' });
    expect(dispatch).toHaveBeenCalled();
    expect(result.answer).not.toMatch(/repair/i);
  });

  test.each(['Is a damaged bait station safe around my dog?', 'Can a damaged station hurt my dog?', 'Is a damaged bait station toxic?', 'Can a damaged bait station poison my dog?', 'Will the chemicals damage my plants?', 'What precautions should I take if a bait station is damaged?'])('a damaged station is a safety question, not a warranty one: %s', async (question) => {
    const { answer } = await ask(WITHOUT_BOND, question);
    expect(answer).not.toMatch(/no guarantee/i);
  });

  test('a company question that names no guarantee still reaches the model', async () => {
    const result = await answerEstimateQuestion({
      database: null,
      question: 'Are you licensed and bonded?',
      estimate: { id: 'synthetic-estimate', status: 'sent', monthly_total: 38 },
      estData: { result: { recurring: { services: [
        { service: 'termite_bond', name: 'Termite Bond (5-Year Term)', annual: 216 },
      ] } } },
      noGuaranteeClaims: true,
    });
    expect(dispatch).toHaveBeenCalled();
    expect(result.answer).toBe('model answer');
  });

  test('a model answer that makes a plan-terms claim is never served on a termite estimate', async () => {
    dispatch.mockResolvedValue({ ok: true, text: 'Absolutely, our money-back guarantee covers the whole plan.' });
    const args = {
      database: null,
      question: 'Tell me about this plan',
      estimate: { id: 'synthetic-estimate', status: 'sent', monthly_total: 38 },
      estData: { result: { recurring: { services: [
        { service: 'termite_bait', name: 'Termite Bait Monitoring', mo: 38 },
      ] } } },
      noGuaranteeClaims: true,
    };
    const guarded = await answerEstimateQuestion(args);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(guarded.source).toBe('fallback');
    expect(guarded.answer).not.toMatch(/money-back/i);
    // A model answer without such a claim is served as usual.
    dispatch.mockResolvedValue({ ok: true, text: 'The plan monitors bait stations around your home.' });
    const served = await answerEstimateQuestion(args);
    expect(served).toEqual({ answer: 'The plan monitors bait stations around your home.', source: 'openai' });
  });

  test('a one-time non-pest job has no terms of its own: guarded the same way', async () => {
    const args = {
      database: null,
      estimate: { id: 'synthetic-estimate', status: 'sent', onetime_total: 200 },
      pricingBundle: { anchorOneTimePrice: 200, oneTimeBreakdown: { items: [
        { service: 'rodent_trapping', label: 'Rodent Trapping', amount: 200 },
      ] } },
      serviceMode: 'one_time',
    };
    const routed = await answerEstimateQuestion({ ...args, question: 'Is there a callback if they come back?' });
    expect(routed.source).toBe('fallback');
    expect(dispatch).not.toHaveBeenCalled();
    expect(routed.answer).not.toMatch(/30-day callback/i);

    dispatch.mockResolvedValue({ ok: true, text: 'Yes, this includes a 30-day callback period.' });
    const guarded = await answerEstimateQuestion({ ...args, question: 'Tell me about the trapping' });
    expect(guarded.source).toBe('fallback');
    expect(guarded.answer).not.toMatch(/30-day callback/i);
  });

  test('a one-time pest job keeps its callback period and its model path', async () => {
    const result = await answerEstimateQuestion({
      database: null,
      question: 'Tell me about the treatment',
      estimate: { id: 'synthetic-estimate', status: 'sent', onetime_total: 150 },
      pricingBundle: { anchorOneTimePrice: 150, oneTimeBreakdown: { items: [
        { service: 'one_time_pest', label: 'One-Time Pest Control', amount: 150 },
      ] } },
      serviceMode: 'one_time',
    });
    expect(result.source).toBe('openai');
  });

  test('an ordinary pest plan still reaches the live model', async () => {
    const result = await answerEstimateQuestion({
      database: null,
      question: 'What warranty did I buy?',
      estimate: { id: 'synthetic-estimate', status: 'sent', monthly_total: 55 },
      pricingBundle: { frequencies: [{ key: 'quarterly', monthly: 55,
        included: [{ service: 'pest_control', label: 'Pest Control' }] }] },
    });
    expect(result.source).toBe('openai');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
