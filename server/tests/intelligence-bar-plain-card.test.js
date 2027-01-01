/**
 * Plain words on a confirmation card (ask bar step 1, item 2). The rule under test: a customer message, money, something
 * that cannot be undone and a double booking are always said above the button, whatever words a tool has of its own.
 */
const { plainCard } = require('../services/intelligence-bar/plain-card');
const AuthorizationContract = require('../services/intelligence-bar/authorization-contract');

beforeAll(() => jest.useFakeTimers({ now: new Date('2026-12-23T17:00:00Z') }));
afterAll(() => jest.useRealTimers());

const contractOf = (over) => ({ action_label: 'Fix a thing', notifies_customer: false, irreversible: false, effects: [], ...over });
const visit = { id: 'v1', customer_name: 'Sam Rivera', service_type: 'Quarterly Pest Control Service', scheduled_date: '2026-12-29', window_start: '09:00', window_end: '10:00' };
const said = (card) => [...(card.lines || []), ...(card.warnings || []), card.quote || ''].join('\n');

// A preview each worded tool really reads, so its own words are the ones tested.
const PREVIEWS = {
  reschedule_appointment: { params: { appointment_id: 'v1', new_date: '2026-12-30', new_time_window: '13:00-14:00' }, preview: { pinned_appointment: visit } },
  move_stops_to_day: { preview: { would_move_to: '2026-12-30', will_text_customers: true, stops: [{ customer: 'Sam Rivera', city: 'Bradenton', old_date: '2026-12-29' }] } },
  cancel_appointment: { preview: { cancellation: { customer_notice: 'may', appointment: { ...visit, window: '09:00-10:00' } } } },
  update_customer: { params: { updates: { email: 'sam@example.invalid' } }, preview: { pinned_customer: { name: 'Sam Rivera' } } },
  quick_move: { preview: { quick_move: true, customer_name: 'Sam Rivera', service: 'Pest Control', old_slot: 'Tue, Dec 29, 9 AM', new_slot: 'Wed, Dec 30, 1 PM', notify_customer: false, overlaps: [] } },
  change_linked_visits: { preview: { linked_visits: true, action: 'move', customer_name: 'Sam Rivera', day: '2026-12-29', new_day: '2026-12-30', texts: true, jobs: [{ service: 'Lawn Care', start: '09:00', new_start: '13:00' }, { service: 'Pest Control', start: '10:00', new_start: '14:00' }] } },
  a_tool_with_no_words: { preview: {} },
};

