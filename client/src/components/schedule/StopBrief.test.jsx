// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const adminFetch = vi.hoisted(() => vi.fn());
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
import { StopBrief, membersOf } from './StopBrief';

const VISIT = { id: 'v1', customerId: 'c1', propertyId: 'home-1', address: '12 Palm Ave, Parrish, FL' };
const brief = (item) => ({ facts: { customer_asked: { items: [{ kind: 'portal_message', at: '2026-12-20T15:00:00Z', ...item }] } } });
const show = (service) => <MemoryRouter><StopBrief services={[service]} onOpenDetails={vi.fn()} /></MemoryRouter>;

afterEach(() => { cleanup(); adminFetch.mockReset(); });

it('shows the warnings before the server answers, says the rest is loading, then shows it', async () => {
  adminFetch.mockResolvedValue(brief({ text: 'Skip the back yard', accountWide: true }));
  render(show({
    ...VISIT, lastLineServiceDate: '2026-10-28', lastLineServiceNotes: 'Treated lanai', billingLane: { openBalance: 45 },
    propertyAlerts: [
      { type: 'gate', text: 'Gate: #4812' }, { type: 'access', text: 'Side gate sticks' }, { type: 'pet', text: 'Dog in backyard' },
      { type: 'chemical', text: 'Asthma in the home' }, { type: 'service_pref', text: 'Exterior only' }, { type: 'special', text: 'Do not spray: herb bed' },
    ],
  }));
  const rest = ['Side gate sticks', 'Dog in backyard', 'Skip the back yard', /Treated lanai/, /\$45/];
  const warnings = ['Asthma in the home', 'Exterior only', 'herb bed'];
  warnings.forEach((text) => expect(screen.getByText(text)).toBeVisible());
  expect(screen.getByRole('status')).toHaveTextContent('Loading the rest…');
  await act(async () => {});
  expect(screen.queryByRole('status')).toBeNull();
  [...warnings, ...rest, /may be about another home/].forEach((text) => expect(screen.getByText(text)).toBeVisible());
});

it.each([['property', { propertyId: 'home-2' }], ['address', { address: '9 Elm St, Parrish, FL' }]])(
  "drops the old home's request when the visit's %s changes, a late answer included", async (_, moved) => {
    const answers = [];
    adminFetch.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    const { rerender } = render(show(VISIT));
    await act(async () => answers[0](brief({ text: 'Old home words' })));
    expect(screen.getByText('Old home words')).toBeVisible();
    rerender(show({ ...VISIT, ...moved }));
    expect(screen.queryByText('Old home words')).toBeNull();
    rerender(show(VISIT));
    rerender(show({ ...VISIT, ...moved }));
    await act(async () => { answers[2](brief({ text: 'Old home words' })); answers[3](brief({ text: 'New home words' })); });
    expect(screen.getByText('New home words')).toBeVisible();
    expect(screen.queryByText('Old home words')).toBeNull();
  });

it('shows a request sent since on the way back to the app, and keeps it when a later read fails', async () => {
  adminFetch.mockResolvedValueOnce(brief({ text: 'Skip the back yard' })).mockResolvedValueOnce(brief({ text: 'Wasps by the garage' }));
  render(show(VISIT));
  expect(await screen.findByText('Skip the back yard')).toBeVisible();
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.getByText('Wasps by the garage')).toBeVisible();
  expect(screen.queryByText('Skip the back yard')).toBeNull();
  adminFetch.mockRejectedValue(new Error('offline'));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(adminFetch).toHaveBeenCalledTimes(3);
  expect(screen.getByText('Wasps by the garage')).toBeVisible();
});

it('says in Know that something did not load, whether no answer came or a read behind it failed', async () => {
  adminFetch.mockRejectedValueOnce(new Error('offline'));
  const { unmount } = render(show(VISIT));
  const know = await screen.findByRole('region', { name: 'Know' });
  expect(within(know).getByRole('alert')).toHaveTextContent('Some of this visit could not load.');
  unmount();
  adminFetch.mockResolvedValueOnce({ brief: null, incomplete: true }).mockResolvedValueOnce({ brief: null });
  render(show(VISIT));
  expect(await screen.findByRole('alert')).toBeVisible();
  // It goes with the next answer that has everything.
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Know' })).toBeNull();
});

