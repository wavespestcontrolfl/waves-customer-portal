// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CustomerInfoCard from './CustomerInfoCard';

// Reads and saves on its own path (SecondContactSection.test.jsx).
vi.mock('./SecondContactSection', () => ({ default: () => null }));

const PATH = '/admin/visit-customer-info/svc-1';
const facts = () => ({
  customerId: 'c1', editable: true, reason: null, secondHome: false,
  sprinklers: { irrigationInchesPerWeek: 0.75, irrigationRunMinutes: 20, irrigationZones: 6, irrigationControllerBrand: 'hunter', irrigationControllerModel: 'x2', wateringDays: ['Tue', 'Sat'], showInches: true, fromLastHome: false, version: 's1' },
  pets: { pets: [{ name: 'Biscuit', type: 'Dog', breed: 'Beagle' }, { name: 'Mochi', type: 'Cat', breed: '' }], petsSecuredPlan: 'Inside', petDetails: '', version: 'p1' },
});
let info;
let request;
const show = async (props = {}) => {
  render(<CustomerInfoCard request={request} serviceId="svc-1" {...props} />);
  await screen.findByText('Sprinklers');
};
const puts = () => request.mock.calls.filter(([, options]) => options?.method === 'PUT').map(([path, options]) => ({ path, body: JSON.parse(options.body) }));
const click = (name) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('CustomerInfoCard', () => {
  beforeEach(() => {
    info = facts();
    request = vi.fn(async () => ({ info }));
  });
  afterEach(cleanup);

  it('shows what is on file before anything can be edited', async () => {
    await show();
    expect(request).toHaveBeenCalledWith(PATH);
    for (const text of ['0.75', '20', '6', 'Hunter X2', 'Tue, Sat', '2', 'Biscuit · Dog · Beagle', 'Mochi · Cat', 'Inside']) expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });

  it('sends only the changed field, with the version that was shown', async () => {
    await show();
    click('Edit sprinklers');
    type('Minutes per zone', '25');
    click('Save sprinklers');
    await screen.findByText('Saved.');
    expect(puts()).toEqual([{ path: PATH, body: { section: 'sprinklers', customerId: 'c1', version: 's1', changes: { irrigationRunMinutes: '25' }, clear: [] } }]);
  });

  describe('the lawn sheet\'s sprinkler boxes', () => {
    const leave = (label, value) => { type(label, value); fireEvent.blur(screen.getByLabelText(label)); };

    it('are open with the numbers on file, and each saves as it is left', async () => {
      await show({ boxes: true });
      expect(screen.queryByRole('button', { name: /sprinklers$/ })).toBeNull();
      expect([screen.getByLabelText('Minutes per zone').value, screen.getByLabelText('Zones').value]).toEqual(['20', '6']);
      request.mockImplementation(async (_path, options) => {
        if (options?.method === 'PUT') info = { ...info, sprinklers: { ...info.sprinklers, ...JSON.parse(options.body).changes, version: `s${puts().length + 1}` } };
        return { info };
      });
      leave('Minutes per zone', '25');
      leave('Zones', '8');
      await waitFor(() => expect(puts()).toHaveLength(2));
      // The second goes out against what the first one's answer said.
      expect(puts().map(({ body }) => [body.version, body.changes, body.clear])).toEqual([['s1', { irrigationRunMinutes: '25' }, []], ['s2', { irrigationZones: '8' }, []]]);
    });

    it('someone else saved first: theirs shows, and trying again sends only what was typed', async () => {
      await show({ boxes: true });
      const theirs = { ...info, sprinklers: { ...info.sprinklers, irrigationZones: 9, version: 's2' } };
      request.mockImplementationOnce(async () => { throw Object.assign(new Error('changed'), { details: { code: 'info_changed', info: theirs } }); });
      leave('Minutes per zone', '25');
      await screen.findByText(/Someone else changed the sprinklers first/);
      expect([screen.getByLabelText('Minutes per zone').value, screen.getByLabelText('Zones').value]).toEqual(['20', '9']);
      leave('Minutes per zone', '25');
      await waitFor(() => expect(puts()).toHaveLength(2));
      expect(puts()[1].body).toMatchObject({ version: 's2', changes: { irrigationRunMinutes: '25' }, clear: [] });
    });

    it('left as they were, or emptied, save nothing and remove nothing', async () => {
      await show({ boxes: true });
      fireEvent.blur(screen.getByLabelText('Zones'));
      leave('Minutes per zone', '');
      expect(screen.getByLabelText('Minutes per zone').value).toBe('20');
      await waitFor(() => expect(puts()).toEqual([]));
    });
  });

  it('saving with nothing changed sends nothing', async () => {
    await show();
    click('Edit sprinklers');
    click('Save sprinklers');
    await screen.findByRole('button', { name: 'Edit sprinklers' });
    expect(puts()).toEqual([]);
  });

  it('an emptied field asks first, and "Go back" sends nothing', async () => {
    await show();
    click('Edit sprinklers');
    type('Minutes per zone', '');
    click('Save sprinklers');
    expect(screen.getByText('This removes minutes per zone (20) from the file.')).toBeTruthy();
    expect(puts()).toEqual([]);
    click('Go back');
    click('Save sprinklers');
    click('Remove and save');
    await screen.findByText('Saved.');
    expect(puts()[0].body).toMatchObject({ changes: {}, clear: ['irrigationRunMinutes'] });
  });

  it('another timer brand drops the model without a second question', async () => {
    await show();
    click('Edit sprinklers');
    type('Timer brand', 'rachio');
    expect(screen.queryByLabelText('Timer model')).toBeNull();
    click('Save sprinklers');
    await screen.findByText('Saved.');
    expect(puts()[0].body).toMatchObject({ changes: { irrigationControllerBrand: 'rachio' }, clear: ['irrigationControllerModel'] });
  });

  it('numbers from the last home are confirmed only when the person says they checked them', async () => {
    info.sprinklers.fromLastHome = true;
    info.sprinklers.canConfirm = true;
    await show();
    expect(screen.getByText(/old home/)).toBeTruthy();
    click('Edit sprinklers');
    type('Zones', '7');
    click('Save sprinklers');
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(puts()[0].body.changes).toEqual({ irrigationZones: '7' });
    await screen.findByText('Saved.');
    click('Edit sprinklers');
    fireEvent.click(screen.getByRole('switch', { name: /I checked the timer here/ }));
    click('Save sprinklers');
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts()[1].body.changes).not.toHaveProperty('checkedHere');
    expect(puts()[1].body.changes).toMatchObject({ irrigationRunMinutes: '20', irrigationInchesPerWeek: '0.75', wateringDays: ['Tue', 'Sat'] });
  });

  it('the office is warned about old-home numbers but not asked to confirm them', async () => {
    info.sprinklers.fromLastHome = true;
    info.sprinklers.canConfirm = false;
    await show();
    click('Edit sprinklers');
    expect(screen.getByText(/old home/)).toBeTruthy();
    expect(screen.queryByRole('switch', { name: /I checked the timer here/ })).toBeNull();
  });

  it('two sections saved together go one after the other', async () => {
    const answers = [];
    request = vi.fn((_path, options) => (options ? new Promise((resolve) => { answers.push(() => resolve({ info })); }) : Promise.resolve({ info })));
    await show();
    click('Edit sprinklers');
    type('Zones', '7');
    click('Edit pets');
    type('Where are the pets on visit day?', 'In the garage');
    click('Save sprinklers');
    click('Save pets');
    await waitFor(() => expect(puts()).toHaveLength(1));
    await Promise.resolve();
    expect(puts()).toHaveLength(1);
    answers[0]();
    await waitFor(() => expect(puts()).toHaveLength(2));
    answers[1]();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save pets' })).toBeNull());
  });

  it('hides weekly inches when the server says it does not apply', async () => {
    info.sprinklers.showInches = false;
    await show();
    expect(screen.queryByText('Inches per week')).toBeNull();
    click('Edit sprinklers');
    expect(screen.queryByLabelText('Inches per week')).toBeNull();
  });

  it('a removed pet leaves the others pointing at their own saved rows', async () => {
    await show();
    click('Edit pets');
    click('Remove pet 1');
    click('Add a pet');
    type('Pet 2 name', 'Koi');
    fireEvent.change(within(screen.getByRole('group', { name: 'Pet 2' })).getByLabelText('Kind'), { target: { value: 'Fish pond' } });
    click('Save pets');
    expect(screen.getByText('This removes Biscuit from the file.')).toBeTruthy();
    expect(puts()).toEqual([]);
    click('Remove and save');
    await screen.findByText('Saved.');
    expect(puts()[0].body).toMatchObject({ section: 'pets', version: 'p1', changes: { pets: [{ from: 1, name: 'Mochi', type: 'Cat' }, { from: null, name: 'Koi', type: 'Fish pond' }] }, clear: [] });
  });

  it("emptying a saved name asks first and says it is on purpose", async () => {
    await show();
    click('Edit pets');
    type('Pet 1 name', ' ');
    click('Save pets');
    expect(screen.getByText('This removes the name of Biscuit from the file.')).toBeTruthy();
    click('Remove and save');
    await screen.findByText('Saved.');
    expect(puts()[0].body.changes.pets).toEqual([{ from: 0, name: ' ', type: 'Dog', clear: ['name'] }, { from: 1, name: 'Mochi', type: 'Cat' }]);
  });

  it('a pet note with no pets listed can be removed, and asks first', async () => {
    info.pets = { pets: [], petsSecuredPlan: '', petDetails: 'Animal on property', version: 'p1' };
    await show();
    click('Edit pets');
    fireEvent.click(screen.getByRole('switch', { name: 'No pets here' }));
    click('Save pets');
    expect(screen.getByText('This removes all pets and the note “Animal on property” from the file.')).toBeTruthy();
    click('Remove and save');
    await screen.findByText('Saved.');
    expect(puts()[0].body).toMatchObject({ changes: {}, clear: ['pets'] });
  });

  it('a form that locks while a removal is being confirmed sends nothing', async () => {
    const { rerender } = render(<CustomerInfoCard request={request} serviceId="svc-1" />);
    await screen.findByText('Sprinklers');
    click('Edit pets');
    click('Remove pet 1');
    click('Save pets');
    rerender(<CustomerInfoCard request={request} serviceId="svc-1" locked />);
    expect(screen.getByRole('button', { name: 'Remove and save' }).disabled).toBe(true);
    expect(puts()).toEqual([]);
  });

  it('removing every pet asks first', async () => {
    await show();
    click('Edit pets');
    click('Remove pet 2');
    click('Remove pet 1');
    click('Save pets');
    expect(screen.getByText('This removes all pets and the visit-day plan from the file.')).toBeTruthy();
    click('Remove and save');
    await screen.findByText('Saved.');
    expect(puts()[0].body).toMatchObject({ changes: {}, clear: ['pets'] });
  });

  it('a save someone else beat is not repeated: the card shows what is on file now', async () => {
    const newer = facts();
    newer.sprinklers.irrigationRunMinutes = 35;
    request = vi.fn(async (_path, options) => {
      if (options) throw Object.assign(new Error('changed'), { status: 409, details: { code: 'info_changed', info: newer } });
      return { info };
    });
    await show();
    click('Edit sprinklers');
    type('Minutes per zone', '25');
    click('Save sprinklers');
    expect(await screen.findByText(/Not saved. Someone else changed the sprinklers first/)).toBeTruthy();
    expect(screen.getByText('35')).toBeTruthy();
    expect(puts()).toHaveLength(1);
  });

  it('saving one section never moves the facts an open editor started from', async () => {
    await show();
    click('Edit pets');
    click('Remove pet 1');
    click('Edit sprinklers');
    type('Zones', '7');
    // Meanwhile someone else changed the pets; the sprinkler save answers with their newer list.
    info = facts();
    info.pets = { ...info.pets, pets: [{ name: 'Rex', type: 'Dog', breed: '' }], version: 'p2' };
    click('Save sprinklers');
    await screen.findByText('Saved.');
    click('Save pets');
    click('Remove and save');
    await waitFor(() => expect(puts()).toHaveLength(2));
    // The version it was opened on goes back, so the server refuses instead of overwriting their change.
    expect(puts()[1].body).toMatchObject({ section: 'pets', customerId: 'c1', version: 'p1', changes: { pets: [{ from: 1, name: 'Mochi', type: 'Cat' }] } });
  });

  it('tells its screen when the facts on file changed, and only then', async () => {
    const onChanged = vi.fn();
    await show({ onChanged });
    click('Edit pets');
    click('Save pets');
    await screen.findByRole('button', { name: 'Edit pets' });
    expect(onChanged).not.toHaveBeenCalled();
    click('Edit pets');
    type('Where are the pets on visit day?', 'In the garage');
    click('Save pets');
    await screen.findByText('Saved.');
    expect(onChanged).toHaveBeenCalledTimes(1);
    request.mockRejectedValueOnce(Object.assign(new Error('changed'), { status: 409, details: { code: 'info_changed', info: facts() } }));
    click('Edit pets');
    type('Where are the pets on visit day?', 'Outside');
    click('Save pets');
    await screen.findByText(/Not saved. Someone else changed the pets first/);
    expect(onChanged).toHaveBeenCalledTimes(2);
    request.mockRejectedValueOnce(Object.assign(new Error('down'), { status: 500 }));
    click('Edit pets');
    type('Where are the pets on visit day?', 'Outside');
    click('Save pets');
    await screen.findByText('down');
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('a refused save keeps the typing and says why', async () => {
    request = vi.fn(async (_path, options) => {
      if (options) throw Object.assign(new Error('Zones must be a whole number.'), { status: 400 });
      return { info };
    });
    await show();
    click('Edit sprinklers');
    type('Zones', '7');
    click('Save sprinklers');
    expect((await screen.findByRole('alert')).textContent).toBe('Zones must be a whole number.');
    expect(screen.getByLabelText('Zones').value).toBe('7');
  });

  it('a visit with no matched home shows the reason, no facts and no editor', async () => {
    info = { customerId: 'c1', editable: false, reason: "This visit isn't matched to a home." };
    render(<CustomerInfoCard request={request} serviceId="svc-1" />);
    expect(await screen.findByText("This visit isn't matched to a home.")).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('Sprinklers')).toBeNull();
  });

  it('at a second home, only the sprinklers and pets are said to be for that home', async () => {
    info.secondHome = true;
    await show({ sections: ['sprinklers', 'pets'] });
    expect(screen.getByText("Sprinklers and pets here are for this home only, not the customer's main home.")).toBeTruthy();
    cleanup();
    await show({ sections: ['sprinklers', 'pets', 'contact'] });
    expect(screen.getByText(/The second contact is for the whole account\./)).toBeTruthy();
  });

  it("a visit that now belongs to another customer than the screen names shows none of that customer's facts", async () => {
    info.customerId = 'c2';
    render(<CustomerInfoCard request={request} serviceId="svc-1" customerId="c1" />);
    expect(await screen.findByText(/now belongs to another customer/)).toBeTruthy();
    expect(screen.queryByText('Sprinklers')).toBeNull();
    expect(screen.queryByText('Biscuit · Dog · Beagle')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a visit moved while its card is open: the refused save closes the editor instead of offering the other customer', async () => {
    request = vi.fn(async (_path, options) => {
      if (!options) return { info };
      throw Object.assign(new Error('moved'), { status: 409, details: { code: 'info_changed', info: { ...facts(), customerId: 'c2' } } });
    });
    await show({ customerId: 'c1' });
    click('Edit sprinklers');
    type('Zones', '7');
    click('Save sprinklers');
    expect(await screen.findByText(/now belongs to another customer/)).toBeTruthy();
    expect(puts()[0].body.customerId).toBe('c1');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('once the screen names the new customer, the card reads that customer again', async () => {
    const { rerender } = render(<CustomerInfoCard request={request} serviceId="svc-1" customerId="c1" />);
    await screen.findByText('Sprinklers');
    info = { ...facts(), customerId: 'c2', pets: { ...facts().pets, petsSecuredPlan: 'In the garage' } };
    rerender(<CustomerInfoCard request={request} serviceId="svc-1" customerId="c2" />);
    expect(await screen.findByText('In the garage')).toBeTruthy();
    expect(screen.queryByText(/now belongs to another customer/)).toBeNull();
  });

  it('is read-only while the form is locked, and shows only the asked sections', async () => {
    await show({ locked: true, sections: ['sprinklers'] });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('Pets')).toBeNull();
  });

  it('shows nothing for a visit the server refuses, and offers another try for a failed load', async () => {
    request = vi.fn(async () => { throw Object.assign(new Error('no'), { status: 403 }); });
    const { container } = render(<CustomerInfoCard request={request} serviceId="svc-1" />);
    await waitFor(() => expect(container.innerHTML).toBe(''));
    cleanup();
    request = vi.fn(async () => ({ info })).mockRejectedValueOnce(Object.assign(new Error('down'), { status: 500 }));
    render(<CustomerInfoCard request={request} serviceId="svc-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load again' }));
    expect(await screen.findByText('Sprinklers')).toBeTruthy();
  });
});
