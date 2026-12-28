// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));
// The map itself is Google's. Here a tap on it picks one point.
vi.mock('./PinMap', () => ({ default: ({ onPick }) => <div role="img" aria-label="Map" onClick={() => onPick({ lat: 27.5, lng: -82.5 })} /> }));

import Entrances, { useScan } from './Entrances';

const refusal = (message, status = 409) => Object.assign(new Error(message), { status });
const pin = (over) => ({
  id: 'g1', label: 'Main gate', entryOk: true, exitOk: true, status: 'verified', accessKind: 'guardhouse', lat: 27.451, lng: -82.411,
  observedDays: 0, medianDwellSec: null, laneNote: null, hoursRule: null, ...over,
});
const WEEKDAYS = { days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 };

// What the server holds: `hoods` as it lists them, `coming` the ones whose visits have no verified entrance.
let hoods;
let coming;
let answers;
const kindOf = (path, options) => (path.endsWith('/mine') ? 'scan' : options?.method || 'list');
const calls = (kind) => adminFetch.mock.calls.filter(([path, options]) => kindOf(path, options) === kind);
const sent = (kind) => calls(kind).map(([path, { body }]) => [path, body && JSON.parse(body)]);

beforeEach(() => {
  hoods = [
    { id: 'n1', name: 'Oak Lakes', county: 'Manatee', gates: [pin({ medianDwellSec: 110, laneNote: 'Right lane' }), pin({ id: 'g2', label: 'North gate', accessKind: 'resident_only', status: 'restricted', entryOk: false, exitOk: false })] },
    { id: 'n2', name: 'Pine Lakes', county: 'Sarasota', gates: [pin({ id: 'g3', label: 'Pine gate', status: 'observed', observedDays: 6, medianDwellSec: 40 }), pin({ id: 'g4', label: 'Back gate', accessKind: 'open_exit', entryOk: false })] },
    { id: 'n3', name: 'Quiet Cove', county: 'Sarasota', gates: [] },
    { id: 'n4', name: 'Palm Village', county: 'Manatee', gates: [] },
  ];
  coming = [{ id: 'n4', name: 'Palm Village', visitCount: 1 }, { id: 'n2', name: 'Pine Lakes', visitCount: 4 }];
  answers = {
    list: () => ({ communities: hoods, coverage: { unverifiedCommunities: coming } }),
    PATCH: (path, body) => { hoods = hoods.map((hood) => ({ ...hood, gates: hood.gates.map((it) => (path.endsWith(it.id) ? { ...it, ...body } : it)) })); },
    POST: () => ({ gate: {} }),
    DELETE: (path) => { hoods = hoods.map((hood) => ({ ...hood, gates: hood.gates.filter((it) => !path.endsWith(it.id)) })); },
  };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, options) => answers[kindOf(path, options)](path, options?.body && JSON.parse(options.body)));
});
afterEach(cleanup);

function Page({ words = '', version = 0, scan = {} }) {
  const [addTo, setAddTo] = React.useState(null);
  return <Entrances words={words} version={version} scan={scan} addTo={addTo} onAddTo={setAddTo} />;
}
const cards = () => screen.getAllByRole('region').map((card) => [card.getAttribute('aria-label'), ...within(card).getAllByRole('listitem').map((row) => row.textContent)]);
const loaded = () => screen.findByRole('region', { name: 'Oak Lakes' });
const tap = (name, where = screen) => fireEvent.click(where.getByRole('button', { name }));
const sheet = async () => within(await screen.findByRole('dialog'));
const type = (popUp, label, value) => fireEvent.change(popUp.getByLabelText(label), { target: { value } });
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

it('one card per neighborhood: visits with no entrance to send them to come first, and only what waits says so', async () => {
  render(<Page />);
  await loaded();
  expect(cards()).toEqual([
    ['No entrance', 'Palm Village1 visit in 14 daysAdd'],
    ['Pine Lakes', 'Pine gateGuardhouse, 40 sec waitNot verified, seen 6 daysVerify', 'Back gateExit only'],
    ['Oak Lakes', 'Main gateGuardhouse, 2 min waitRight lane', 'North gateResident only'],
  ]);
});