describe('warnings never fold', () => {
  test.each(Object.keys(PREVIEWS))('%s says the contact, the money, the double booking and that it cannot be undone', (toolName) => {
    const contract = contractOf({
      notifies_customer: true, irreversible: true,
      effects: [
        { kind: 'comms', label: 'Text to Sam (…0100): "Your visit moved."' },
        { kind: 'billing', label: 'Charges $42.00 to the saved card' },
        { kind: 'scheduling', label: 'Overlaps another visit at 1 PM' },
      ],
    });
    const card = plainCard({ toolName, ...PREVIEWS[toolName], contract });
    expect(said(card)).toMatch(/\$42\.00/);
    expect(said(card)).toMatch(/gets a message|gets this text|Text to Sam/);
    expect(card.warnings).toContain("This can't be undone.");
    expect(said(card)).toMatch(/Overlaps another visit|already booked/);
    expect(said(card)).not.toMatch(/No text goes/);
  });

  test('a booking at a busy time names the other visit, and one with no time does not claim silence it cannot know', () => {
    const book = (over, contract) => plainCard({ toolName: 'create_appointment', params: { scheduled_date: '2026-12-30', service_type: 'Pest Control', ...over.params }, preview: { pinned_customer: { name: 'Sam Rivera' }, ...over.preview }, contract: contractOf(contract) });
    const busy = book({ params: { time_window: '13:00-14:00' }, preview: { slot_overlap: { already_overlaps: true, with: [{ customer: 'Kit Example', service: 'Lawn Care', window: '1 PM' }] } } }, { notifies_customer: true });
    expect(busy).toMatchObject({ button: 'Book anyway', warnings: [expect.stringMatching(/Kit Example.*already booked/)] });
    expect(said(busy)).toMatch(/Sam gets a booking confirmation/);
    expect(said(book({}, { notifies_customer: true }))).toMatch(/gets a message/);
    expect(said(book({}, { notifies_customer: true }))).not.toMatch(/no confirmation/);
    expect(said(book({}, { notifies_customer: true, effects: [{ kind: 'comms', label: 'the prep guide goes out too' }] }))).toMatch(/Sam also gets the prep guide/);
  });

  test('linked visits: the card names every job, and Cancel both says so on its button', () => {
    const { preview } = PREVIEWS.change_linked_visits;
    const card = (over) => { const shown = { ...preview, ...over }; return plainCard({ toolName: 'change_linked_visits', preview: shown, contract: AuthorizationContract.buildContract({ toolName: 'change_linked_visits', params: {}, preview: shown }) }); };
    expect(card({ texts: false })).toMatchObject({
      title: 'Move both for Sam Rivera?', button: 'Move both', lines: ['No text goes to Sam.'],
      rows: [{ label: 'Lawn Care', value: 'Tue, Dec 29, 9 AM to Wed, Dec 30, 1 PM' }, { label: 'Pest Control', value: 'Tue, Dec 29, 10 AM to Wed, Dec 30, 2 PM' }],
    });
    const cancel = card({ action: 'cancel', notifies_customer: true });
    expect(cancel).toMatchObject({ title: 'Cancel both for Sam Rivera?', button: 'Cancel both' });
    expect(said(cancel)).toMatch(/Sam gets a message about both/);
  });

  test('a technician canceling both linked visits: every job and each fee is a row', () => {
    const preview = { preview: true, tool: 'cancel_my_visit', skip: false, name: 'Sam Rivera', service: 'Lawn Care', date: '2026-12-29', start: '09:00', jobs: [{ service: 'Lawn Care', start: '09:00', place: null }, { service: 'Pest Control', start: '10:00', place: null }], fee: 'The late-cancel fee is waived', fees: ['The late-cancel fee is waived'], also: ['Voids the unpaid bill INV-7'], notifies_customer: true };
    const card = plainCard({ toolName: 'cancel_my_visit', preview, contract: AuthorizationContract.buildContract({ toolName: 'cancel_my_visit', params: {}, preview }) });
    expect(card).toMatchObject({ title: 'Cancel both for Sam Rivera?', button: 'Cancel both', rows: [{ label: 'Lawn Care', value: 'Tue, Dec 29, 9 AM' }, { label: 'Pest Control', value: 'Tue, Dec 29, 10 AM' }, { label: 'Fee', value: 'The late-cancel fee is waived' }] });
    expect(said(card)).toMatch(/one text about all of these/);
    expect(said(card)).toMatch(/Voids the unpaid bill INV-7/);
  });

  test('linked visits: the card names every job, and Cancel both says so on its button', () => {
    const { preview } = PREVIEWS.change_linked_visits;
    const card = (over) => { const shown = { ...preview, ...over }; return plainCard({ toolName: 'change_linked_visits', preview: shown, contract: AuthorizationContract.buildContract({ toolName: 'change_linked_visits', params: {}, preview: shown }) }); };
    expect(card({ texts: false })).toMatchObject({
      title: 'Move both for Sam Rivera?', button: 'Move both', lines: ['No text goes to Sam.'],
      rows: [{ label: 'Lawn Care', value: 'Tue, Dec 29, 9 AM to Wed, Dec 30, 1 PM' }, { label: 'Pest Control', value: 'Tue, Dec 29, 10 AM to Wed, Dec 30, 2 PM' }],
    });
    const cancel = card({ action: 'cancel', notifies_customer: true });
    expect(cancel).toMatchObject({ title: 'Cancel both for Sam Rivera?', button: 'Cancel both' });
    expect(said(cancel)).toMatch(/Sam gets a message about both/);
  });

  test('a long card cuts plain facts, never money or messages', () => {
    const effects = [...Array(20)].map((_, n) => ({ kind: 'operational', label: `fact_${n}: value number ${n}` }));
    const contract = contractOf({ effects: [...effects, { kind: 'billing', label: 'monthly_total: $88.00' }, { kind: 'comms', label: 'recipients: text to …0100' }] });
    const card = plainCard({ toolName: 'other', preview: {}, contract });
    expect(card.rows.map((r) => r.value)).toEqual(expect.arrayContaining(['$88.00', 'text to …0100']));
    expect(card.lines).toContain('There is more under Show details.');
  });

  test('a card may only promise silence when the contract sends nothing', () => {
    const cancel = (over, contract) => said(plainCard({ toolName: 'cancel_appointment', preview: { cancellation: { ...PREVIEWS.cancel_appointment.preview.cancellation, ...over } }, contract: contractOf(contract) }));
    expect(cancel({ customer_notice: 'none' }, {})).toMatch(/No text goes to Sam/);
    expect(cancel({ customer_notice: 'none' }, { notifies_customer: true })).not.toMatch(/No text goes/);
    expect(cancel({ customer_notice: 'may' }, {})).not.toMatch(/No text goes/);
  });
});

