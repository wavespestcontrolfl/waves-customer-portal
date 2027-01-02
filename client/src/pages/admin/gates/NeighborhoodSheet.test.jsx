// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));

import NeighborhoodSheet from './NeighborhoodSheet';

const ID = '5d1e0b64-8f4f-4c61-9f0e-2f6a7d1c3b11';
const HOOD = `/admin/neighborhood-access?neighborhood=${ID}`;
const ENTRY = (id) => `/admin/neighborhood-access/entries/${id}`;
const entrance = (id, gateLabel, over) => ({
  id, gateLabel, accessType: 'keypad', code: '#0000', instructions: null, status: 'active', lastConfirmedAt: '2026-11-15T16:00:00.000Z',
  stale: false, conflict: false, markedWrongAt: null, markedWrongBy: null, gateLocation: null, ...over,
});
const MAIN = entrance('e1', 'Main gate', { gateLocation: { lat: 27.4321, lng: -82.4567 } });
const SOUTH = entrance('e2', 'South gate', { accessType: 'guard', code: null, instructions: 'Say Waves' });
const HOMES = [
  { id: 'p1', customerId: 'c1', customerName: 'Sample Customer A', address: '100 Sample Street, Unit 2', unconfirmed: false },
  { id: 'p2', customerId: 'c2', customerName: 'Sample Customer B', address: '102 Sample Street', unconfirmed: true },
];
const refusal = (message, status = 400) => Object.assign(new Error(message), { status });
// The server's answer to a code that somebody else changed since it was read.
const changedSince = () => Object.assign(refusal('That code was changed. Check the new one.', 409), { code: 'entry_changed' });