it('opens cut-off notes from the last visit in place with a tap, and leaves short ones plain', async () => {
  const long = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(120);
  const shown = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(40);
  adminFetch.mockResolvedValue({ facts: {} });
  const visit = { ...VISIT, lastLineServiceDate: '2026-10-28', lastLineServiceNotes: 'Treated the lanai and the herb garden' };
  const { unmount } = render(show(visit));
  const row = await screen.findByRole('button', { name: /Treated the lanai/ });
  expect(row).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(row);
  expect(row).toHaveAttribute('aria-expanded', 'true');
  expect(row.querySelector('.stop-brief-clamp')).toBeNull();
  unmount();
  long.mockReturnValue(40);
  render(show(visit));
  expect(await screen.findByText(/Treated the lanai/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Treated the lanai/ })).toBeNull();
  long.mockRestore(); shown.mockRestore();
});

it('leads with why we are here and what the customer waits for, never what we promised, without where or when it was said', async () => {
  adminFetch.mockResolvedValue({ facts: { past_visits: [], visit_context: {
    why: { source: 'call', at: '2026-12-20T15:00:00Z', text: 'Fire ants by the front door.' },
    // An answer from before the list went still carries it.
    we_owe: [{ text: 'Check the lanai', since: '2026-12-21', source: 'sms' }],
    waiting: [{ text: 'Wants the lawn report', since: '2026-12-22', source: 'email' }],
    emails: [{ text: 'Asks if the spray is safe for dogs.', since: '2026-12-19' }], account_wide: false,
  } } });
  render(show({ ...VISIT, propertyAlerts: [
    { type: 'chemical', text: 'Asthma in the home' }, { type: 'pet', text: '[call 2026-12-20] Dog: uses front door' },
    { type: 'special', text: '[call 2026-12-20] Community/HOA: Twin Rivers' }, { type: 'new_customer', text: 'New customer — first visit' },
  ] }));
  await act(async () => {});
  const rows = [...document.querySelectorAll('.stop-brief-row')].map((row) => [...row.children].map((cell) => cell.textContent));
  expect(rows).toEqual([
    ['Sensitivity', 'Asthma in the home'],
    ['Why', 'Fire ants by the front door.'],
    ['Waiting', 'Wants the lawn report'],
    ['Emailed', 'Asks if the spray is safe for dogs.'],
    ['Dog', 'uses front door'],
    ['Community/HOA', 'Twin Rivers'],
    ['Last visit', 'New customer'],
  ]);
});

it('shows the home note, away lines, visit note and mowing days, and a booking note only once', async () => {
  const answer = {
    ...brief({ kind: 'booking_note', text: 'Text me first' }),
    homeNote: { customerId: 'c1', note: { body: 'Spigot is behind the hedge' } }, awayWatch: { lines: ['Away until Jan 3'] },
  };
  adminFetch.mockResolvedValue(answer);
  const visit = { ...VISIT, propertyAlerts: [
    { type: 'note', text: 'Text me first' }, { type: 'note', text: 'Bring the ladder' }, { type: 'mowing', text: 'Mowed on Tuesdays' },
  ] };
  const { rerender } = render(show(visit));
  for (const text of ['Spigot is behind the hedge', 'Away until Jan 3', 'Bring the ladder', 'Mowed on Tuesdays', 'Text me first']) {
    expect(await screen.findByText(text)).toBeVisible();
  }
  rerender(show({ ...visit, customerId: 'c2' }));
  await act(async () => {});
  expect(screen.queryByText('Spigot is behind the hedge')).toBeNull();
});

it('says the words may be about another home when the customer has several', async () => {
  adminFetch.mockResolvedValue({ facts: { visit_context: { why: { source: 'lead', at: '2026-12-20T15:00:00Z', text: 'Lawn care' }, account_wide: true } } });
  render(show(VISIT));
  expect(await screen.findByText('May be about another home')).toBeVisible();
});

it.each([
  ['Text me first\nBring the ladder', 'Bring the ladder'],
  ['Self-booked. Notes: Text me first — Unit: 5', 'Unit: 5'],
  ['Self-booked. Notes: Text me first', null],
  ['Text me first thing in the morning', 'Text me first thing in the morning'],
  ['Booked via phone call. Call SID: CA0123456789abcdef. Auto-assigned technician: Taylor Fixture. Roof rats in the attic.', 'Roof rats in the attic.'],
  ['Booked via phone call. Call SID: CA0123456789abcdef.', null],
  ['Booked via phone call. Text me first', null],
])('takes only the words already under Customer asked out of the visit note %j', async (note, left) => {
  adminFetch.mockResolvedValue(brief({ kind: 'booking_note', text: 'Text me first' }));
  render(show({ ...VISIT, propertyAlerts: [{ type: 'note', text: note }] }));
  await act(async () => {});
  const row = [...document.querySelectorAll('.stop-brief-row')].find((el) => el.children[0].textContent === 'Visit');
  expect(row ? row.children[1].textContent : null).toBe(left);
});