test('canceling a plan says who is told, and says nobody only when nobody is', () => {
  const plan = { preview: true, customer_name: 'Sam Rivera', send_confirmation: true };
  const contract = contractOf({ effects: [{ kind: 'operational', label: 'send confirmation: SMS + email' }, { kind: 'operational', label: 'scope: whole account' }, { kind: 'billing', label: 'visit fees: $75.00' }] });
  const told = plainCard({ toolName: 'cancel_plan', preview: plan, contract });
  expect(told.warnings).toEqual(['Sam gets a message saying the plan is canceled (SMS + email).']);
  expect(told.rows).toEqual([{ label: 'Covers', value: 'whole account' }, { label: 'Visit fees', value: '$75.00' }]);
  const quiet = plainCard({ toolName: 'cancel_plan', preview: { ...plan, send_confirmation: false }, contract });
  expect(said(quiet)).toMatch(/No message goes to Sam/);
});

test('canceling a prepaid plan shows the refund, and that the office still has to pay it', () => {
  const contract = contractOf({ effects: [{ kind: 'operational', label: 'prepay: ended now — refund $210.00 recorded as an office task (not automatic)' }] });
  const card = plainCard({ toolName: 'cancel_plan', preview: { preview: true, customer_name: 'Sam Rivera', send_confirmation: false }, contract });
  expect(card.rows).toEqual([{ label: 'Prepaid year', value: 'ended now, refund $210.00 recorded as an office task (not automatic)' }]);
});

test('a dollar amount the contract files under another kind is still shown', () => {
  const contract = contractOf({ effects: [{ kind: 'operational', label: 'deposit: $50.00 stays on the account' }] });
  expect(plainCard({ toolName: 'reschedule_appointment', ...PREVIEWS.reschedule_appointment, contract }).rows).toEqual([{ label: 'Deposit', value: '$50.00 stays on the account' }]);
});

test.each([['morning', '8 AM'], ['afternoon', '12 PM'], ['9 AM', '9 AM'], ['14', '2 PM'], ['13:00-14:00', '1 PM']])('a visit moved to "%s" shows %s', (asked, shown) => {
  const { params, preview } = PREVIEWS.reschedule_appointment;
  expect(plainCard({ toolName: 'reschedule_appointment', params: { ...params, new_time_window: asked }, preview, contract: contractOf() }).to).toBe(`Wed, Dec 30, ${shown}`);
});

test('booking for one of several properties shows which one', () => {
  const card = plainCard({ toolName: 'create_appointment', params: { scheduled_date: '2026-12-30', time_window: '9 AM' }, preview: { pinned_customer: { name: 'Sam Rivera' }, pinned_property: { address: '1 Example Grove, Sarasota' } }, contract: contractOf({ notifies_customer: true }) });
  expect(card.place).toBe('1 Example Grove, Sarasota');
});

