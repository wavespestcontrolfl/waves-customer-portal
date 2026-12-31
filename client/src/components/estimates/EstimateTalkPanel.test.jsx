// @vitest-environment jsdom
import React, { useState } from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../tech/DictationButton', () => ({
  default: ({ title, onAppend }) => <button type="button" onClick={() => onAppend(globalThis.spoken)}>{title}</button>,
}));
const { default: EstimateTalkPanel } = await import('./EstimateTalkPanel');

const SENIOR = { discount_key: 'senior', name: 'Senior Discount', discount_type: 'percentage', amount: 5 };
const priced = (form) => ({
  recurring: { savings: 0, services: [
    ...(form.svcPest ? [{ service: 'pest_control', name: 'Pest', visitsPerYear: 4, annualAfterDiscount: 400 }] : []),
    ...(form.svcMosquito ? [{ service: 'mosquito', name: 'Mosquito', visitsPerYear: 9, annualAfterDiscount: 900 }] : []),
  ] },
  oneTime: { items: [], specItems: [], membershipFee: 0 },
  manualDiscount: form.manualDiscountPreset ? { type: 'PERCENT', value: 5, label: 'Senior Discount', amount: 20, recurringAmount: 20, oneTimeAmount: 0 } : null,
});
const calls = { generate: vi.fn(), save: vi.fn(), send: vi.fn(), lookup: vi.fn(), openDetails: vi.fn() };