it('names the service behind each reason and note on a stop with two, and shows shared words once', async () => {
  const context = (text) => ({ facts: { visit_context: {
    why: { source: 'call', at: '2026-12-20T15:00:00Z', text }, waiting: [{ text: 'Check the lanai', since: '2026-12-21', source: 'sms' }], account_wide: false,
  } } });
  adminFetch.mockImplementation(async (path) => context(path.includes('/v1/') ? 'Ants in the kitchen.' : 'Brown spots in the lawn.'));
  const mowing = { type: 'mowing', text: 'Mowed on Tuesdays' };
  render(<MemoryRouter><StopBrief onOpenDetails={vi.fn()} services={[
    { ...VISIT, serviceType: 'Pest Control', propertyAlerts: [mowing] },
    { ...VISIT, id: 'v2', serviceType: 'Lawn Assessment', propertyAlerts: [mowing, { type: 'note', text: 'Bring the soil probe' }] },
  ]} /></MemoryRouter>);
  await act(async () => {});
  expect([...document.querySelectorAll('.stop-brief-row')].map((row) => [...row.children].map((cell) => cell.textContent))).toEqual([
    ['Why', 'Ants in the kitchen.Pest Control'],
    ['Why', 'Brown spots in the lawn.Lawn Assessment'],
    ['Waiting', 'Check the lanai'],
    ['Mowing', 'Mowed on Tuesdays'],
    ['Visit', 'Bring the soil probeLawn Assessment'],
  ]);
});

it('shows what to be careful of in red, hazards first, and leaves out a warning marked wrong', async () => {
  const flag = (questionId, title, tone, more) => ({ questionId, title, tone, status: 'open', source: 'Customer text', ...more });
  adminFetch.mockResolvedValue({
    accessFlags: [
      flag('notice', 'Someone at home needs notice or care', 'plain', { quote: 'Knock first' }),
      flag('dog', 'Dog or other animal may be loose', 'amber', { quote: 'Max is out back until noon' }),
      flag('access', 'Access problem on an earlier visit', 'amber', { status: 'wrong' }),
    ],
    facts: {
      labelAnimalWarnings: [{ kind: 'dog', label: 'Dog', names: ['Max'], lines: ['Keep off until dry.'] }],
      labelGrassWarnings: { heading: 'St. Augustine', lines: ['Do not use Product X.'] },
      lawnPreSprayBrief: { summary: 'Mow height 4 in', alerts: [{ code: 'wind', text: 'Wind over 10 mph', severity: 'warn' }] },
    },
  });
  render(show(VISIT));
  await act(async () => {});
  const rows = [...document.querySelectorAll('.stop-brief-row')].map((row) => [...row.children].map((cell) => cell.textContent).concat(row.className.includes('--warn')));
  expect(rows).toEqual([
    ['Careful', 'Dog or other animal may be loose. Max is out back until noon', true],
    ['Label', 'Dog on file\nKeep off until dry.', true],
    ['Label', 'St. Augustine\nDo not use Product X.', true],
    ['Spray', 'Wind over 10 mph', true],
    ['Careful', 'Someone at home needs notice or care. Knock first', false],
    ['Spray', 'Mow height 4 in', false],
  ]);
});

it("shows the customer's photos once, marks them seen once opened, and has Details", async () => {
  const flagged = [{ id: 'p1', photoIds: ['a', 'b'], note: 'Nest by the garage' }];
  adminFetch.mockImplementation(async (path) => (path.endsWith('/visit-prep-photos')
    ? { photos: [{ id: 'a', url: 'https://example.test/a.jpg' }] } : { facts: { customerFlagged: flagged } }));
  const onOpenDetails = vi.fn();
  render(<MemoryRouter><StopBrief services={[VISIT, { ...VISIT, id: 'v2' }]} onOpenDetails={onOpenDetails} /></MemoryRouter>);
  await act(async () => {});
  expect(adminFetch.mock.calls[0][0]).toMatch(/\?peek=1&price=1$/);
  expect(adminFetch).not.toHaveBeenCalledWith('/admin/schedule/v1/visit-brief');
  fireEvent.click(screen.getByRole('button', { name: /Customer photos/ }));
  await act(async () => {});
  expect(adminFetch).toHaveBeenCalledWith('/admin/schedule/v1/visit-brief');
  expect(adminFetch).not.toHaveBeenCalledWith('/admin/schedule/v2/visit-brief');
  expect(screen.getAllByText('Nest by the garage')).toHaveLength(1);
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  fireEvent.click(screen.getByRole('button', { name: 'Open customer photo' }));
  expect(opened).toHaveBeenCalledWith('https://example.test/a.jpg', '_blank', 'noopener,noreferrer');
  opened.mockRestore();
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Details' }));
  expect(onOpenDetails).toHaveBeenCalledWith(VISIT);
});