// What the server holds, and what each request to it was.
let hood;
let refuse;
const sent = () => adminFetch.mock.calls.filter(([, options]) => options).map(([path, { method, body }]) => [method, path, JSON.parse(body)]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T15:00:00Z') });
  hood = { id: ID, name: 'Sample Lakes', county: 'Manatee', propertyCount: 2, mergedIn: [], entries: [MAIN, SOUTH], properties: HOMES };
  refuse = () => null;
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, options) => {
    const no = refuse(path, options);
    if (no) throw no;
    return options ? { id: 'x' } : { total: 1, neighborhoods: hood ? [hood] : [] };
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const open = async (props) => {
  const onClose = vi.fn();
  const onChanged = vi.fn();
  render(<MemoryRouter><NeighborhoodSheet id={ID} onClose={onClose} onChanged={onChanged} {...props} /></MemoryRouter>);
  await waitFor(() => expect(screen.queryByText('Loading')).toBeNull());
  return { onClose, onChanged };
};
const card = (name) => within(screen.getByRole('region', { name }));
const tap = (name, within_ = screen) => fireEvent.click(within_.getByRole('button', { name }));
const type = (name, label, value) => fireEvent.change(card(name).getByLabelText(label), { target: { value } });
const lines = (name) => card(name).getAllByRole('listitem').map((row) => row.textContent);
// Two taps in one instant: the second comes before the button could go grey.
const tapTwice = (name) => act(() => { const button = screen.getByRole('button', { name }); button.click(); button.click(); });

it('shows the entrances with their codes, then the homes, each opening its customer', async () => {
  hood.mergedIn = [{ mergeId: 'm1', name: 'Old Lakes' }];
  await open();
  expect(screen.getByRole('heading', { name: 'Sample Lakes' })).toBeInTheDocument();
  expect(screen.getByText('Manatee County, also Old Lakes')).toBeInTheDocument();
  expect(adminFetch.mock.calls).toEqual([[HOOD]]);
  expect(lines('Entrances')).toEqual(['Main gateKeypad#0000', 'South gateGuardSay Waves']);
  expect(lines('Homes')).toEqual(['Sample Customer A100 Sample Street, Unit 2', 'Sample Customer B102 Sample StreetNeighborhood not confirmed']);
  expect(card('Homes').getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/admin/customers?customerId=c1', '/admin/customers?customerId=c2']);
  // Nothing waits, so there is nothing to confirm.
  expect(screen.queryByRole('button', { name: /Confirm/ })).toBeNull();
});

it('says what waits for the office, and only that', async () => {
  const long = 'Ask the guard for the visitor pass and give the house number.';
  hood.entries = [
    entrance('e1', 'North gate', { status: 'needs_confirm', lastConfirmedAt: null }),
    entrance('e2', 'East gate', { status: 'needs_confirm', conflict: true }),
    entrance('e3', 'West gate', { status: 'needs_confirm', markedWrongAt: '2026-12-24T16:00:00.000Z', markedWrongBy: 'Technician A' }),
    entrance('e4', 'Main gate', { accessType: 'pass', code: null, instructions: long, stale: true, lastConfirmedAt: '2025-01-05T16:00:00.000Z' }),
    entrance('e5', 'Back gate', { accessType: 'callbox', code: null, instructions: 'Call the house', stale: true, lastConfirmedAt: null }),
    entrance('e6', 'Side gate', { conflict: true }),
  ];
  await open();
  expect(lines('Entrances')).toEqual([
    'North gateKeypadNot confirmed#0000Confirm',
    'East gateKeypadNot confirmed, and another code is on file#0000Confirm',
    'West gateKeypadReported wrong by Technician A, Yesterday#0000Confirm',
    `Main gatePass or app${long}Last confirmed Jan 5, 2025Confirm`,
    // Words beside a button stand under the name.
    'Back gateCall boxCall the houseNever confirmedConfirm',
    'Side gateKeypad#0000',
  ]);
});

it('Confirm keeps the code, reads it again and tells the page', async () => {
  hood.entries = [entrance('e1', 'North gate', { status: 'needs_confirm' })];
  const { onChanged } = await open();
  hood = { ...hood, entries: [entrance('e1', 'North gate')] };
  tap('Confirm North gate');
  await waitFor(() => expect(lines('Entrances')).toEqual(['North gateKeypad#0000']));
  // With the code the office saw, so the server confirms that one and no other.
  expect(sent()).toEqual([['PATCH', ENTRY('e1'), { action: 'confirm', shown: '#0000' }]]);
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it('a Confirm for a code that somebody changed meanwhile shows the new one, still to confirm', async () => {
  hood.entries = [entrance('e1', 'North gate', { status: 'needs_confirm' })];
  await open();
  hood = { ...hood, entries: [entrance('e1', 'North gate', { status: 'needs_confirm', code: '#2222' })] };
  refuse = (path, options) => options && changedSince();
  tap('Confirm North gate');
  await waitFor(() => expect(lines('Entrances')).toEqual(['North gateKeypadNot confirmed#2222ConfirmNot confirmed. That code was changed. Check the new one.']));
});

it('two taps on Confirm in one instant send it once', async () => {
  hood.entries = [entrance('e1', 'North gate', { status: 'needs_confirm' })];
  await open();
  hood = { ...hood, entries: [entrance('e1', 'North gate')] };
  await tapTwice('Confirm North gate');
  await waitFor(() => expect(lines('Entrances')).toEqual(['North gateKeypad#0000']));
  expect(sent()).toHaveLength(1);
});

it('a refused or lost Confirm says so in its own row', async () => {
  hood.entries = [entrance('e1', 'North gate', { status: 'needs_confirm' }), entrance('e2', 'West gate', { status: 'needs_confirm' })];
  refuse = (path) => path === ENTRY('e2') && refusal('This entry is retired; add a new one instead', 409);
  const { onChanged } = await open();
  tap('Confirm West gate');
  expect(await screen.findByRole('alert')).toHaveTextContent('Not confirmed. This entry is retired; add a new one instead');
  expect(lines('Entrances')[1]).toContain('Not confirmed. This entry is retired');
  refuse = (path) => path === ENTRY('e1') && new TypeError('Failed to fetch');
  tap('Confirm North gate');
  await waitFor(() => expect(lines('Entrances')[0]).toContain('Not confirmed. Check your connection and try again.'));
  // What was said of the other one stays with it.
  expect(lines('Entrances')[1]).toContain('Not confirmed. This entry is retired');
  expect(onChanged).not.toHaveBeenCalled();
});

it('Save sends only what was changed, the entrance that gives up the map point first and the new one last', async () => {
  const { onChanged } = await open();
  tap('Edit');
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(card('Main gate').getByRole('link', { name: 'Map' })).toHaveAttribute('href', 'https://www.google.com/maps/search/?api=1&query=27.4321%2C-82.4567');
  type('South gate', 'Map point for directions', ' https://www.google.com/maps/@27.5,-82.6,17z ');
  type('Main gate', 'Map point for directions', '');
  type('Main gate', 'Code', '#1234');
  tap('Add');
  type('New entrance', 'Name', 'North gate');
  type('New entrance', 'Type', 'callbox');
  type('New entrance', 'How to get in', 'Call the house');
  fireEvent.click(card('New entrance').getByLabelText('I have not seen this work'));
  hood = { ...hood, entries: [entrance('e1', 'Main gate', { code: '#1234' }), SOUTH] };
  tap('Save');
  await screen.findByRole('button', { name: 'Edit' });
  expect(sent()).toEqual([
    ['PATCH', ENTRY('e1'), { gate_label: 'Main gate', access_type: 'keypad', gate_location: null, code: '#1234' }],
    ['PATCH', ENTRY('e2'), { gate_label: 'South gate', access_type: 'guard', gate_location: 'https://www.google.com/maps/@27.5,-82.6,17z', instructions: 'Say Waves' }],
    ['POST', `/admin/neighborhood-access/${ID}/entries`, { gate_label: 'North gate', access_type: 'callbox', gate_location: null, instructions: 'Call the house', unconfirmed: true }],
  ]);
  expect(lines('Entrances')[0]).toBe('Main gateKeypad#1234');
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it('a new entrance comes off again, so the others can be saved', async () => {
  await open();
  tap('Edit');
  type('Main gate', 'Code', '#1234');
  tap('Add');
  tap('Cancel new entrance');
  await screen.findByRole('button', { name: 'Add' });
  // What was typed in it is asked about first.
  tap('Add');
  type('New entrance', 'Name', 'North gate');
  tap('Cancel new entrance');
  tap('Cancel', within(await screen.findByRole('dialog', { name: 'Confirmation' })));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull());
  expect(card('New entrance').getByLabelText('Name')).toHaveValue('North gate');
  tap('Cancel new entrance');
  tap('Discard', within(await screen.findByRole('dialog', { name: 'Confirmation' })));
  await screen.findByRole('button', { name: 'Add' });
  tap('Save');
  await screen.findByRole('button', { name: 'Edit' });
  expect(sent().map(([, path]) => path)).toEqual([ENTRY('e1')]);
});

it('an entrance nobody touched is not sent', async () => {
  await open();
  tap('Edit');
  type('South gate', 'How to get in', 'Say Waves Pest Control');
  // Typed and taken back again.
  type('Main gate', 'Code', '#1');
  type('Main gate', 'Code', '#0000');
  tap('Save');
  await screen.findByRole('button', { name: 'Edit' });
  expect(sent().map(([, path]) => path)).toEqual([ENTRY('e2')]);
});

it('a refused save names the entrance, keeps what was typed, and does not send the saved ones again', async () => {
  const { onChanged } = await open();
  tap('Edit');
  type('South gate', 'How to get in', 'Say Waves twice');
  type('Main gate', 'Code', '12');
  refuse = (path, options) => options && path === ENTRY('e1') && refusal('A keypad code is 3 to 8 digits');
  hood = { ...hood, entries: [MAIN, { ...SOUTH, instructions: 'Say Waves twice' }] };
  tap('Save');
  expect(await screen.findByRole('alert')).toHaveTextContent('Main gate was not saved. A keypad code is 3 to 8 digits');
  // The page is told of the one that was saved.
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(card('South gate').getByLabelText('How to get in')).toHaveValue('Say Waves twice');
  expect(card('Main gate').getByLabelText('Code')).toHaveValue('12');
  refuse = () => null;
  type('Main gate', 'Code', '1234');
  tap('Save');
  await screen.findByRole('button', { name: 'Edit' });
  expect(sent().map(([, path]) => path)).toEqual([ENTRY('e2'), ENTRY('e1'), ENTRY('e1')]);
});

it('a refused save is said of the entrance by the name on its card, also while it is being renamed', async () => {
  await open();
  tap('Edit');
  type('Main gate', 'Name', 'North gate');
  refuse = (path, options) => options && refusal('A code like that is on file for another entrance', 409);
  tap('Save');
  expect(await screen.findByRole('alert')).toHaveTextContent('Main gate was not saved. A code like that is on file for another entrance');
});

it('a name or a code of spaces alone is an empty box, which Save does not send', async () => {
  await open();
  tap('Edit');
  type('Main gate', 'Name', '   ');
  type('Main gate', 'Code', '  ');
  expect(card('Main gate').getByLabelText('Name')).toHaveValue('');
  expect(card('Main gate').getByLabelText('Name')).toBeInvalid();
  expect(card('Main gate').getByLabelText('Code')).toBeInvalid();
  // What gets in loses only the spaces in front.
  type('Main gate', 'Name', '  North gate');
  expect(card('Main gate').getByLabelText('Name')).toHaveValue('North gate');
  type('South gate', 'How to get in', ' ');
  expect(card('South gate').getByLabelText('How to get in')).toBeInvalid();
  tap('Save');
  expect(sent()).toEqual([]);
});

it('a pass is never stored as a code: its words go, and an old code does not', async () => {
  await open();
  tap('Edit');
  type('Main gate', 'Type', 'pass');
  expect(card('Main gate').queryByLabelText('Code')).toBeNull();
  expect(card('Main gate').getByText('Never the pass or QR code itself.')).toBeInTheDocument();
  type('Main gate', 'How to get in', 'Ask the office');
  tap('Save');
  await screen.findByRole('button', { name: 'Edit' });
  expect(sent()[0][2]).toEqual({ gate_label: 'Main gate', access_type: 'pass', gate_location: '27.4321, -82.4567', instructions: 'Ask the office' });
});

it('Retire asks first, then takes the entrance off', async () => {
  const { onChanged } = await open();
  tap('Edit');
  tap('Retire South gate');
  const question = await screen.findByRole('dialog', { name: 'Confirmation' });
  expect(question).toHaveTextContent('Retire South gate? It stops showing to staff and is kept for history.');
  tap('Cancel', within(question));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull());
  expect(sent()).toEqual([]);
  tap('Retire South gate');
  hood = { ...hood, entries: [MAIN] };
  tap('Retire', within(await screen.findByRole('dialog', { name: 'Confirmation' })));
  await screen.findByRole('button', { name: 'Edit' });
  expect(sent()).toEqual([['PATCH', ENTRY('e2'), { action: 'retire' }]]);
  expect(lines('Entrances')).toEqual(['Main gateKeypad#0000']);
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it('retiring one entrance keeps what was typed for another, and a refusal is said beside it', async () => {
  await open();
  tap('Edit');
  type('Main gate', 'Code', '#1234');
  refuse = (path, options) => options && refusal('Could not update the entry', 500);
  tap('Retire South gate');
  tap('Retire', within(await screen.findByRole('dialog', { name: 'Confirmation' })));
  await waitFor(() => expect(card('South gate').getByRole('alert')).toHaveTextContent('Not retired. Could not update the entry'));
  refuse = () => null;
  tap('Retire South gate');
  hood = { ...hood, entries: [MAIN] };
  tap('Retire', within(await screen.findByRole('dialog', { name: 'Confirmation' })));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'South gate' })).toBeNull());
  expect(card('Main gate').getByLabelText('Code')).toHaveValue('#1234');
});

it('leaving with something typed asks first', async () => {
  const { onClose } = await open();
  tap('Edit');
  type('Main gate', 'Code', '#1234');
  tap('Back');
  tap('Cancel', within(await screen.findByRole('dialog', { name: 'Confirmation' })));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull());
  expect(card('Main gate').getByLabelText('Code')).toHaveValue('#1234');
  tap('Close');
  tap('Leave', within(await screen.findByRole('dialog', { name: 'Confirmation' })));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(sent()).toEqual([]);
});

it('leaving with nothing typed does not ask', async () => {
  const { onClose } = await open();
  tap('Edit');
  tap('Add');
  tap('Back');
  await screen.findByRole('button', { name: 'Edit' });
  tap('Close');
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull();
});

it('a neighborhood without an entrance offers Add, with the boxes open and its first gate named', async () => {
  hood = { ...hood, entries: [] };
  await open();
  expect(screen.queryByRole('region', { name: 'Entrances' })).toBeNull();
  tap('Add');
  expect(card('New entrance').getByLabelText('Name')).toHaveValue('Main gate');
  // Back is the way out when there is no other entrance.
  expect(screen.queryByRole('button', { name: 'Cancel new entrance' })).toBeNull();
  type('New entrance', 'Code', '2468');
  tap('Save');
  await waitFor(() => expect(sent()).toEqual([['POST', `/admin/neighborhood-access/${ID}/entries`, { gate_label: 'Main gate', access_type: 'keypad', gate_location: null, code: '2468' }]]));
});

it('one that was merged or switched off since says so', async () => {
  hood = null;
  await open();
  expect(screen.getByText('This neighborhood was merged into another one or switched off.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Edit|Add/ })).toBeNull();
});

it('a read that fails can be tried again, and one after a change keeps what is known', async () => {
  refuse = () => refusal('Could not load gate codes', 500);
  await open();
  expect(screen.getByRole('alert')).toHaveTextContent('This neighborhood did not load.');
  hood.entries = [entrance('e1', 'North gate', { status: 'needs_confirm' })];
  refuse = () => null;
  tap('Retry');
  await screen.findByRole('button', { name: 'Confirm North gate' });
  refuse = (path, options) => !options && refusal('Could not load gate codes', 500);
  tap('Confirm North gate');
  expect(await screen.findByRole('alert')).toHaveTextContent('This may be out of date.');
  expect(card('Entrances').getByText('North gate', { exact: false })).toBeInTheDocument();
});

it('a technician corrects a keypad code by its name and code alone, and sees no homes or office steps', async () => {
  hood = { ...hood, properties: undefined, entries: [{ ...MAIN, status: 'needs_confirm' }, SOUTH] };
  const { onChanged } = await open({ own: true });
  expect(adminFetch.mock.calls).toEqual([[`/admin/neighborhood-access/mine?neighborhood=${ID}`]]);
  expect(lines('Entrances')).toEqual(['Main gateKeypadNot confirmed#0000', 'South gateGuardSay Waves']);
  expect(screen.queryByRole('region', { name: 'Homes' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Confirm/ })).toBeNull();
  tap('Edit');
  expect(screen.queryByRole('region', { name: 'South gate' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Retire|Merge/ })).toBeNull();
  expect(card('Main gate').getAllByRole('textbox').map((box) => box.value)).toEqual(['Main gate', '#0000']);
  type('Main gate', 'Code', '#1111');
  tap('Save');
  await waitFor(() => expect(sent()).toEqual([['PATCH', '/admin/neighborhood-access/mine/entries/e1', { gateLabel: 'Main gate', code: '#1111', shown: '#0000' }]]));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
});

it("a technician's correction says which code it was typed over, and one that the office changed meanwhile shows the new code", async () => {
  hood = { ...hood, properties: undefined };
  await open({ own: true });
  tap('Edit');
  type('Main gate', 'Code', '#1111');
  // The office changed it since: the server holds another code now.
  hood = { ...hood, entries: [{ ...MAIN, code: '#2222' }, SOUTH] };
  refuse = (path, options) => options && changedSince();
  tap('Save');
  expect(await screen.findByRole('alert')).toHaveTextContent('Main gate was not saved. That code was changed. Check the new one.');
  expect(sent()).toEqual([['PATCH', '/admin/neighborhood-access/mine/entries/e1', { gateLabel: 'Main gate', code: '#1111', shown: '#0000' }]]);
  // The box shows the code on file, and the next correction is typed over that one.
  expect(card('Main gate').getByLabelText('Code')).toHaveValue('#2222');
  refuse = () => null;
  type('Main gate', 'Code', '#3333');
  tap('Save');
  await waitFor(() => expect(sent().at(-1)[2]).toEqual({ gateLabel: 'Main gate', code: '#3333', shown: '#2222' }));
});

it('a correction says the code it was typed over, though another is on file since the neighborhood was read again', async () => {
  hood = { ...hood, properties: undefined, entries: [MAIN, entrance('e3', 'West gate')] };
  await open({ own: true });
  tap('Edit');
  type('West gate', 'Code', '#3333');
  type('Main gate', 'Code', '12');
  // West gate is saved and Main gate is refused, so both are read again: the office changed Main gate meanwhile.
  refuse = (path, options) => options && path.endsWith('/e1') && refusal('A keypad code is 3 to 8 digits');
  hood = { ...hood, entries: [{ ...MAIN, code: '#7777' }, entrance('e3', 'West gate', { code: '#3333' })] };
  tap('Save');
  expect(await screen.findByRole('alert')).toHaveTextContent('Main gate was not saved.');
  refuse = () => null;
  type('Main gate', 'Code', '1234');
  tap('Save');
  // The technician typed over #0000 and never saw #7777: the server refuses that, where it would have taken "over #7777".
  await waitFor(() => expect(sent().at(-1)).toEqual(['PATCH', '/admin/neighborhood-access/mine/entries/e1', { gateLabel: 'Main gate', code: '1234', shown: '#0000' }]));
});

it('a technician adds a code where no entrance is a keypad', async () => {
  hood.entries = [SOUTH];
  await open({ own: true });
  tap('Add');
  type('New entrance', 'Name', 'Back gate');
  type('New entrance', 'Code', '2468');
  tap('Save');
  await waitFor(() => expect(sent()).toEqual([['POST', `/admin/neighborhood-access/mine/${ID}/entries`, { gateLabel: 'Back gate', code: '2468' }]]));
});

it.each([[false], [true]])('says when a code last worked, for the office and a technician (own: %s)', async (own) => {
  const worked = (id, lastWorkedAt, over) => entrance(id, `Gate ${id}`, { lastWorkedAt, ...over });
  hood.entries = [
    worked('1', '2026-12-25T14:00:00Z'), worked('2', '2025-12-12T15:00:00Z'), worked('3', null),
    // Old: the same press is the last confirmed day, said once. A later office yes is another day.
    worked('4', '2026-03-02T15:00:00Z', { stale: true, lastConfirmedAt: '2026-03-02T15:00:00Z' }),
    worked('5', '2026-03-02T15:00:00Z', { stale: true, lastConfirmedAt: '2026-04-06T15:00:00Z' }),
  ];
  await open({ own });
  const said = lines('Entrances').map((text) => text.match(/Worked (?:today|[A-Z][a-z]+ \d+(?:, \d{4})?)|Last confirmed [A-Z][a-z]+ \d+/g));
  expect(said).toEqual([['Worked today'], ['Worked Dec 12, 2025'], null, ['Last confirmed Mar 2'], ['Worked Mar 2', 'Last confirmed Apr 6']]);
});