function Screen({ form: start = {}, over = {} }) {
  const [form, setForm] = useState({ address: '1 Example Way', customerName: 'Jordan Sample', homeSqFt: '2000', lotSqFt: '9000', manualDiscountType: 'NONE', manualDiscountPreset: '', mosquitoProgram: 'monthly12', pestFreq: '4', ...start });
  const [estimate, setEstimate] = useState(null);
  const [savedId, setSavedId] = useState(null);
  const change = (values) => { setForm((f) => ({ ...f, ...(typeof values === 'function' ? values(f) : values) })); setSavedId(null); };
  const tool = {
    form, estimate, savedId, lookupStatus: { type: 'ok' }, hasProfile: true, discounts: [SENIOR], discountsReady: true, flags: {}, lawnSqFt: 4000,
    set: (k, v) => { change({ [k]: v }); if (k !== 'notes' && k !== 'clientNoteShown') setEstimate(null); },
    toggle: (k) => { change((f) => ({ [k]: !f[k] })); setEstimate(null); },
    applyDiscount: (k) => { change({ manualDiscountPreset: k, manualDiscountType: k ? 'PERCENT' : 'NONE' }); setEstimate(null); },
    generate: async (opts) => { calls.generate(form); const result = over.fail ? (opts.tell(over.fail), null) : priced(form); setEstimate(result); return result; },
    save: async () => { calls.save(form); setSavedId('est-1'); return { id: 'est-1' }; },
    send: () => calls.send(form), lookup: calls.lookup, openDetails: calls.openDetails, who: {}, ...over,
  };
  return <EstimateTalkPanel tool={tool} />;
}
const say = (text) => { globalThis.spoken = text; fireEvent.click(screen.getByRole('button', { name: 'Say what they need' })); };

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('EstimateTalkPanel', () => {
  it('finding a customer: shows every match, exact leads before sound-alikes, and New customer above the list', () => {
    const customers = Array.from({ length: 12 }, (_, n) => ({ id: `c-${n}`, firstName: 'Richard', lastName: `Sample${n}`, address: '1 Example Way', phone: '+19415550100' }));
    const who = {
      search: 'Richard', setSearch: vi.fn(), status: 'done', leadStatus: 'done', pickCustomer: vi.fn(), pickLead: vi.fn(),
      customers: [...customers, { id: 'near', firstName: 'Ricardo', lastName: 'Alike', approximate: true }],
      leads: [{ id: 'l-1', first_name: 'Richard', last_name: 'Lead' }], paging: { shown: 13, total: 40, more: 'idle', onMore: vi.fn() },
    };
    render(<Screen form={{ address: '', customerName: '' }} over={{ who }} />);
    const names = screen.getAllByRole('button').map((button) => button.textContent);
    expect(names.filter((name) => name.startsWith('Richard Sample'))).toHaveLength(12);
    expect(names.findIndex((name) => name.startsWith('Richard Lead'))).toBeLessThan(names.findIndex((name) => name.startsWith('Ricardo')));
    expect(names.indexOf('New customer')).toBeLessThan(names.findIndex((name) => name.startsWith('Richard')));
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    expect(who.paging.onMore).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Richard Sample11.*\(941\) 555-0100/ }));
    expect(who.pickCustomer).toHaveBeenCalledWith(customers[11]);
  });

  it('prices what was said, with the discount, and saves before it sends', async () => {
    render(<Screen />);
    say('Pest control, add the senior discount.');
    expect(await screen.findByText('$100.00')).toBeInTheDocument();
    expect(screen.getByText('5% off for the year')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(calls.send).toHaveBeenCalledTimes(1));
    expect(calls.save.mock.calls[0][0]).toMatchObject({ svcPest: true, manualDiscountPreset: 'senior' });
    expect(calls.generate).toHaveBeenCalledTimes(1);
  });

  // From a blank page an iPhone hands the estimate link to the customer app, which cannot show a draft.
  it('Preview waits on a page of our own site, never a blank one, then shows the saved estimate', async () => {
    const page = { closed: false, close: vi.fn(), location: { host: '', replace: vi.fn() } };
    const open = vi.spyOn(window, 'open').mockReturnValue(page);
    const viewUrl = `${window.location.origin}/estimate/tok-1`;
    render(<Screen over={{ save: async () => ({ id: 'est-1', viewUrl }) }} />);
    say('Pest control.');
    await screen.findByText('$100.00');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(open).toHaveBeenCalledWith('/waves-logo-ui.png', '_blank');
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 120); }); });
    expect(page.location.replace).not.toHaveBeenCalled();
    page.location.host = window.location.host;
    await waitFor(() => expect(page.location.replace).toHaveBeenCalledWith(`${viewUrl}?adminPreview=1`));
    open.mockRestore();
  });

  it('Preview of a saved estimate opens it directly', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(<Screen over={{ savedId: 'est-1', savedViewUrl: 'https://portal.example/estimate/tok-1' }} />);
    say('Pest control.');
    await screen.findByText('$100.00');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://portal.example/estimate/tok-1?adminPreview=1', '_blank', 'noopener,noreferrer'));
    expect(open).toHaveBeenCalledTimes(1);
    open.mockRestore();
  });

  it('lists the services as soon as it opens, and a tap on one adds it, then takes it off', async () => {
    render(<Screen />);
    fireEvent.click(screen.getByRole('switch', { name: 'Recurring pest control' }));
    expect(await screen.findByText('$100.00')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.focus(screen.getByLabelText('Search services'));
    fireEvent.click(screen.getByRole('switch', { name: 'Recurring pest control', checked: true }));
    expect(screen.getByText('Recurring pest control removed')).toBeInTheDocument();
  });

  it('puts each microphone inside its box, and does not repeat what was said', async () => {
    render(<Screen />);
    say('pest control');
    await screen.findByText('$100.00');
    for (const name of ['Say what they need', 'Say the note']) expect(screen.getByRole('button', { name }).closest('.ask-bar')).not.toBeNull();
    expect(screen.queryByText(/Heard/)).toBeNull();
  });

  it('holds the price and Send until an open question is answered', async () => {
    render(<Screen />);
    say('pest control and mosquito');
    expect(screen.getByText('How many a year?')).toBeInTheDocument();
    expect(calls.generate).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '9' }));
    expect(await screen.findByRole('button', { name: 'Send' })).toBeInTheDocument();
    expect(calls.generate.mock.calls[0][0].mosquitoProgram).toBe('seasonal9');
  });

  it.each([
    ['recurring pest control', 'svcPest', {}, false],
    ['recurring lawn care', 'svcLawn', {}, false],
    ['tree and shrub care', 'svcTs', {}, false],
    ['recurring pest control', 'svcPest', { form: { commercialRiskType: 'office_low' }, over: { commercial: true } }, true],
  ])('an opened %s row asks how many a year only when the customer does not pick it (%s, %o)', async (words, key, props, asks) => {
    render(<Screen {...props} form={{ ...props.form, [key]: true }} />);
    const row = (await screen.findAllByRole('button', { expanded: false })).find((button) => button.textContent.toLowerCase().startsWith(words));
    fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryAllByText('How many a year?')).toHaveLength(asks ? 1 : 0);
  });

  it('shows the property above the services, and prices a changed size once it is entered', async () => {
    render(<Screen form={{ svcPest: true, bedArea: '1500', hasPool: 'YES', hasPoolCage: 'YES', poolCageSize: 'MEDIUM', shrubDensity: 'MODERATE', nearWater: 'NO' }} />);
    await screen.findByText('$100.00');
    const row = (name) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
    expect(row('Size')).toHaveTextContent('2,000 home, 9,000 lot sq ft');
    expect(row('Yard')).toHaveTextContent('4,000 lawn, 1,500 beds sq ft');
    expect(row('Pool')).toHaveTextContent('Yes, medium cage');
    expect(row('Landscape')).toHaveTextContent('Moderate shrubs, no water');
    fireEvent.click(row('Size'));
    const home = screen.getByLabelText('Home sq ft');
    fireEvent.change(home, { target: { value: '2,600' } });
    expect(calls.generate).toHaveBeenCalledTimes(1);
    fireEvent.blur(home);
    await waitFor(() => expect(calls.generate).toHaveBeenCalledTimes(2));
    expect(calls.generate.mock.calls[1][0].homeSqFt).toBe('2600');
  });

  it('shows the satellite pictures and how the home is built, and nothing for what the lookup did not find', async () => {
    const { rerender } = render(<Screen over={{ satellite: { closeUrl: 'https://maps.example/a', superCloseUrl: 'https://maps.example/b' }, profile: { constructionMaterial: 'WOOD_FRAME', foundationType: 'SLAB' } }} />);
    expect(screen.getAllByRole('img', { name: /^The home from above/ })).toHaveLength(2);
    expect(screen.getByText('Wood frame, slab foundation')).toBeInTheDocument();
    expect(screen.getByText('Higher termite risk')).toBeInTheDocument();
    rerender(<Screen over={{ satellite: null, profile: { constructionMaterial: 'UNKNOWN', foundationType: 'UNKNOWN' } }} />);
    expect(screen.queryByRole('img', { name: /^The home from above/ })).toBeNull();
    expect(screen.queryByText('Built')).toBeNull();
  });

  it('puts the county photos first with when they were taken, and drops one that does not load', () => {
    render(<Screen over={{ satellite: { closeUrl: 'https://maps.example/a', countyPhotos: [{ url: 'https://county.example/lot', flown: 'Dec 2025 to Jan 2026' }] } }} />);
    const pictures = screen.getAllByRole('img', { name: /^The home from above/ });
    expect(pictures.map((img) => img.getAttribute('src'))).toEqual(['https://county.example/lot', 'https://maps.example/a']);
    expect(screen.getByText('Dec 2025 to Jan 2026')).toBeInTheDocument();
    fireEvent.error(pictures[0]);
    expect(screen.getAllByRole('img', { name: /^The home from above/ })).toHaveLength(1);
    expect(screen.queryByText('Dec 2025 to Jan 2026')).toBeNull();
  });

  it.each([
    ['little lawn read from the photos', { lawnSource: 'estimate' }, { estimatedTurfSf: 800 }, true],
    ['a size someone typed', { lawnSource: '' }, { estimatedTurfSf: 800 }, false],
    ['a normal lawn', { lawnSource: 'estimate' }, { estimatedTurfSf: 4000 }, false],
    ['no county records to judge by', { lawnSource: 'estimate' }, { estimatedTurfSf: 800, countyTurfCeilingSf: null }, false],
  ])('questions the lawn size: %s', (_name, over, profile, asks) => {
    render(<Screen over={{ ...over, profile: { turfSource: 'vision', countyTurfCeilingSf: 7000, ...profile } }} />);
    expect(screen.queryAllByText('Photos show little lawn. Check the yard')).toHaveLength(asks ? 1 : 0);
  });

  it('shows no property fact before the lookup, which starts on a tap', () => {
    render(<Screen over={{ hasProfile: false, lookupStatus: { type: '' } }} />);
    expect(screen.queryByText('Landscape')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    expect(calls.lookup).toHaveBeenCalledTimes(1);
  });

  it('gives a discount from its own section, and shows a visit count only when it is not the usual one', async () => {
    render(<Screen form={{ svcPest: true }} />);
    await screen.findByText('$100.00');
    expect(screen.queryByText('4 a year')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.click(screen.getByRole('button', { name: /^Senior Discount/ }));
    expect(await screen.findByText('5% off for the year')).toBeInTheDocument();
  });

  it('asks a technician why before it gives a discount, and gives none without a reason', async () => {
    const ask = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('Showed ID');
    const applyDiscount = vi.fn();
    render(<Screen form={{ svcPest: true }} over={{ everyDiscountNeedsReason: true, ask, applyDiscount }} />);
    await screen.findByText('$100.00');
    const give = () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); fireEvent.click(screen.getByRole('button', { name: /^Senior Discount/ })); };
    give();
    await waitFor(() => expect(ask).toHaveBeenCalledWith('Why give Senior Discount?', { input: 'Reason', confirmLabel: 'Add' }));
    expect(applyDiscount).not.toHaveBeenCalled();
    give();
    await waitFor(() => expect(applyDiscount).toHaveBeenCalledWith('senior', 'Showed ID'));
  });

  it('asks about words it did not understand instead of dropping them', () => {
    render(<Screen />);
    say('pest control and gutter cleaning');
    expect(screen.getByText('We don’t price “gutter cleaning”')).toBeInTheDocument();
    expect(calls.generate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Leave off' }));
    return waitFor(() => expect(calls.generate).toHaveBeenCalledTimes(1));
  });

  it('removes a service and puts it back with Undo', async () => {
    render(<Screen form={{ svcPest: true }} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Recurring pest control/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByText('Recurring pest control removed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('$100.00')).toBeInTheDocument();
  });

  it('asks before it prices a plan at a visit count nobody can pick', async () => {
    render(<Screen />);
    say('termite bait stations monthly');
    expect(screen.getByText('We don’t sell 12 a year')).toBeInTheDocument();
    expect(calls.generate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(calls.generate).toHaveBeenCalledTimes(1));
  });

  it('shows WaveGuard with nothing to edit or remove', async () => {
    const silver = { recurring: { tier: 'Silver', discount: 0.1, savings: 40, serviceCount: 2, services: [{ service: 'pest_control', name: 'Pest', visitsPerYear: 4, annualAfterDiscount: 400 }] }, oneTime: {} };
    render(<Screen form={{ svcPest: true }} over={{ estimate: silver }} />);
    expect(await screen.findByText('WaveGuard Silver')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /WaveGuard/ })).toBeNull();
  });

  it('takes a commercial property back to a home when somebody says so', () => {
    const set = vi.fn();
    render(<Screen form={{ propertyType: 'Commercial' }} over={{ commercial: true, set }} />);
    say('not commercial');
    expect(set).toHaveBeenCalledWith('isCommercial', 'NO');
    expect(set).toHaveBeenCalledWith('propertyType', 'Single Family');
  });

  it('removes a discount the way it removes a service', async () => {
    render(<Screen form={{ svcPest: true, manualDiscountPreset: 'senior', manualDiscountType: 'PERCENT', manualDiscountLabel: 'Senior Discount' }} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Senior Discount/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByText('Senior Discount removed')).toBeInTheDocument();
    await screen.findByText('$100.00');
    expect(screen.queryByText('5% off for the year')).toBeNull();
  });

  it('prices a commercial property here once the kind of business is known', async () => {
    const shop = { recurring: { savings: 0, services: [{ service: 'commercial_pest', name: 'Commercial Pest Control', visitsPerYear: 12, annualAfterDiscount: 1200 }] }, oneTime: {} };
    render(<Screen over={{ commercial: true, estimate: null, generate: calls.generate.mockResolvedValue(shop) }} />);
    say('pest control');
    expect(calls.generate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Restaurant' }));
    await waitFor(() => expect(calls.generate).toHaveBeenCalled());
  });

  it('sends a commercial service with no price to the office, never to the customer', async () => {
    const shop = { recurring: { savings: 0, services: [] }, oneTime: { specItems: [{ service: 'commercial_pest', name: 'Commercial Pest Control', quoteRequired: true }] } };
    render(<Screen form={{ svcWdo: true }} over={{ commercial: true, estimate: shop }} />);
    expect(await screen.findByText('Office quote')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
  });

  it('says a discount needs the office when this person may not give one', () => {
    render(<Screen over={{ discounts: [] }} />);
    say('pest control with the senior discount');
    expect(screen.getByText('Discounts need the office')).toBeInTheDocument();
  });

  it('shows a pricing problem once and does not keep asking the server', async () => {
    render(<Screen form={{ svcPest: true }} over={{ fail: 'Pricing is down.' }} />);
    expect(await screen.findByText('Pricing is down.')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.generate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(calls.generate).toHaveBeenCalledTimes(2));
  });

  it('writes a spoken note for the customer and keeps the price', async () => {
    render(<Screen form={{ svcPest: true, notes: 'Hello.' }} />);
    await screen.findByText('$100.00');
    globalThis.spoken = 'Please unlock the gate.';
    fireEvent.click(screen.getByRole('button', { name: 'Say the note' }));
    expect(screen.getByRole('textbox', { name: 'Note to the customer' })).toHaveValue('Hello. Please unlock the gate.');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(calls.send).toHaveBeenCalled());
    expect(calls.save.mock.calls[0][0].clientNoteShown).toBe(true);
  });

  it.each([['lawn care', 'svcLawn'], ['tree and shrub care', 'svcTs'], ['mosquito', 'svcMosquito']])('asks for the lot when the lookup failed and nothing is known: %s', async (words, key) => {
    render(<Screen form={{ homeSqFt: '', lotSqFt: '', [key]: true }} over={{ lookupStatus: { type: 'err' }, hasProfile: false, lawnSqFt: 0 }} />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'How many sq ft is the lot?' }), { target: { value: '9,000' } });
    expect(calls.generate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.generate).toHaveBeenCalled());
    expect(calls.generate.mock.calls[0][0].lotSqFt).toBe('9000');
  });

  it('takes 0 as the answer when a sanitation job has no debris', async () => {
    render(<Screen form={{ svcRodentSanitation: true, sanitationArea: '400', sanitationDebris: '' }} />);
    const box = await screen.findByRole('textbox', { name: /debris to haul away/ });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(box, { target: { value: '0' } });
    expect(calls.generate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.generate).toHaveBeenCalled());
    expect(calls.generate.mock.calls[0][0].sanitationDebris).toBe('0');
  });

  it('needs no lot for a service priced from its own size', async () => {
    render(<Screen form={{ homeSqFt: '', lotSqFt: '', svcPreslab: true, preslabSqft: '2000' }} over={{ lookupStatus: { type: 'err' }, hasProfile: false, lawnSqFt: 0 }} />);
    await waitFor(() => expect(calls.generate).toHaveBeenCalled());
  });

  it('asks no size for a vehicle cockroach treatment, and still asks for a home', async () => {
    const unknown = { lookupStatus: { type: 'err' }, hasProfile: false, lawnSqFt: 0 };
    const { unmount } = render(<Screen form={{ homeSqFt: '', lotSqFt: '', svcRoach: true, roachPlace: 'VEHICLE' }} over={unknown} />);
    await waitFor(() => expect(calls.generate).toHaveBeenCalledTimes(1));
    unmount();
    render(<Screen form={{ homeSqFt: '', lotSqFt: '', svcRoach: true, roachPlace: 'HOME' }} over={unknown} />);
    expect(await screen.findByRole('textbox', { name: 'How many sq ft is the home?' })).toBeInTheDocument();
    expect(calls.generate).toHaveBeenCalledTimes(1);
  });

  it('shows the lawn size with the plugging question, and says where it came from', async () => {
    const plug = { svcPlugging: true };
    const { rerender } = render(<Screen form={plug} over={{ lawnSqFt: 4321, lawnSource: 'on file' }} />);
    expect(await screen.findByText('Lawn: 4,321 sq ft, on file')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'How many sq ft to plug?' })).toHaveValue('');
    rerender(<Screen form={plug} over={{ lawnSqFt: 4321, lawnSource: 'estimate' }} />);
    expect(screen.getByText('Lawn: 4,321 sq ft, estimate')).toBeInTheDocument();
    rerender(<Screen form={plug} over={{ lawnSqFt: 0 }} />);
    expect(screen.queryByText(/^Lawn:/)).toBeNull();
  });

  it('prices plugging alone with no lot, and says that the lookup failed', async () => {
    render(<Screen form={{ homeSqFt: '', lotSqFt: '', svcPlugging: true, plugArea: '200' }} over={{ lookupStatus: { type: 'err' }, hasProfile: false, lawnSqFt: 0 }} />);
    await waitFor(() => expect(calls.generate).toHaveBeenCalled());
    expect(screen.getByRole('alert')).toHaveTextContent('Property lookup failed');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(calls.lookup).toHaveBeenCalledTimes(1);
  });

  it('drops a Send that an edit overtook, so a later save cannot open it', async () => {
    const edits = {};
    function Overtaken() {
      const [savedId, setSavedId] = useState(null);
      edits.saveAgain = () => setSavedId('est-2');
      // The first save comes back for an older version of the form, so nothing on screen is saved.
      return <Screen form={{ svcPest: true }} over={{ savedId, save: async () => { calls.save(); return { id: 'est-1' }; } }} />;
    }
    render(<Overtaken />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send' }));
    await waitFor(() => expect(calls.save).toHaveBeenCalled());
    await act(async () => {});
    await act(async () => edits.saveAgain());
    expect(calls.send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(calls.send).toHaveBeenCalledTimes(1));
  });

  it('does not start a paid property lookup until a service is picked', () => {
    render(<Screen over={{ hasProfile: false, lookupStatus: { type: '' } }} />);
    expect(calls.lookup).not.toHaveBeenCalled();
    say('pest control');
    expect(calls.lookup).toHaveBeenCalledTimes(1);
  });
});