it('says when the photos did not load, keeps the note, and loads them on a retry', async () => {
  let answer = async () => { throw new Error('offline'); };
  adminFetch.mockImplementation(async (path) => (path.endsWith('/visit-prep-photos') ? answer() : { facts: { customerFlagged: [{ id: 'p1', photoIds: ['a'], note: 'Nest by the garage' }] } }));
  render(show(VISIT));
  fireEvent.click(await screen.findByRole('button', { name: /Customer photos/ }));
  expect(await screen.findByText('Photos did not load.')).toBeInTheDocument();
  expect(screen.getByText('Nest by the garage')).toBeInTheDocument();
  answer = async () => ({ photos: [{ id: 'a', url: 'https://example.test/a.jpg' }] });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'Open customer photo' })).toBeInTheDocument();
  expect(screen.queryByText('Photos did not load.')).toBeNull();
});

it('keeps each note with its own spot and photos when the customer sent more than once', async () => {
  const flagged = [
    { id: 'p1', photoIds: ['a', 'b'], note: 'Nest by the door', locationOnProperty: 'garage_lanai' },
    { id: 'p2', photoIds: ['c'], note: 'Brown patch', locationOnProperty: 'other' },
    { id: 'p3', photoIds: [], locationOnProperty: 'back_yard' },
  ];
  adminFetch.mockImplementation(async (path) => (path.endsWith('/visit-prep-photos')
    ? { photos: ['a', 'b', 'c'].map((id) => ({ id, url: `https://example.test/${id}.jpg` })) } : { facts: { customerFlagged: flagged } }));
  render(show(VISIT));
  fireEvent.click(await screen.findByRole('button', { name: /Customer photos/ }));
  await act(async () => {});
  const sent = [...document.querySelectorAll('.stop-brief-sent')].map((el) => [el.textContent, ...[...el.querySelectorAll('img')].map((img) => img.getAttribute('src'))]);
  expect(sent).toEqual([
    ['Nest by the doorGarage / lanai', 'https://example.test/a.jpg', 'https://example.test/b.jpg'],
    ['Brown patch', 'https://example.test/c.jpg'],
    ['Back yard'],
  ]);
});

it.each([
  ['a pest that stings', { status: 'done', commonName: 'Paper wasp', hazards: { stinging: true, structural_threat: true } }, ['Photo may show Paper wasp: stinging']],
  ['a pest it could not name', { status: 'done', commonName: null, hazards: { stinging: true, venomous: true } }, ['Photo may show something: stinging, venomous']],
  ['a plant', { status: 'done', kind: 'plant', safetyLines: ['The sap burns skin.'], hazards: { toxic: true } }, ['The sap burns skin.']],
  ['both', { status: 'done', kind: 'combo', pest: { groupLabel: 'Wasps', hazards: { stinging: true } }, plant: { safetyLines: ['The sap burns skin.'] } }, ['Photo may show Wasps: stinging', 'The sap burns skin.']],
  ['nothing that hurts', { status: 'done', commonName: 'Ghost ant', hazards: { disease_vector: true } }, []],
  ['a read still running', { status: 'pending' }, []],
])("warns in red about what is in the customer's photo: %s", async (_, read, warnings) => {
  adminFetch.mockResolvedValue({ facts: { customerFlagged: [{ id: 'p1', photoIds: [], note: 'Look', read }] } });
  render(show(VISIT));
  await act(async () => {});
  await act(async () => {});
  expect([...document.querySelectorAll('.stop-brief-row--warn dd')].map((el) => el.textContent)).toEqual(warnings);
});

