/**
 * The duplicates agent and its email (live Postgres). The model only proposes: a tie is written when the records
 * themselves back it, a person's answer always stands, and the email still comes when the agent or a check did not.
 * Made-up records.
 */
const SKIP = !process.env.DATABASE_URL;
const { withoutIds } = require('./helpers/without-ids');
const maybeDescribe = SKIP ? describe.skip : describe;

jest.setTimeout(60000);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const GATES = ['GATE_DUPLICATES_SAME_ADDRESS', 'GATE_DUPLICATES_SAME_NAME'];
const QUOTE = 'the tenant Marlon lets the technician in';
const NOTE = `Grace owns the house and said ${QUOTE} on service days.`;

maybeDescribe('the duplicates agent (live Postgres)', () => {
  let db;
  let Home;
  let Agent;
  let Email;
  let kinds;
  let serial = 0;
  const made = [];
  const saved = {};

  beforeAll(() => {
    // It clears the agent's runs, its alerts and the email marker, so never on a database somebody uses.
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    GATES.forEach((gate) => { saved[gate] = process.env[gate]; process.env[gate] = 'true'; });
    db = require('../models/db');
    Home = require('../services/home-people');
    Agent = require('../services/duplicates-agent');
    Email = require('../services/duplicates-agent-email');
    kinds = require('../services/duplicate-bell-kinds').DUPLICATE_KINDS;
  });
  const clear = async () => {
    await db('notifications').whereRaw("metadata->>'opsJob' = 'duplicates-agent' OR metadata->>'dedupeKey' LIKE 'customer-duplicate:%'").del();
    await db('ops_email_send_state').whereRaw("starts_with(email_key, 'duplicates-agent-email')").del();
    await db('customer_duplicate_dismissals').whereIn('customer_id_a', made).orWhereIn('customer_id_b', made).del();
    await db('call_log').whereIn('customer_id', made).del();
    await db('conversations').whereIn('customer_id', made).del();
    await db('scheduled_services').whereIn('customer_id', made).whereNotNull('recurring_parent_id').del();
    await db('scheduled_services').whereIn('customer_id', made).del();
    await db('customers').whereIn('id', made).del();
  };
  const clearMail = () => db('ops_email_send_state').whereRaw("starts_with(email_key, 'duplicates-agent-email')").del();
  afterEach(async () => {
    jest.restoreAllMocks();
    delete process.env.DUPLICATES_EMAIL_DISABLED;
    await clear();
  });
  afterAll(async () => {
    GATES.forEach((gate) => { if (saved[gate] === undefined) delete process.env[gate]; else process.env[gate] = saved[gate]; });
    await db.destroy();
  });

  async function customer(first, last, street) {
    serial += 1;
    const address = { address_line1: street, city: 'Bradenton', state: 'FL', zip: '34202' };
    const [{ id }] = await db('customers').insert({ first_name: first, last_name: last, phone: `+1555557${7000 + serial}`, active: true, pipeline_stage: 'new_lead', ...address }).returning('id');
    made.push(id);
    await db('customer_properties').where({ customer_id: id }).del();
    await db('customer_properties').insert({ customer_id: id, ...address, is_primary: true, active: true, address_key: require('../services/customer-properties').addressKey(address) });
    return id;
  }
  async function pair({ names = [['Grace', 'Agentfixture'], ['Marlon', 'Otherfixture']], streets, propertyType, note = NOTE } = {}) {
    const street = `${7000 + serial} Example Agent Way`;
    const [homeId, personId] = [await customer(...names[0], streets?.[0] ?? street), await customer(...names[1], streets?.[1] ?? street)];
    if (propertyType) await db('customer_properties').whereIn('customer_id', [homeId, personId]).update({ property_type: propertyType });
    if (note) await db('call_log').insert({ customer_id: homeId, direction: 'inbound', status: 'completed', from_phone: '+15555570001', to_phone: '+15555570002', call_summary: note });
    return { homeId, personId, role: 'tenant', quote: QUOTE };
  }
  const run = (ties, patch = {}) => ({ readPairs: ties.length, model: 'ok', write: true, ties, ...patch });
  const leaveRun = (value, at = new Date()) => db('notifications').insert({
    recipient_type: 'admin', category: 'system', title: 'Daily duplicates check', body: 'x', created_at: at, done_at: at, done_by: 'ops-bells', metadata: JSON.stringify({ opsJob: 'duplicates-agent', run: value }),
  });
  const live = ({ homeId }) => db('home_people').where({ customer_id: homeId }).whereNull('removed_at').first();
  const mailer = () => ({ isConfigured: () => true, sendOne: jest.fn(async () => {}) });

  test('writes a tie the notes and the saved address back, with the quote and as the agent', async () => {
    const tie = await pair();
    expect(await Agent.applyAgentTies(run([tie]))).toEqual({ tied: 1, refused: [], failed: 0 });
    expect(await live(tie)).toMatchObject({ person_customer_id: tie.personId, role: 'tenant', source: 'agent', set_by: 'duplicates-agent', quote: QUOTE });
  });

  test.each([
    ['the line is not in their notes', { note: 'Grace asked about ants in the kitchen today.' }, 'no_quote'],
    ['the line is there but says nothing of who they are', { note: 'Grace reported an excessive amount of spider webs on the patio.', quote: 'an excessive amount of spider webs on the patio' }, 'no_quote'],
    ['the line is about somebody else', { note: 'Another caller asked if the tenant next door pays for the visit.', quote: 'the tenant next door pays for the visit' }, 'no_quote'],
    ['the line does not fit the role', { note: 'Grace said her husband Marlon is home on service days.', quote: 'her husband Marlon is home on service days' }, 'no_quote'],
    ['the line says tenant and the role is owner', { role: 'owner' }, 'no_quote'],
    ['the line calls the other one the owner', { role: 'owner', note: 'Grace is the owner and Marlon is the tenant.', quote: 'Grace is the owner and Marlon is the tenant' }, 'no_quote'],
    ['the husband in the line is a third person', { role: 'household', note: 'Grace said her husband Edgar will be home.', quote: 'Grace said her husband Edgar will be home' }, 'no_quote'],
    ['the person only called the tenant', { note: 'Marlon called the tenant about ants.', quote: 'Marlon called the tenant about ants' }, 'no_quote'],
    ['the new tenant is put down as a past resident', { role: 'past_resident', note: 'Marlon is the new tenant there.', quote: 'Marlon is the new tenant there' }, 'no_quote'],
    ['the former tenant is put down as the tenant', { note: 'The former tenant Marlon called.', quote: 'The former tenant Marlon called' }, 'no_quote'],
    ['a record has no last name and the line names nobody', { names: [['Grace', 'Agentfixture'], ['Marlon', null]], note: 'The tenant next door pays for the visit.', quote: 'The tenant next door pays for the visit.' }, 'no_quote'],
    ['the line names only the other one', { note: 'Grace called about her tenant next door.', quote: 'Grace called about her tenant next door' }, 'no_quote'],
    ['two condos have no unit saved', { propertyType: 'condo' }, 'two_addresses'],
    ['two apartments have no unit saved', { propertyType: 'apartment' }, 'two_addresses'],
    ['two units of a small building have no unit saved', { propertyType: 'multi_family' }, 'two_addresses'],
    ['a comma stands between the other one\'s role and the name', { note: 'Grace is the tenant, Marlon is the owner.', quote: 'Grace is the tenant, Marlon is the owner.' }, 'no_quote'],
    ['the person is the one with a tenant', { note: 'Marlon has a new tenant named Grace.', quote: 'Marlon has a new tenant named Grace.' }, 'no_quote'],
    ['the person rents it out', { note: 'Marlon rents to Grace since May.', quote: 'Marlon rents to Grace since May.' }, 'no_quote'],
    ['the other one rents from the person', { note: 'Grace rents from Marlon since May.', quote: 'Grace rents from Marlon since May.' }, 'no_quote'],
    ['the person is the son of the owner', { role: 'owner', note: "Marlon is the owner's son.", quote: "Marlon is the owner's son." }, 'no_quote'],
    ['two sentences speak of two things', { role: 'household', note: 'Grace is the mother of Edgar. Marlon is the landlord.', quote: 'Grace is the mother of Edgar. Marlon is the landlord.' }, 'no_quote'],
    ['the roommate is a former one', { role: 'household', note: 'Grace said her former roommate Marlon moved out last month.', quote: 'her former roommate Marlon moved out last month' }, 'no_quote'],
    ['the line says what they were', { note: 'Marlon was the tenant before moving out.', quote: 'Marlon was the tenant before moving out.' }, 'no_quote'],
    ['the saved address has no street', { streets: ['', ''] }, 'two_addresses'],
    ['the line gives them a tenant of their own', { note: 'Marlon called about his tenant.', quote: 'Marlon called about his tenant.' }, 'no_quote'],
    ['the line is about the tenant of the person', { note: "Marlon's tenant pays for the visit.", quote: "Marlon's tenant pays for the visit." }, 'no_quote'],
    ['the line calls the other one the tenant', { note: 'Grace, the tenant, called Marlon.', quote: 'Grace, the tenant, called Marlon.' }, 'no_quote'],
    ['the line speaks of a single family home', { role: 'household', note: 'Grace asked about a single family home.', quote: 'Grace asked about a single family home.' }, 'no_quote'],
    ['the quote leaves out the "not" before it', { note: 'It is not true that the tenant Marlon lets us in.', quote: 'the tenant Marlon lets us in' }, 'no_quote'],
    ['the quote leaves out the "former" before it', { note: 'The former tenant Marlon called today.', quote: 'tenant Marlon called today' }, 'no_quote'],
    ['they share a first name', { names: [['Marlon', null], ['Marlon', 'Otherfixture']] }, 'same_name'],
    ['the line says they are not', { note: 'Marlon is not the tenant.', quote: 'Marlon is not the tenant.' }, 'no_quote'],
    ['their notes say nothing', { note: null }, 'no_quote'],
    ['they have one name, like a father and son', { names: [['Grace', 'Agentfixture'], ['Grace', 'Agentfixture']] }, 'same_name'],
    ['they have two addresses', { streets: ['7900 Example Agent Way', '7901 Example Agent Way'] }, 'two_addresses'],
  ])('writes nothing when %s', async (_why, about, code) => {
    const tie = { ...await pair(about), ...(about.quote && { quote: about.quote }), ...(about.role && { role: about.role }) };
    expect(await Agent.applyAgentTies(run([tie]))).toEqual({ tied: 0, refused: [code], failed: 0 });
    expect(await live(tie)).toBeUndefined();
    expect(await db('customer_duplicate_dismissals').whereIn('customer_id_a', [tie.homeId, tie.personId])).toEqual([]);
  });

  test('a scrap of a quote, a merged record and a role that does not exist are refused, and the next tie is still written', async () => {
    const [scrap, gone, badRole, good] = [await pair(), await pair(), await pair(), await pair()];
    await db('customers').where({ id: gone.personId }).update({ deleted_at: new Date() });
    const result = await Agent.applyAgentTies(run([{ ...scrap, quote: 'the tenant' }, gone, { ...badRole, role: 'boss' }, good]));
    expect(result).toEqual({ tied: 1, refused: ['no_quote', 'gone', 'bad_role'], failed: 0 });
    expect(await live(good)).toBeTruthy();
  });

  test.each([
    ['tenant', 'Grace is the owner and Marlon is the new tenant.'], ['household', 'Grace said her husband Marlon will be home.'],
    ['household', 'Marlon, her husband, will be home.'], ['owner', 'Marlon owns the house Grace asked about.'], ['past_resident', 'Marlon moved out in September.'],
    ['property_manager', 'The property manager is Marlon, call them first.'], ['lender', 'Marlon, loan officer at Example Bank, asked for the report.'], ['other', 'Her realtor Marlon will meet us there.'], ['tenant', 'Marlon rents from Grace since May.'],
  ])('writes a %s tie from "%s"', async (role, note) => {
    const tie = { ...await pair({ note }), role, quote: note };
    expect(await Agent.applyAgentTies(run([tie]))).toEqual({ tied: 1, refused: [], failed: 0 });
    expect(await live(tie)).toMatchObject({ role });
  });

  test('a deleted lead is no proof', async () => {
    const tie = { ...await pair({ note: null }), quote: 'The tenant Marlon lets us in.' };
    const [lead] = await db('leads').insert({ customer_id: tie.homeId, first_name: 'Grace', phone: '+15555570001', lead_synopsis: tie.quote, deleted_at: new Date() }).returning('id');
    const first = await Agent.applyAgentTies(run([tie]));
    await db('leads').where({ id: lead.id }).update({ deleted_at: null });
    const second = await Agent.applyAgentTies(run([tie]));
    await db('leads').where({ id: lead.id }).del();
    expect([first.tied, second.tied]).toEqual([0, 1]);
  });

  test('an answer a person gave stands, however the ids are written', async () => {
    const tie = await pair();
    const [a, b] = [tie.homeId, tie.personId].sort();
    await db('customer_duplicate_dismissals').insert({ customer_id_a: a, customer_id_b: b, reason: null, created_by: 'admin:Fixture' });
    for (const [homeId, personId] of [[a.toUpperCase(), b], [a, b.toUpperCase()]]) {
      expect(await Agent.applyAgentTies(run([{ ...tie, homeId, personId, role: 'other', quote: QUOTE }]))).toMatchObject({ tied: 0 });
    }
    expect(await live(tie)).toBeUndefined();
  });

  test('with writing off, a failed reading, or no run, it writes nothing', async () => {
    const tie = await pair();
    expect(await Agent.applyAgentTies(run([tie], { write: 'false' }))).toEqual({ tied: 0, refused: [], failed: 0 });
    expect(await Agent.applyAgentTies(run([tie], { model: 'Claude did not answer' }))).toEqual({ tied: 0, refused: [], failed: 0 });
    expect(await Agent.applyAgentTies(run([tie], { write: false }))).toEqual({ tied: 0, refused: [], failed: 0 });
    expect(await Agent.applyAgentTies(null)).toEqual({ tied: 0, refused: [], failed: 0 });
    expect(await live(tie)).toBeUndefined();
  });

  test('a tie a person removed or corrected is never put back, and both count as its mistakes', async () => {
    const [removed, corrected] = [await pair(), await pair()];
    await Agent.applyAgentTies(run([removed, corrected]));
    await Home.removeHomePerson({ customerId: removed.homeId, otherId: removed.personId, removedBy: 'admin:Fixture' });
    await Home.setHomePerson({ ...corrected, role: 'household', setBy: 'admin:Fixture' });
    expect(await Agent.applyAgentTies(run([removed, corrected]))).toEqual({ tied: 0, refused: ['person_decided'], failed: 0 });
    expect(await live(corrected)).toMatchObject({ role: 'household', source: 'person' });
    const { text } = await Email.runDuplicatesEmail({ mailer: mailer() });
    expect(text.match(/A person changed it/g)).toHaveLength(2);
    expect(text).toContain('So far: 2 links made, 2 corrected by a person.');
    expect(text).not.toContain('Done for you');
  });

  test('a busy day: writes the ties, then names them with the reason, and lists what needs a tap', async () => {
    const tie = await pair();
    const waiting = await pair({ names: [['Ann', 'Waitfixture'], ['Bob', 'Waitother']] });
    const id = [waiting.homeId, waiting.personId].sort().join(':');
    await db('notifications').insert({ recipient_type: 'admin', category: 'customer', title: 'x', body: 'y', metadata: JSON.stringify({ dedupeKey: `customer-duplicate:${id}` }) });
    await leaveRun(run([tie], { readPairs: 2 }));
    const post = mailer();
    const { subject, text, html } = await Email.runDuplicatesEmail({ mailer: post });
    expect(subject).toMatch(/: 1 needs your answer, 1 done for you$/);
    expect(text).toContain('Linked Marlon Otherfixture to the home of Grace Agentfixture: tenant');
    expect(text).toContain(`They are still two customers. Our notes say: "${QUOTE}"`);
    expect(text).toMatch(/Needs your answer\n- .*Wait(fixture|other)/);
    expect(text).toContain('- Customers: 1');
    expect(html).toContain(`customerId=${tie.homeId}`);
    expect(post.sendOne).toHaveBeenCalledWith(expect.objectContaining({ to: 'contact@wavespestcontrol.com', subject }));
  });

  test('names the neighborhoods where staff found a code right or wrong, never the code', async () => {
    const { homeId } = await pair();
    const [{ id: neighborhoodId }] = await db('neighborhoods').insert({ name: 'Fixture Bay', county: 'Manatee', match_key: `manatee|fixture ${homeId}`, source: 'office', active: true, subdivision_names: '[]' }).returning('id');
    const [visit] = await db('scheduled_services').insert({ customer_id: homeId, scheduled_date: '2026-12-24', service_type: 'Quarterly Pest Control', status: 'completed' }).returning('id');
    for (const [code, worked] of [['737373', true], ['848484', false]]) {
      const [entry] = await db('neighborhood_access').insert({ neighborhood_id: neighborhoodId, gate_label: 'Main gate', access_type: 'keypad', code, status: 'active', source: 'office' }).returning('id');
      await db('gate_code_results').insert({ neighborhood_access_id: entry.id, scheduled_service_id: visit.id, code, stop: 'fixture stop', worked });
    }
    await leaveRun(run([]));
    const { text } = await Email.runDuplicatesEmail({ mailer: mailer() });
    await db('neighborhoods').where({ id: neighborhoodId }).del();
    expect(text).toMatch(/Gate codes tried by staff\n- Fixture Bay: 1 code did not work\n.*\n- Fixture Bay: 1 code worked\n/);
    expect(withoutIds(text)).not.toMatch(/737373|848484/);
  });

  test('a second run the same day sends nothing', async () => {
    const post = mailer();
    expect((await Email.runDuplicatesEmail({ mailer: post })).sent).toBe(true);
    expect(await Email.runDuplicatesEmail({ mailer: post })).toEqual({ skipped: 'already_sent' });
    expect(post.sendOne).toHaveBeenCalledTimes(1);
  });

  test('says the agent did not run, even when it ran yesterday', async () => {
    await leaveRun(run([]), new Date(Date.now() - 26 * 3600 * 1000));
    const { subject, text } = await Email.runDuplicatesEmail({ mailer: mailer() });
    expect(subject).toContain('the agent did not run');
    expect(text).toContain('The agent did not run this morning');
  });

  test('a check that breaks is named and never reads as nothing found', async () => {
    await leaveRun(run([]));
    jest.spyOn(kinds[0], 'load').mockRejectedValue(new Error('made-up failure'));
    const { subject, text } = await Email.runDuplicatesEmail({ mailer: mailer() });
    expect(subject).toContain('1 check could not run');
    expect(text).toMatch(/Could not check\n- Customers/);
    expect(text).not.toContain('Nothing new was entered twice');
  });

  test('what a broken check missed is told the next day', async () => {
    const tie = await pair();
    await leaveRun(run([tie]));
    const spy = jest.spyOn(kinds[0], 'load').mockRejectedValue(new Error('made-up failure'));
    await Email.runDuplicatesEmail({ mailer: mailer() });
    spy.mockRestore();
    const next = new Date(Date.now() + 24 * 3600 * 1000);
    expect((await Email.runDuplicatesEmail({ now: next, mailer: mailer() })).text).toContain('Linked Marlon Otherfixture');
  });

  test('a link that could not be saved, or a run that read nothing, never reads as all fine', async () => {
    const tie = await pair();
    await leaveRun(run([tie]));
    const spy = jest.spyOn(require('../services/customer-address-match'), 'pairCustomersAtSameAddress').mockImplementation(() => { throw new Error('made-up failure'); });
    const failed = await Email.runDuplicatesEmail({ mailer: mailer() });
    spy.mockRestore();
    expect(failed.subject).toContain('1 check could not run');
    expect(failed.text).toMatch(/Could not check\n- Saving 1 link/);
    await clearMail();
    await leaveRun(run([], { model: 'the Mac was short of memory' }));
    const idle = await Email.runDuplicatesEmail({ mailer: mailer() });
    expect(idle.subject).toContain('the agent read nothing');
    expect(idle.worthSending).toBe(true);
  });

  test('a link is told once: not again in the next email', async () => {
    const tie = await pair();
    await leaveRun(run([tie]));
    const [first] = [await Email.runDuplicatesEmail({ mailer: mailer() })];
    expect(first.text).toContain('Linked Marlon Otherfixture');
    const next = new Date(Date.now() + 24 * 3600 * 1000);
    expect((await Email.runDuplicatesEmail({ now: next, mailer: mailer() })).text).not.toContain('Linked Marlon Otherfixture');
  });

  test('many new ones at once, rung as one alert, are named as new', async () => {
    await leaveRun(run([]));
    await db('notifications').insert({ recipient_type: 'admin', category: 'customer', title: 'x', body: 'y', created_at: new Date(Date.now() - 9 * 864e5), metadata: JSON.stringify({ dedupeKey: 'attention-group:home-saved-twice', itemKeys: ['a', 'b'], rungAt: new Date().toISOString() }) });
    jest.spyOn(kinds.find((kind) => kind.prefix === 'home-saved-twice:'), 'load').mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    const { text } = await Email.runDuplicatesEmail({ mailer: mailer() });
    await db('notifications').whereRaw("metadata->>'dedupeKey' = 'attention-group:home-saved-twice'").del();
    expect(text).toContain('- Homes saved twice: several, in one alert');
    expect(text).toMatch(/^2 need your answer\./);
    expect(text).toMatch(/- 2 more homes are saved twice\n {2}Open: \S+\/admin\/customers\n/);
  });

  test('a pair nobody answered goes quiet after two weeks, until one of them calls', async () => {
    const old = await pair({ names: [['Ann', 'Quietfixture'], ['Bob', 'Quietother']], note: null });
    const id = [old.homeId, old.personId].sort().join(':');
    await db('notifications').insert({ recipient_type: 'admin', category: 'customer', title: 'x', body: 'y', created_at: new Date(Date.now() - 20 * 864e5), metadata: JSON.stringify({ dedupeKey: `customer-duplicate:${id}` }) });
    await leaveRun(run([]));
    expect((await Email.runDuplicatesEmail({ mailer: mailer() })).text).not.toMatch(/Quiet(fixture|other)/);
    await db('ops_email_send_state').whereRaw("starts_with(email_key, 'duplicates-agent-email')").del();
    await db('call_log').insert({ customer_id: old.personId, direction: 'outbound', status: 'completed', from_phone: '+15555570002', to_phone: '+15555570001' });
    expect((await Email.runDuplicatesEmail({ mailer: mailer() })).text).not.toMatch(/Quiet(fixture|other)/);
    await db('ops_email_send_state').whereRaw("starts_with(email_key, 'duplicates-agent-email')").del();
    await db('call_log').insert({ customer_id: old.personId, direction: 'inbound', status: 'completed', from_phone: '+15555570001', to_phone: '+15555570002' });
    expect((await Email.runDuplicatesEmail({ mailer: mailer() })).text).toMatch(/Quiet(fixture|other)/);
  });

  test('an alert that came back is new again, not an old quiet one', async () => {
    const back = await pair({ names: [['Ann', 'Quietfixture'], ['Bob', 'Quietother']], note: null });
    const id = [back.homeId, back.personId].sort().join(':');
    await db('notifications').insert({ recipient_type: 'admin', category: 'customer', title: 'x', body: 'y', created_at: new Date(Date.now() - 40 * 864e5), metadata: JSON.stringify({ dedupeKey: `customer-duplicate:${id}`, rungAt: new Date().toISOString() }) });
    await leaveRun(run([]));
    const { text } = await Email.runDuplicatesEmail({ mailer: mailer() });
    expect(text).toMatch(/Quiet(fixture|other)/);
    expect(text).toContain('- Customers: 1');
  });

  test('after the daily weeks, a quiet pair that calls again gets an email that day; a repeat visit made by itself does not', async () => {
    const tuesday = new Date('2027-01-12T12:15:00Z');
    const back = await pair({ names: [['Ann', 'Quietfixture'], ['Bob', 'Quietother']], note: null });
    const id = [back.homeId, back.personId].sort().join(':');
    await db('notifications').insert({ recipient_type: 'admin', category: 'customer', title: 'x', body: 'y', created_at: new Date('2026-12-20T12:00:00Z'), metadata: JSON.stringify({ dedupeKey: `customer-duplicate:${id}` }) });
    await db('call_log').whereIn('customer_id', made).del();
    await leaveRun(run([]), new Date(tuesday.getTime() - 600000));
    const at = new Date(tuesday.getTime() - 3600000);
    const [plan] = await db('scheduled_services').insert({ customer_id: back.personId, scheduled_date: '2026-10-01', service_type: 'Quarterly Pest Control', status: 'completed', created_at: new Date('2026-09-01') }).returning('id');
    await db('scheduled_services').insert({ customer_id: back.personId, scheduled_date: '2027-04-01', service_type: 'Quarterly Pest Control', status: 'pending', recurring_parent_id: plan.id, created_at: at });
    expect((await Email.runDuplicatesEmail({ now: tuesday, mailer: mailer() })).skipped).toBe('nothing_to_report');
    await db('conversations').insert({ customer_id: back.personId, channel: 'sms', last_inbound_at: at });
    const result = await Email.runDuplicatesEmail({ now: tuesday, mailer: mailer() });
    expect(result.sent).toBe(true);
    expect(result.text).toMatch(/Quiet(fixture|other)/);
  });

  test('daily at first; later a quiet day sends nothing, except on Mondays', async () => {
    const quiet = async (iso) => {
      const now = new Date(iso);
      await db('ops_email_send_state').whereRaw("starts_with(email_key, 'duplicates-agent-email')").del();
      await db('notifications').whereRaw("metadata->>'opsJob' = 'duplicates-agent'").del();
      await leaveRun(run([]), new Date(now.getTime() - 600000));
      const { sent, skipped } = await Email.runDuplicatesEmail({ now, mailer: mailer() });
      return sent ? 'sent' : skipped;
    };
    expect(await quiet('2027-01-08T12:15:00Z')).toBe('sent');
    expect(await quiet('2027-01-12T12:15:00Z')).toBe('nothing_to_report');
    expect(await quiet('2027-01-18T12:15:00Z')).toBe('sent');
  });

  test('switched off, it sends nothing; when the send fails, the next try still sends', async () => {
    process.env.DUPLICATES_EMAIL_DISABLED = '1';
    expect((await Email.runDuplicatesEmail({ mailer: mailer() })).skipped).toBe('disabled');
    delete process.env.DUPLICATES_EMAIL_DISABLED;
    await expect(Email.runDuplicatesEmail({ mailer: { isConfigured: () => true, sendOne: async () => { throw Object.assign(new Error('to someone@example.invalid'), { status: 503 }); } } })).rejects.toThrow('send failed (503)');
    expect((await Email.runDuplicatesEmail({ mailer: mailer() })).sent).toBe(true);
  });
});