test('sending a bill says what else the send does, and stays quiet about what it does not do', () => {
  const effects = [{ kind: 'operational', text: 'Marks the visit on 2026-12-22 complete.' }, { kind: 'comms', text: 'A review request goes out tomorrow.' }, { kind: 'operational', text: 'No attachments.' }];
  const contract = contractOf({ notifies_customer: true, effects: effects.map(({ kind, text }) => ({ kind, label: text })) });
  const card = plainCard({ toolName: 'send_invoice', preview: { preview: true, customer_name: 'Sam Rivera', amount_due: '$117.00', invoice_number: 'TST-1', text: 'Text to Sam', effects }, contract });
  expect(card.lines).toEqual(['Text to Sam', 'Marks the visit on Tue, Dec 22 complete.', 'A review request goes out tomorrow.']);
});

test('a contract sentence no words cover is still shown on a card with its own words', () => {
  const contract = contractOf({ effects: [{ kind: 'operational', label: 'Also takes this visit off the shared route' }, { kind: 'operational', label: 'A reschedule audit entry is appended' }] });
  for (const toolName of Object.keys(PREVIEWS)) {
    const text = said(plainCard({ toolName, ...PREVIEWS[toolName], contract }));
    expect(text).toMatch(/Also takes this visit off the shared route/);
  }
});

test('moving a stop the technician is at now says so', () => {
  const preview = { would_move_to: '2026-12-30', stops: [{ customer: 'Sam Rivera', old_date: '2026-12-29', status: 'on_site' }] };
  expect(plainCard({ toolName: 'move_stops_to_day', preview, contract: contractOf() }).warnings.join()).toMatch(/at Sam Rivera now/);
});

test('words the customer will read are shown exactly as they go out', () => {
  const body = 'See https://vendor.example/tickets/0b7b1c1e-1111-4222-8333-444455556666 by 2027-01-20 — thanks';
  const text = `Text to Sam: "${body}"`;
  expect(plainCard({ toolName: 'send_email_reply', preview: {}, contract: contractOf({ effects: [{ kind: 'comms', label: `body: ${body}` }] }) }).rows).toEqual([{ label: 'Body', value: body }]);
  expect(plainCard({ toolName: 'other', preview: {}, contract: contractOf({ effects: [{ kind: 'comms', label: text }] }) }).lines).toContain(text);
});

test('money facts are never dropped from a tool with its own words', () => {
  const contract = contractOf({ effects: [{ kind: 'billing', label: 'late fee: $15.00' }] });
  expect(plainCard({ toolName: 'reschedule_appointment', ...PREVIEWS.reschedule_appointment, contract }).rows).toContainEqual({ label: 'Late fee', value: '$15.00' });
});

test('a move reads as a question with From, To and a named button', () => {
  const card = plainCard({ toolName: 'reschedule_appointment', ...PREVIEWS.reschedule_appointment, contract: contractOf(), place: { city: 'Bradenton', technician: 'Adam Tester' } });
  expect(card).toMatchObject({
    title: "Move Sam Rivera's quarterly pest control visit?", place: 'Bradenton, with Adam',
    from: 'Tue, Dec 29, 9 AM', to: 'Wed, Dec 30, 1 PM', button: 'Move visit', done: "Sam's visit is moved.", not_done: 'Not moved.',
  });
});

test('no record number or stored date reaches the words', () => {
  const id = '0b7b1c1e-1111-4222-8333-444455556666';
  const contract = contractOf({ effects: [
    { kind: 'operational', label: `customer_id: ${id}` }, { kind: 'operational', label: `Updates property ${id} from 2026-12-29` },
  ] });
  const words = JSON.stringify(plainCard({ toolName: 'other', preview: {}, contract }));
  expect(words).not.toContain(id);
  expect(words).toContain('Tue, Dec 29');
});