it('leads with what to do on site, and does not say the renter line again in the visit note', async () => {
  const line = 'Call the property manager from the site before starting: confirm approval, the price and who gets the bill.';
  adminFetch.mockResolvedValue({ facts: { visit_context: { why: { text: 'Dead rat smell' }, waiting: [], emails: [], do_on_site: [
    { label: 'First', text: `A renter booked this. ${line}`, replaces: line }, { label: 'Price', text: 'Say it before starting' },
  ] } } });
  render(show({ ...VISIT, propertyAlerts: [{ type: 'note', text: `${line} Booked via phone call. Call SID: CA123. Park on the left` }] }));
  const block = await screen.findByRole('region', { name: 'Do on site' });
  expect(block).toHaveTextContent(`FirstA renter booked this. ${line}`);
  expect(screen.getByTestId('stop-brief').firstChild).toBe(block);
  expect(screen.getAllByText(/property manager/)).toHaveLength(1);
  expect(screen.getByText('Park on the left')).toBeVisible();
});

it('shows no Do on site block on an ordinary visit', async () => {
  adminFetch.mockResolvedValue({ facts: { visit_context: { why: { text: 'Ants' }, waiting: [], emails: [] } } });
  render(show(VISIT));
  expect(await screen.findByText('Ants')).toBeVisible();
  expect(screen.queryByText('Do on site')).toBeNull();
});

it('shows the sensitivity and pets the job card just read over what the schedule loaded this morning', () => {
  adminFetch.mockResolvedValue({ facts: {} });
  const visit = { ...VISIT, propertyAlerts: [{ type: 'chemical', text: 'Old allergy' }, { type: 'pet', text: 'Old dog' }, { type: 'service_pref', text: 'Skip eave/cobweb sweep' }] };
  const card = { serviceId: VISIT.id, notes: { chemicalSensitivity: 'Asthma in the home', pets: null, petsSecured: 'Cat in the garage' } };
  const rowsWith = (read) => { render(<MemoryRouter><StopBrief services={[visit]} card={read} onOpenDetails={vi.fn()} /></MemoryRouter>);
    const rows = [...document.querySelectorAll('.stop-brief-row')].map((el) => el.textContent); cleanup(); return rows; };
  expect(rowsWith(card)).toEqual(['SensitivityAsthma in the home', 'ServiceSkip eave/cobweb sweep', 'PetsCat in the garage', 'PetsOld dog']);
  expect(rowsWith({ ...card, serviceId: 'another' })).toEqual(['SensitivityOld allergy', 'ServiceSkip eave/cobweb sweep', 'PetsOld dog']);
});

it('adds a note about the home', async () => {
  adminFetch.mockImplementation(async (path, options) => (options?.method === 'PUT'
    ? { note: { id: 'n1', revision: 1, body: 'Key under the pot' } } : { facts: {}, homeNote: { customerId: 'c1', note: null } }));
  render(show(VISIT));
  const bar = await screen.findByRole('textbox', { name: 'About this home' });
  fireEvent.change(bar, { target: { value: 'Key under the pot' } });
  await act(async () => { fireEvent.keyDown(bar, { key: 'Enter' }); });
  const [path, options] = adminFetch.mock.calls.find(([, opts]) => opts?.method === 'PUT');
  expect(path).toBe('/admin/schedule/v1/home-note');
  expect(JSON.parse(options.body)).toMatchObject({ body: 'Key under the pot', expectedCustomerId: 'c1' });
});

it('puts the way in and what to know ahead of the products, and the rest after them', async () => {
  adminFetch.mockResolvedValue(brief({ text: 'Skip the back yard' }));
  render(<MemoryRouter><StopBrief services={[{ ...VISIT, propertyAlerts: [{ type: 'chemical', text: 'Asthma in the home' }] }]} access={<p>Gate 4812</p>} onOpenDetails={vi.fn()}><p>Products here</p></StopBrief></MemoryRouter>);
  await act(async () => {});
  const words = document.body.textContent;
  const at = ['Gate 4812', 'Asthma in the home', 'Products here', 'Skip the back yard', 'Details'].map((text) => words.indexOf(text));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
});

it.each([['Lawn Care', 'Sprinklers, pets, second contact'], ['Tree & Shrub Care', 'Sprinklers, pets, second contact'], ['Cockroach Treatment', 'Pets, second contact']])('a %s visit offers "%s"', async (serviceType, label) => {
  adminFetch.mockImplementation(async (path) => (path.includes('visit-customer-info')
    ? { info: { customerId: 'c1', editable: true, sprinklers: { wateringDays: [] }, pets: { pets: [] } } } : { facts: {} }));
  render(show({ ...VISIT, serviceType }));
  fireEvent.click(await screen.findByRole('button', { name: label }));
  expect(await screen.findByRole('region', { name: 'Pets' })).toBeInTheDocument();
  expect(Boolean(screen.queryByRole('region', { name: 'Sprinklers' }))).toBe(label.startsWith('Sprinklers'));
});

