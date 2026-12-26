const { distinctNames, shortNames, servicesPhrase, agreeWithServices, servicesForVisitSentence } = require('../services/service-phrase');

test('one service keeps its name; several read as a list of services', () => {
  expect(servicesPhrase(['Quarterly Pest Control Service'])).toBe('Quarterly Pest Control Service');
  expect(servicesPhrase(['A Service', 'B'])).toBe('A and B services');
  expect(servicesPhrase(['A', 'B', 'C Service'])).toBe('A, B and C services');
  expect(servicesPhrase(['A', 'Pest Re-Service'])).toBe('A and Pest Re-Services');
});

test('a name another one already contains is said once, and the placeholder never', () => {
  expect(distinctNames(['service', 'Pest Control', 'Quarterly Pest Control', 'pest control', '', null])).toEqual(['Quarterly Pest Control']);
  expect(shortNames(['Lawn Care Service', 'Pest'])).toEqual(['Lawn Care', 'Pest']);
});

test.each([
  ['your A and B services with Waves is booked for May 1.', 'your A and B services with Waves are booked for May 1.'],
  ['your Waves A and B services is tomorrow. Waves is glad.', 'your Waves A and B services are tomorrow. Waves is glad.'],
  ['We scheduled your Waves A and B services for May 1.', 'We scheduled your Waves A and B services for May 1.'],
])('the verb agrees: %s', (body, said) => expect(agreeWithServices(body, 'A and B services')).toBe(said));

test('one service is never rewritten', () => {
  expect(agreeWithServices('your A Service with Waves is booked.', 'A Service')).toBe('your A Service with Waves is booked.');
  expect(agreeWithServices(null, 'A and B services')).toBeNull();
});

test('the emails say "Your A and B visit is confirmed"', () => {
  expect(servicesForVisitSentence('A and B services')).toBe('A and B');
  expect(servicesForVisitSentence('A and Pest Re-Services')).toBe('A and Pest Re-Service');
  expect(servicesForVisitSentence('Quarterly Pest Control Service')).toBe('Quarterly Pest Control Service');
});