test('a preview of another shape still gets a card', () => {
  for (const toolName of ['reschedule_appointment', 'move_stops_to_day', 'cancel_appointment', 'create_appointment', 'create_invoice', 'send_invoice', 'send_sms', 'reply_via_sms', 'schedule_sms', 'quick_move', 'update_customer']) {
    expect(plainCard({ toolName, params: null, preview: null, contract: contractOf() })).toMatchObject({ title: expect.stringMatching(/\?$/), button: expect.any(String), done: expect.any(String), not_done: expect.any(String) });
  }
});

test('the words change nothing that Confirm binds', () => {
  const contract = AuthorizationContract.buildContract({ toolName: 'update_customer', params: { customer_id: 'c1', updates: { city: 'Venice' } }, displayParams: { city: 'Venice' }, preview: {} });
  const before = JSON.stringify(contract);
  const hash = AuthorizationContract.contractHash(contract);
  plainCard({ toolName: 'update_customer', params: { updates: { city: 'Venice' } }, preview: {}, contract });
  expect(JSON.stringify(contract)).toBe(before);
  expect(AuthorizationContract.contractHash(contract)).toBe(hash);
});

test('a change that switches something off or clears it says so', () => {
  const params = { customer_ids: ['a', 'b'], updates: { active: false, city: '', phone: null } };
  const contract = AuthorizationContract.buildContract({ toolName: 'bulk_update_customers', params, displayParams: params, preview: {} });
  expect(plainCard({ toolName: 'bulk_update_customers', params, preview: {}, contract }).rows)
    .toEqual(expect.arrayContaining([{ label: 'Active', value: 'no' }, { label: 'City', value: 'cleared' }, { label: 'Phone', value: 'cleared' }]));
});

test('a bill that account credit covers is never called a charge', () => {
  const preview = { preview: true, customer_name: 'Sam Rivera', invoice_number: 'INV-1', charge_total: '$0.00', credit_used: '$90.00', covered_by_credit: true, method: 'Visa 4242' };
  const card = plainCard({ toolName: 'charge_saved_card', preview, contract: contractOf() });
  expect(`${card.title} ${card.button}`).not.toMatch(/charge/i);
  expect(card.done).toBe('Account credit paid the bill. No card was charged.');
});

test('assigning visits names each one, so two approvals for different customers never read the same', () => {
  const params = { service_ids: ['v1', 'v2'], technician_name: 'Tech Two' };
  const preview = {
    proposal: true, would_assign_to: 'Tech Two', stop_count: 2,
    stops: [{ id: 'v1', customer: 'Sam Rivera', service_type: 'Lawn Care', scheduled_date: new Date('2026-12-29T05:00:00Z') }, { id: 'v2', customer: 'Kim Lake', service_type: 'Pest Control', scheduled_date: '2026-12-30' }],
  };
  const contract = AuthorizationContract.buildContract({ toolName: 'assign_technician', params, displayParams: params, preview });
  expect(plainCard({ toolName: 'assign_technician', params, preview, contract }).rows)
    .toEqual(expect.arrayContaining([{ label: 'Sam Rivera', value: 'Lawn Care, Tue, Dec 29' }, { label: 'Kim Lake', value: 'Pest Control, Wed, Dec 30' }]));
});

test('a detail with parts that no row spells out points to Show details', () => {
  const contract = contractOf({ effects: [{ kind: 'operational', label: 'old plan: { name: Gold; visits: 4 }' }] });
  expect(said(plainCard({ toolName: 'a_tool_with_no_words', preview: {}, contract }))).toMatch(/more under Show details/);
});

test('a new route order names the visits in order, not only how many', () => {
  const preview = { proposal: true, stops: 2, ordered_stops: [{ position: 1, id: 'v2', customer: 'Kim Lake', service: 'Pest Control' }, { position: 2, id: 'v1', customer: 'Sam Rivera', service: 'Lawn Care' }] };
  const contract = AuthorizationContract.buildContract({ toolName: 'optimize_tech_route', params: {}, displayParams: {}, preview });
  expect(plainCard({ toolName: 'optimize_tech_route', params: {}, preview, contract }).rows.map((r) => r.label).filter((name) => /Lake|Rivera/.test(name))).toEqual(['Kim Lake', 'Sam Rivera']);
});

