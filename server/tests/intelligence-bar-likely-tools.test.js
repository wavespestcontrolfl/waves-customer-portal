process.env.GATE_IB_PLATFORM = 'true';
const registry = require('../services/intelligence-bar/action-registry');
const { likelyTools, INTENTS, MAX_LIKELY } = require('../services/intelligence-bar/likely-tools');

const scope = { role: 'admin', context: 'dispatch', fullAccess: true };
const pick = (prompt, extra = {}) => likelyTools({ prompt, scope, ...extra }).map(d => d.name);

test('every tool named in the word list exists', () => {
  for (const name of INTENTS.flatMap(([, names]) => names)) expect(registry.actions.has(name) ? name : `missing: ${name}`).toBe(name);
});

test.each([
  ['Where is the truck right now?', 'get_truck_status'],
  ['Write a text message to her', 'send_sms'],
  ['Did she send us an email?', 'search_emails'],
  ['When did we last talk to Jon Sampel?', 'get_customer_history'],
  ['What did they say about the fence', 'get_customer_history'],
  ['Which email is right', 'get_customer_history'],
  ['Where do things stand with Jon Sampel', 'get_customer_history'],
  ['Remember that we hold these bills', 'remember_customer_decision'],
  ['Turn the gate off for the voice assistant', 'set_railway_gate'],
])('%s -> %s', (prompt, name) => expect(pick(prompt)).toContain(name));

test.each(['How much Arena goes in half a gallon?', "What's the Arena rate"])('%s: a rate question finds the product lookup on a page without it', (prompt) => {
  expect(likelyTools({ prompt, scope: { ...scope, context: 'customers' } }).map(d => d.name)).toContain('get_product_info');
  expect(registry.initialTools('dispatch', scope).map(t => t.name)).toContain('get_product_info');
});

test.each(["What's our policy on time off?", 'What are the paid holidays'])('%s: a company-rule question finds the staff documents', (prompt) => {
  expect(likelyTools({ prompt, scope: { ...scope, context: 'customers' } }).map(d => d.name)).toContain('search_staff_documents');
});

test('a gate code question does not offer the switch tools', () => {
  expect(pick('What is the gate code for this house?')).toEqual([]);
});

test('a short follow-up is read together with the question before it; a long one is not', () => {
  const conversationHistory = [{ role: 'user', content: 'Where did the truck go?' }, { role: 'assistant', content: 'To Venice.' }];
  expect(pick('And yesterday?', { conversationHistory })).toContain('get_truck_trips');
  expect(pick('Now a new thing that has nothing at all to do with what I asked before it', { conversationHistory })).toEqual([]);
});

test('never more than the cap, never a tool the page has, never one this login may not use', () => {
  const everything = 'stop the text, email her, bill the payer, call me, turn on the gate, merged prs, stripe payment, truck, family';
  const names = pick(everything);
  expect(names).toHaveLength(MAX_LIKELY);
  const onPage = new Set(registry.initialTools('dispatch', scope).map(t => t.name));
  expect(names.some(name => onPage.has(name))).toBe(false);
  const office = { ...scope, fullAccess: false };
  for (const { name } of likelyTools({ prompt: 'turn off the gate', scope: office })) expect(registry.allowed(registry.actions.get(name), office)).toBe(true);
  for (const context of ['tech', 'agent_estimate']) expect(likelyTools({ prompt: everything, scope: { ...scope, context } })).toEqual([]);
});
