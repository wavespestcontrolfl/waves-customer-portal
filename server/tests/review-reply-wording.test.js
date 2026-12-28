// Owner 2026-12-26: a reply said "Thanks for choosing us for the Pest Control" and thanked a 14-month customer for
// "years". Synthetic names only.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const Drafter = require('../services/review-reply/drafter');
const { PUBLIC_SERVICE_NAMES } = require('../services/review-reply/grounding');
const { spokenService } = require('../services/review-reply/wording');

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function pack({ text = 'Great company.', services = ['Pest Control'], tenure = 'established', relationship = 'recurring' } = {}) {
  return {
    reviewId: 'rev-1', locationId: 'sarasota', locationName: 'Sarasota',
    review: { firstName: 'Dana', rating: 5, text, hasText: true, wordCount: 2, mentionedTechNames: [], topics: [] },
    account: { relationship, tenure, serviceCategories: [], servicesPerformed: services, city: null },
    allow: { names: ['Dana'], forbiddenNames: [], cities: ['Sarasota'], digits: [], servicePhrases: services.map(norm) },
  };
}
const verdict = (body, over) => Drafter.verifyReplyDetailed(`Hi Dana,\n\n${body}\n\n${Drafter.signOffFor('Sarasota')}`, pack(over));

describe('a service is named the way a person says it', () => {
  test.each([
    'Thanks for choosing us for the Pest Control.',
    'Thanks for choosing us for Pest Control.',
    'Thanks for trusting us with the Pest Control.',
    'Glad we could help with the Pest Control.',
    'Thanks for choosing us for the pest control.',
  ])('rejected: %s', (line) => {
    expect(verdict(line)).toMatchObject({ code: 'service_wording' });
    // The reviewer's own capitals are no excuse.
    expect(verdict(line, { text: 'The Pest Control was good.' })).toMatchObject({ code: 'service_wording' });
  });
  test.each([
    'Thanks for choosing us for pest control.',
    'Glad we could help with your pest control.',
  ])('allowed: %s', (line) => { expect(verdict(line)).toBeNull(); });
  test('the company name keeps its capitals', () => {
    expect(verdict('Thanks from all of us at Waves Pest Control.', { text: 'Great pest control.' })).toBeNull();
  });
  test('a sentence may open with the service', () => {
    expect(verdict('Pest control is what we do.', { text: 'Great pest control.' })).toBeNull();
    expect(verdict('Pest Control is what we do.', { text: 'Great pest control.' })).toMatchObject({ code: 'service_wording' });
  });

  test.each(PUBLIC_SERVICE_NAMES)('every public name is offered in words the verifier accepts, or left out: %s', (name) => {
    const said = spokenService(name);
    const facts = Drafter.buildUserText(pack({ services: [name] }), [], null);
    if (!said) {
      expect(['Inspection', 'Stinging Insect']).toContain(name);
      expect(facts).not.toContain('Services we have completed');
      expect(verdict(`Thanks for choosing us for ${name.toLowerCase()}.`, { services: [name] })).toMatchObject({ code: 'service_wording' });
      return;
    }
    expect(facts).toContain(`never say how it went): ${said}`);
    expect(verdict(`Thanks for choosing us for ${said}.`, { services: [name] })).toBeNull();
    expect(verdict(`Thanks for choosing us for the ${name}.`, { services: [name] })).toMatchObject({ code: 'service_wording' });
  });
});

describe('"years" needs two full years', () => {
  const STRONG = ['Thanks for sticking with us over the years.', 'Thanks for all these years.', 'Thanks for being so loyal.', 'Thanks for another year.', 'Thanks for being a longtime customer.'];
  test.each(STRONG)('%s', (line) => {
    for (const tenure of ['new', 'established', 'long_term']) expect(verdict(line, { tenure })).toMatchObject({ code: 'unlisted_relationship_claim' });
    expect(verdict(line, { tenure: 'multi_year' })).toBeNull();
  });
  test('one to two years: "for staying with us" passes, and the reviewer\'s own "years" still counts', () => {
    expect(verdict('Thanks for staying with us.', { tenure: 'long_term' })).toBeNull();
    expect(verdict('Thanks for the years with us.', { tenure: 'long_term', text: 'We have used them for years.' })).toBeNull();
  });
  test('the prompt says the same thing the verifier checks', () => {
    const allowed = (tenure) => Drafter.buildUserText(pack({ tenure }), [], null).match(/RELATIONSHIP WORDING ALLOWED: (.*)/)[1];
    expect(allowed('long_term')).not.toMatch(/year|loyal/);
    expect(allowed('multi_year')).toMatch(/over the years/);
    expect(Drafter.buildUserText(pack({ tenure: 'long_term' }), [], null)).toContain('At most "thanks for staying with us"');
  });
});