it('Verify keeps an entrance in one tap; a refusal is said in its row, and is gone once its pop-up was opened', async () => {
  const keep = answers.PATCH;
  answers.PATCH = () => { throw refusal('That stop is busy right now. Try again in a moment.', 503); };
  render(<Page />);
  await loaded();
  tap('Verify Pine gate');
  expect(await screen.findByRole('alert')).toHaveTextContent('Not saved. That stop is busy right now. Try again in a moment.');
  tap(/^Pine gate/);
  tap('Close', await sheet());
  await closed();
  expect(screen.queryByRole('alert')).toBeNull();
  answers.PATCH = keep;
  tap('Verify Pine gate');
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Verify/ })).toBeNull());
  expect(sent('PATCH').at(-1)).toEqual(['/admin/community-gates/gates/g3', { status: 'verified' }]);
  expect(cards().find(([name]) => name === 'Pine Lakes')[1]).toBe('Pine gateGuardhouse, 40 sec wait');
});

it.each([
  ['Exit only', { accessKind: 'open_exit', entryOk: false, exitOk: true, status: 'verified' }],
  ['Resident only', { accessKind: 'resident_only', status: 'restricted', entryOk: false, exitOk: false }],
])('one that waits can be answered with %s in one tap in its pop-up', async (answer, body) => {
  render(<Page />);
  await loaded();
  tap(/^Pine gate/);
  tap(answer, await sheet());
  await closed();
  expect(sent('PATCH')).toEqual([['/admin/community-gates/gates/g3', body]]);
});

it('an answer keeps what else was changed in the pop-up; a verified entrance has no answers to give', async () => {
  render(<Page />);
  await loaded();
  tap(/^Main gate/);
  let popUp = await sheet();
  expect(popUp.queryByRole('button', { name: 'Verify' })).toBeNull();
  tap('Close', popUp);
  await closed();
  tap(/^Pine gate/);
  popUp = await sheet();
  type(popUp, 'Map point', '27.5, -82.5');
  tap('Verify', popUp);
  await closed();
  expect(sent('PATCH')).toEqual([['/admin/community-gates/gates/g3', {
    label: 'Pine gate', accessKind: 'guardhouse', status: 'verified', entryOk: true, exitOk: true, lat: 27.5, lng: -82.5, laneNote: null, hoursRule: null,
  }]]);
});

it('the one-tap answers go once the boxes say Resident only, so an answer never contradicts them', async () => {
  render(<Page />);
  await loaded();
  tap(/^Pine gate/);
  const popUp = await sheet();
  expect(popUp.getByRole('button', { name: 'Verify' })).toBeInTheDocument();
  type(popUp, 'Type', 'resident_only');
  expect(popUp.queryByRole('button', { name: /^(Verify|Exit only|Resident only)$/ })).toBeNull();
  tap('Save', popUp);
  await closed();
  expect(sent('PATCH')).toEqual([['/admin/community-gates/gates/g3', expect.objectContaining({ accessKind: 'resident_only', status: 'restricted', entryOk: false, exitOk: false })]]);
});

it('an answer does not go with a Name of spaces alone: that is an empty box, as it is for Save', async () => {
  render(<Page />);
  await loaded();
  tap(/^Pine gate/);
  const popUp = await sheet();
  type(popUp, 'Name', '   ');
  expect(popUp.getByLabelText('Name')).toHaveValue('');
  tap('Verify', popUp);
  await act(async () => {});
  expect(calls('PATCH')).toEqual([]);
  expect(popUp.getByLabelText('Name')).toBeInvalid();
});

it('two taps on Save in one instant make one entrance', async () => {
  render(<Page />);
  await loaded();
  tap('Add to Palm Village');
  const popUp = await sheet();
  type(popUp, 'Map point', '27.4525,-82.4125');
  const save = popUp.getByRole('button', { name: 'Save' });
  await act(async () => { save.click(); save.click(); });
  await closed();
  expect(calls('POST')).toHaveLength(1);
});

it('a point picked on the map while a save is on its way is not taken, and the save stays at work', async () => {
  const keep = answers.PATCH;
  let end;
  answers.PATCH = (...asked) => new Promise((resolve) => { end = () => resolve(keep(...asked)); });
  render(<Page />);
  await loaded();
  tap(/^Main gate/);
  const popUp = await sheet();
  type(popUp, 'Name', 'Front gate');
  tap('Save', popUp);
  await waitFor(() => expect(calls('PATCH')).toHaveLength(1));
  fireEvent.click(popUp.getByRole('img', { name: 'Map' }));
  expect(popUp.getByLabelText('Map point')).toHaveValue('27.451, -82.411');
  expect(popUp.getByRole('button', { name: 'Save' })).toBeDisabled();
  await act(async () => end());
  await closed();
});