test('a draft bill for a visit that already has one keeps the warning above the button', () => {
  const preview = { preview: true, customer_name: 'Sam Rivera', total: '$90.00', tax: '$0.00', due_date: '2027-01-22', lines: ['Lawn care: 1 x $90.00 = $90.00'] };
  const warning = 'Check before approving: INV-7 (sent, $90.00) already bills this visit.';
  const card = plainCard({ toolName: 'create_invoice', preview, contract: contractOf({ effects: [
    { kind: 'billing', label: 'Creates a DRAFT invoice for Sam Rivera: $90.00 ($90.00 plus $0.00 tax), due 2027-01-22.' }, { kind: 'billing', label: warning }, { kind: 'billing', label: 'No card is charged and no payment is recorded.' },
  ] }) });
  expect(card.lines).toContain(warning);
  expect(card.lines.join()).not.toMatch(/Creates a DRAFT|No card is charged and/);
});

test('only a text drops the details fold, and its words still name the person, the number and the message', () => {
  const card = plainCard({ toolName: 'send_sms', params: { message: 'Running late.' }, preview: { pinned_recipient: { name: 'Sam Rivera', phone_last4: '0100' } }, contract: contractOf({ notifies_customer: true, irreversible: true }) });
  expect(card).toMatchObject({ who: 'Sam Rivera, number ending 0100', title: 'Text Sam Rivera?', quote: 'Running late.', lines: ['Goes to the number ending 0100.'] });
  Object.keys(PREVIEWS).forEach((toolName) => expect(plainCard({ toolName, ...PREVIEWS[toolName], contract: contractOf() }).who).toBeUndefined());
});

test('cards that had only a general name now name who or what, and a change by an amount is never called a count', () => {
  const ask = (toolName, params, preview) => plainCard({ toolName, params, preview: { preview: true, ...preview }, contract: contractOf({}) });
  expect(ask('pause_invoice_reminders', {}, { customer_name: 'Sam Rivera', invoice_number: 'T-1' })).toMatchObject({ title: 'Pause reminders for Sam Rivera?', place: 'Bill T-1', button: 'Pause' });
  expect(ask('unschedule_social_post', {}, { post: 'Bats', lines: ['The post: Bats', 'Planned for Facebook'], _version: { at: '2026-12-31T17:05:00Z' } })).toMatchObject({ title: 'Stop the post “Bats”?', due: '2026-12-31T17:05:00Z', lines: ['Planned for Facebook'] });
  expect(ask('create_customer', {}, { would_create: { first_name: 'Sam', last_name: 'Rivera', city: 'Bradenton' } })).toMatchObject({ title: 'Add Sam Rivera as a customer?', place: 'Bradenton' });
  const stock = (params) => ask('adjust_stock', params, { product: { name: 'Talak' }, movement_type: 'correction', entered_quantity: 2, entered_unit: 'gal' }).title;
  expect(stock({ set_total: 2 })).toBe('Set Talak to 2 gal?');
  expect(stock({ delta: 2 })).toBe('Fix a thing?');
});

test('a card says when its contract holds more than its words: text kept in full, or a message the words do not name', () => {
  const more = (toolName, over) => plainCard({ toolName, ...PREVIEWS[toolName], contract: contractOf(over) }).more;
  expect(more('a_tool_with_no_words', { more_effects: [{ kind: 'comms', label: 'the whole email' }] })).toBe(true);
  // With a text to the customer the notice is one of its lines. With none, its words answer for the contact and leave it out.
  const notice = { effects: [{ kind: 'comms', label: 'The assigned technician MAY get a cancelled-visit notice' }] };
  expect(more('cancel_appointment', notice)).toBeUndefined();
  const quiet = (over) => plainCard({ toolName: 'cancel_appointment', preview: { cancellation: { customer_notice: 'none', appointment: visit } }, contract: contractOf(over) });
  expect(said(quiet(notice))).not.toMatch(/technician/);
  expect(quiet(notice).more).toBe(true);
  expect(quiet({}).more).toBeUndefined();
  expect(more('a_tool_with_no_words', { effects: [{ kind: 'comms', label: 'The assigned technician gets a notice' }] })).toBeUndefined();
});

