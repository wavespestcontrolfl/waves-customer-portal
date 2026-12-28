const { distinctNames, shortNames, servicesPhrase, agreeWithServices, servicesForVisitSentence, countedServices, invoiceServiceName, invoiceServicePhrase, blocksForCount } = require('../services/service-phrase');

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

test.each([
  ['Hi Jo, your Waves 3 services is tomorrow, first arrival 9:00 AM-11:00 AM.', 'Hi Jo, your 3 Waves services are tomorrow, first arrival 9:00 AM-11:00 AM.'],
  ['We scheduled your Waves 3 services for Friday.', 'We scheduled your 3 Waves services for Friday.'],
  ['Your 3 services with Waves is tomorrow.', 'Your 3 services with Waves are tomorrow.'],
  ['before your Waves 3 services visit on May 1: your account shows', 'before your 3 Waves services on May 1: your account shows'],
])('a count of jobs reads naturally: %s', (body, said) => expect(agreeWithServices(body, countedServices(3))).toBe(said));

test('an email about several jobs says how many, and one about one service is unchanged', () => {
  const blocks = [{ type: 'paragraph', content: 'Your {{service_type}} visit is tomorrow.' }, { type: 'paragraph', content: 'Ahead of your upcoming {{service_type}} visit on May 1' }, { type: 'details', rows: [] }];
  const label = servicesForVisitSentence('3 services');
  const { renderTemplate } = require('../services/email-template-library');
  const text = (service_type) => renderTemplate({ template: { template_key: 'x', name: 'X' }, version: { subject: 'S', blocks }, payload: { service_type } }).text;
  expect(text(label)).toContain('Your 3 Waves services are tomorrow.');
  expect(text(label)).toContain('Ahead of your upcoming 3 Waves services on May 1');
  expect(text('Lawn Care')).toContain('Your Lawn Care visit is tomorrow.');
  expect(blocksForCount(blocks, 'Lawn Care')).toBe(blocks);
});

test('an invoice for linked jobs is named by its count, any other by its service', () => {
  expect(invoiceServiceName({ title: '3 services', service_type: 'Lawn Care' })).toBe('3 services');
  expect(invoiceServiceName({ title: 'Lawn Care — May 2026', service_type: 'Lawn Care' })).toBe('Lawn Care');
  expect(invoiceServiceName({ title: '3 services and more', service_type: null })).toBeNull();
  expect([{ title: '3 services', service_type: 'Lawn Care' }, { title: 'x', service_type: 'Lawn Care' }, { title: 'x' }].map(invoiceServicePhrase))
    .toEqual(['your 3 services', 'your Lawn Care service', 'your recent service']);
});