it('an entrance for residents opens both ways again when its type is changed', async () => {
  render(<Page />);
  await loaded();
  tap(/^North gate/);
  const popUp = await sheet();
  expect(popUp.queryByLabelText('Status')).toBeNull();
  expect(popUp.getByRole('button', { name: 'Save' })).toBeDisabled();
  type(popUp, 'Type', 'guardhouse');
  expect(popUp.getByLabelText('Status')).toHaveValue('verified');
  tap('Save', popUp);
  await closed();
  expect(sent('PATCH')).toEqual([['/admin/community-gates/gates/g2', expect.objectContaining({ accessKind: 'guardhouse', status: 'verified', entryOk: true, exitOk: true, lat: 27.451, lng: -82.411 })]]);
});

it('hours that are none of the choices stay until others are picked', async () => {
  const own = { days: [2, 4], openMin: 540, closeMin: 900 };
  hoods[0].gates[0].hoursRule = own;
  render(<Page />);
  await loaded();
  tap(/^Main gate/);
  const popUp = await sheet();
  expect(popUp.getByLabelText('Hours')).toHaveDisplayValue('Other hours');
  type(popUp, 'Lane note', ' Left lane ');
  tap('Save', popUp);
  await closed();
  expect(sent('PATCH')[0][1]).toMatchObject({ laneNote: 'Left lane', hoursRule: own });
});

it('Add asks for a point on the map before it sends the new entrance', async () => {
  render(<Page />);
  await loaded();
  tap('Add to Palm Village');
  const popUp = await sheet();
  expect(popUp.getByText('Palm Village')).toBeInTheDocument();
  type(popUp, 'Name', 'Vendor South');
  type(popUp, 'Type', 'vendor');
  type(popUp, 'Hours', 'weekdays_to_5');
  type(popUp, 'Map point', '0, 0');
  tap('Save', popUp);
  expect(await popUp.findByRole('alert')).toHaveTextContent('Type it as two numbers, like 27.4321, -82.4567.');
  expect(calls('POST')).toEqual([]);
  type(popUp, 'Map point', '27.4525,-82.4125');
  expect(popUp.queryByRole('alert')).toBeNull();
  tap('Save', popUp);
  await closed();
  expect(sent('POST')).toEqual([['/admin/community-gates/neighborhoods/n4/gates', {
    label: 'Vendor South', accessKind: 'vendor', status: 'verified', entryOk: true, exitOk: true, lat: 27.4525, lng: -82.4125, laneNote: null, hoursRule: WEEKDAYS,
  }]]);
});

it('Delete asks first, and so does leaving with something typed', async () => {
  render(<Page />);
  await loaded();
  tap(/^Main gate/);
  const popUp = await sheet();
  type(popUp, 'Name', 'Front gate');
  tap('Close', popUp);
  tap('Cancel', within(await screen.findByRole('dialog', { name: 'Confirmation' })));
  expect(popUp.getByLabelText('Name')).toHaveValue('Front gate');
  tap('Delete', popUp);
  const question = within(await screen.findByRole('dialog', { name: 'Confirmation' }));
  expect(question.getByText('Delete Main gate?')).toBeInTheDocument();
  expect(calls('DELETE')).toEqual([]);
  tap('Delete', question);
  await closed();
  expect(calls('DELETE')[0][0]).toBe('/admin/community-gates/gates/g1');
  expect(screen.queryByText('Main gate')).toBeNull();
});

it('a lost connection is said beside Save, and what was typed stays', async () => {
  answers.PATCH = () => { throw new TypeError('Failed to fetch'); };
  render(<Page />);
  await loaded();
  tap(/^Main gate/);
  const popUp = await sheet();
  type(popUp, 'Name', 'Front gate');
  tap('Save', popUp);
  expect(await popUp.findByRole('alert')).toHaveTextContent('Not saved. Check your connection and try again.');
  expect(popUp.getByLabelText('Name')).toHaveValue('Front gate');
});

it('a search finds a neighborhood, an entrance, or what it says', async () => {
  const { rerender } = render(<Page />);
  await loaded();
  const names = () => cards().map(([name]) => name);
  rerender(<Page words="PALM" />);
  expect(names()).toEqual(['No entrance']);
  rerender(<Page words="oak" />);
  expect(cards()).toEqual([['Oak Lakes', 'Main gateGuardhouse, 2 min waitRight lane', 'North gateResident only']]);
  rerender(<Page words="sarasota" />);
  expect(names()).toEqual(['No entrance', 'Pine Lakes']);
  rerender(<Page words="right lane" />);
  expect(cards()).toEqual([['Oak Lakes', 'Main gateGuardhouse, 2 min waitRight lane']]);
  rerender(<Page words="zzz" />);
  expect(screen.getByText('Nothing matches.')).toBeInTheDocument();
  // The list is whole, so a search asks the server nothing.
  expect(calls('list')).toHaveLength(1);
});