vi.mock('../protocols/VisitSop', () => ({ VisitSopSheet: ({ visit }) => <div role="dialog" aria-label={`SOP ${visit.id}`} /> }));
it('opens the SOP of each service, where it is opened, downloaded and shared', async () => {
  adminFetch.mockResolvedValue({ facts: {} });
  render(<MemoryRouter><StopBrief onOpenDetails={vi.fn()} services={[{ ...VISIT, serviceType: 'Pest Control' }, { ...VISIT, id: 'v2', serviceType: 'Lawn Care' }]} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /^SOP: Lawn Care/ }));
  expect(await screen.findByRole('dialog', { name: 'SOP v2' })).toBeInTheDocument();
});

it('shows the whole stop, the tapped visit first, without a finished one', () => {
  const at = (id, status) => ({ ...VISIT, id, status, visit: { id: 'stop-1' } });
  const day = [at('a', 'confirmed'), at('b', 'confirmed'), at('c', 'completed')];
  expect(membersOf(day[1], day).map(({ id }) => id)).toEqual(['b', 'a']);
});

it("lists the AI's notes for a WDO inspection, and leaves out a question with no answer", async () => {
  adminFetch.mockResolvedValue({ facts: {}, brief: { type: 'wdo_inspection', brief: {
    risk_score: 'High', risk_reason: 'Built in 1978', top_3_priorities: ['Garage sill', 'Lanai posts'], top_3_unknowns: [], vulnerabilities: ['Slab foundation'], homeowner_questions: ['Any past treatment?'],
  } } });
  render(show(VISIT));
  await screen.findByText('Slab foundation');
  expect([...document.querySelectorAll('.stop-brief-row')].map((row) => [...row.children].map((cell) => cell.textContent))).toEqual([
    ['Risk', 'High. Built in 1978'], ['Look at', 'Garage sill\nLanai posts'], ['Weak spots', 'Slab foundation'], ['Ask', 'Any past treatment?'],
  ]);
});

it('names the plan to offer when the home has none', async () => {
  adminFetch.mockResolvedValue({ facts: { addon_prompt: { targetLabel: 'Lawn Care', headline: 'No Lawn Care plan on file' } } });
  render(show(VISIT));
  expect(await screen.findByText('No Lawn Care plan on file')).toBeVisible();
  expect(screen.getByText('Offer')).toBeVisible();
});

it('shows the price of every visit on the stop, what makes it up, what to collect, and a shared price list once', async () => {
  const groups = [{ title: 'Trapping', rows: [{ label: 'Each extra check', price: '$95' }] }];
  const prices = {
    v1: { name: 'Rodent Sanitation', amount: '$790', rows: [{ label: 'Up to 750 sq ft', price: '$695' }], groups },
    v2: { name: 'Rodent Trapping', amount: null, rows: [], groups },
  };
  adminFetch.mockImplementation(async (url) => ({ price: prices[url.split('/')[3]] }));
  const { container } = render(<MemoryRouter><StopBrief onOpenDetails={vi.fn()} services={[{ ...VISIT, billingLane: { openBalance: 45 } }, { ...VISIT, id: 'v2' }]} /></MemoryRouter>);
  await act(async () => {});
  const price = screen.getByRole('region', { name: 'Price' });
  expect([...price.querySelectorAll('.stop-price-row')].map((row) => row.textContent)).toEqual([
    'Rodent Sanitation$790', 'Up to 750 sq ft$695', expect.stringMatching(/^Collect.*\$45/), 'Each extra check$95',
  ]);
  expect(container.textContent.match(/Collect/g)).toHaveLength(1);
});

it('has no Price section when the server sends no price and nothing is owed', async () => {
  adminFetch.mockResolvedValue(brief({ text: 'Skip the back yard' }));
  render(show(VISIT));
  await act(async () => {});
  expect(screen.queryByRole('region', { name: 'Price' })).toBeNull();
});

it('says when someone else pays and the office has no invoice email for them yet', async () => {
  adminFetch.mockResolvedValue(brief({ text: 'x' }));
  const { rerender } = render(show({ ...VISIT, payerUnconfirmed: true }));
  expect(screen.getByText('Payer not confirmed')).toBeVisible();
  rerender(show({ ...VISIT, payerUnconfirmed: false }));
  expect(screen.queryByText('Payer not confirmed')).toBeNull();
  await act(async () => {});
});