test('turning reminders on promises they are on only when they will be', () => {
  const card = (to) => plainCard({ toolName: 'resume_invoice_reminders', preview: { preview: true, customer_name: 'Sam Rivera', resumes_to: to }, contract: contractOf({}) });
  expect(card('active').done).toBe('The reminders are on.');
  expect(card('autopay_hold').done).toBe('The change went through.');
  expect(card('completed').done).toBe('The change went through.');
});

test('a message whose words lose anything on the card shows the contract too', () => {
  const more = (label) => plainCard({ toolName: 'compose_email', preview: { preview: true, pinned_recipient: { name: 'Sam Rivera' } }, contract: contractOf({ effects: [{ kind: 'comms', label }] }) }).more;
  expect(more('Body: See https://example.invalid/q/0123456789abcdef0123456789abcdef')).toBe(true);
  expect(more('Body: See you Tuesday')).toBeUndefined();
});

test('sending a bill says there is more when the bill has lines the card does not show', () => {
  const more = (effects) => plainCard({ toolName: 'send_invoice', preview: { preview: true, customer_name: 'Sam Rivera', amount_due: '$42.00', effects: [] }, contract: contractOf({ effects }) }).more;
  expect(more([{ kind: 'billing', label: 'Line 1: Pest control, $42.00' }])).toBe(true);
  expect(more([])).toBeUndefined();
});

test('a message that is only "No" is still shown before it goes out', () => {
  const contract = contractOf({ effects: [{ kind: 'operational', label: 'body: No' }, { kind: 'operational', label: 'reason: none' }] });
  expect(plainCard({ toolName: 'send_email_reply', preview: {}, contract }).rows).toEqual([{ label: 'Body', value: 'No' }]);
});

test('a reply is shown also when its subject has the same words', () => {
  const contract = contractOf({ effects: [{ kind: 'comms', label: 'Subject line: Tuesday morning or Wednesday?' }, { kind: 'comms', label: 'subject: Tuesday morning or Wednesday?' }, { kind: 'operational', label: 'body: Tuesday morning' }] });
  expect(plainCard({ toolName: 'send_email_reply', preview: {}, contract }).rows).toContainEqual({ label: 'Body', value: 'Tuesday morning' });
});

test.each(['Hello\nDear {name}, see you Tuesday', 'See you Tuesday', 'No', '{name}'])('the exact words of a reply are on the card, or the contract shows: %j', (body) => {
  const contract = contractOf({ effects: [{ kind: 'comms', label: 'email id: x' }, { kind: 'operational', label: `body: ${body}` }] });
  const card = plainCard({ toolName: 'send_email_reply', preview: {}, contract });
  expect(card.more === true || (card.rows || []).some(({ value }) => value === body)).toBe(true);
});

test.each([
  ['a link that loses its end', 'link: https://example.invalid/0123456789abcdef0123456789abcdef', true],
  ['a post whose date is written another way', 'facebook: Termite season starts 2027-03-01 this year', true],
  ['a post named in a sentence', 'The post: Ants wake up 2027-03-01', true],
  ['a post shown as it is', 'facebook: Termite season starts in March this year', undefined],
  ['a record number', 'record: 0b8f0a52-8a51-4d83-9a0a-2f9f4c1d2e3f', undefined],
])('%s', (_what, label, more) => {
  expect(plainCard({ toolName: 'a_tool_with_no_words', preview: {}, contract: contractOf({ effects: [{ kind: 'operational', label }] }) }).more).toBe(more);
});