it.each([
  ['Verified', [['Pine Lakes', 'Back gateExit only'], ['Oak Lakes', 'Main gateGuardhouse, 2 min waitRight lane']]],
  ['not verified', [['Pine Lakes', 'Pine gateGuardhouse, 40 sec waitNot verified, seen 6 daysVerify']]],
  ['resident', [['Oak Lakes', 'North gateResident only']]],
  ['disputed', [['Quiet Cove', 'South gateGuardhouseDisputedVerify']]],
  ['closed', [['Quiet Cove', 'West gateGuardhouseClosed for nowVerify']]],
])('a search for the status "%s" shows the entrances that have it, and no others', async (words, found) => {
  hoods[2].gates = [pin({ id: 'g5', label: 'South gate', status: 'disputed' }), pin({ id: 'g6', label: 'West gate', status: 'temp_closed' })];
  render(<Page words={words} />);
  await waitFor(() => expect(cards()).toEqual(found));
});

it('a neighborhood without an entrance is found by its name, also with no visit coming up', async () => {
  const { rerender } = render(<Page />);
  await loaded();
  expect(screen.queryByText('Quiet Cove')).toBeNull();
  rerender(<Page words="cove" />);
  expect(cards()).toEqual([['No entrance', 'Quiet CoveAdd']]);
  tap('Add to Quiet Cove');
  expect((await sheet()).getByText('Quiet Cove')).toBeInTheDocument();
});

it.each([
  ['another entrance', /^Main gate/],
  ['a new entrance', 'Add to Palm Village'],
])('an answer that comes after its pop-up was closed leaves %s open, with what was typed', async (_name, next) => {
  let answer;
  answers.PATCH = () => new Promise((resolve) => { answer = resolve; });
  render(<Page />);
  await loaded();
  tap(/^Pine gate/);
  let popUp = await sheet();
  tap('Verify', popUp);
  await waitFor(() => expect(calls('PATCH')).toHaveLength(1));
  tap('Close', popUp);
  await closed();
  tap(next);
  popUp = await sheet();
  type(popUp, 'Name', 'Front gate');
  await act(async () => answer({}));
  await waitFor(() => expect(calls('list')).toHaveLength(2));
  await act(async () => {});
  expect(popUp.getByLabelText('Name')).toHaveValue('Front gate');
});

it('a list that did not load says so, with Retry', async () => {
  const load = answers.list;
  answers.list = () => { throw refusal('Request failed', 500); };
  render(<Page />);
  expect(await screen.findByText('This did not load.')).toBeInTheDocument();
  answers.list = load;
  tap('Retry');
  await loaded();
});

it.each([
  [{ gatesInserted: 2, gatesUpdated: 1 }, '2 new entrances, 1 updated.'],
  [{ gatesInserted: 1, gatesUpdated: 0 }, '1 new entrance.'],
  [{ gatesInserted: 0, gatesUpdated: 0 }, 'Nothing new.'],
])('Scan looks through the drives and says what it found (%o)', async (answer, words) => {
  let end;
  answers.scan = () => new Promise((resolve) => { end = () => resolve(answer); });
  const reload = vi.fn();
  const { result } = renderHook(() => useScan(reload));
  act(() => { void result.current.start(); });
  expect(result.current).toMatchObject({ busy: true, said: 'Scanning' });
  expect(reload).not.toHaveBeenCalled();
  await act(async () => end());
  expect(result.current).toMatchObject({ said: words });
  expect(result.current.busy).toBeUndefined();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(sent('scan')).toEqual([['/admin/community-gates/mine', { dryRun: false, lookbackDays: 210 }]]);
});

it('a scan that was refused says why', async () => {
  answers.scan = () => { throw refusal('A GPS gate scan is already running. Try again in a moment.'); };
  const { result } = renderHook(() => useScan(vi.fn()));
  await act(async () => result.current.start());
  render(<Page scan={result.current} />);
  expect(screen.getByRole('alert')).toHaveTextContent('Not scanned. A GPS gate scan is already running. Try again in a moment.');
  await loaded();
});
