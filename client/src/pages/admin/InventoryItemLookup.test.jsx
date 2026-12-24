// @vitest-environment jsdom
// "Look it up" on the new-product form (owner 2026-12-23), inside the real form.
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ItemLookup from './InventoryItemLookup';
import { ProductForm } from './inventoryCompactHelpers';

const record = (rest = {}) => ({
  registration: '53883-279', productName: 'TAURUS SC', company: 'Synthetic Maker', acceptedDate: 'June 17, 2020', onFile: [],
  labelUrl: 'https://www3.epa.gov/label.pdf', ingredients: [{ name: 'Fipronil', percent: 9.1 }], ...rest,
});
let answer;
let form;
const sent = () => fetch.mock.calls.map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: 'lookup-1', name: 'Taurus SC', reason: null, ...answer }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Host() {
  const [shown, setShown] = useState(true);
  const [value, setValue] = useState({ name: '', category: '', activeIngredient: '', moaGroup: '', defaultUnit: 'oz', inventoryOnHand: '', inventoryUnit: '', lowStockThreshold: '' });
  form = value;
  if (!shown) return <button type="button" onClick={() => setShown(true)}>Reopen</button>;
  return <ProductForm title="New product" form={value} setForm={setValue} onCancel={() => setShown(false)} onSave={() => {}}><ItemLookup form={value} setForm={setValue} /></ProductForm>;
}
const look = async (name = 'Taurus SC') => {
  render(<Host />);
  expect(screen.getByRole('button', { name: 'Look it up at EPA' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/^Product name/), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Look it up at EPA' }));
};

it('shows the record and fills the form only once it is picked', async () => {
  answer = { candidates: [record({ onFile: ['Taurus SC 78 oz'], sameActive: ['Termidor SC'] })] };
  await look();
  expect(await screen.findByText('Already in Inventory: Taurus SC 78 oz')).toBeInTheDocument();
  expect(screen.getByText(/in Inventory: Termidor SC\. A possible generic; the uses on the labels are not compared/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Label, June 17, 2020' })).toHaveAttribute('href', 'https://www3.epa.gov/label.pdf');
  expect(form).toMatchObject({ lookupId: 'lookup-1', activeIngredient: '' });
  expect(form.epaRegNumber).toBeUndefined();
  fireEvent.click(screen.getByRole('button', { name: 'This is it' }));
  expect(form).toMatchObject({ epaRegNumber: '53883-279', activeIngredient: 'Fipronil 9.1%' });
  fireEvent.click(screen.getByRole('button', { name: 'Not this one' }));
  expect(form).toMatchObject({ lookupId: 'lookup-1', activeIngredient: '' });
  expect(form).not.toHaveProperty('epaRegNumber');
  // the wrong record: the number on the bottle still finds the right one
  fireEvent.change(screen.getByLabelText('EPA number on the bottle'), { target: { value: '999999-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Look it up at EPA' }));
  await waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent()).toEqual([{ name: 'Taurus SC' }, { name: 'Taurus SC', registration: '999999-1' }]);
});

it('another name drops the lookup, its EPA number and its ingredient', async () => {
  answer = { candidates: [record()] };
  await look();
  fireEvent.click(await screen.findByRole('button', { name: 'This is it' }));
  fireEvent.change(screen.getByLabelText(/^Product name/), { target: { value: 'Taurus Dual' } });
  expect(screen.queryByRole('list', { name: 'EPA records' })).toBeNull();
  expect(form).not.toHaveProperty('lookupId');
  expect(form.activeIngredient).toBe('');
  expect(form).not.toHaveProperty('epaRegNumber');
});

it('not found asks for the number on the bottle, and a script in a record stays text', async () => {
  answer = { candidates: [], reason: 'generic_name' };
  await look();
  expect(await screen.findByRole('status')).toHaveTextContent('Not found at EPA. Several makers sell this');
  expect(screen.getByRole('button', { name: 'Look it up at EPA' })).toBeDisabled();
  answer = { candidates: [record({ productName: '<img src=x onerror=alert(1)>', labelUrl: 'javascript:alert(1)' })] };
  fireEvent.change(screen.getByLabelText('EPA number on the bottle'), { target: { value: '53883-279' } });
  fireEvent.click(screen.getByRole('button', { name: 'Look it up at EPA' }));
  expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  expect(screen.queryByRole('link')).toBeNull();
  expect(sent()[1]).toEqual({ name: 'Taurus SC', registration: '53883-279' });
  fireEvent.change(screen.getByLabelText(/^Product name/), { target: { value: 'Demand CS' } });
  fireEvent.click(screen.getByRole('button', { name: 'Look it up at EPA' }));
  expect(sent()[2]).toEqual({ name: 'Demand CS' }); // the old bottle number is not sent for another product
});

it('closing the form drops the lookup, picked or still on its way', async () => {
  answer = { candidates: [record()] };
  await look();
  fireEvent.click(await screen.findByRole('button', { name: 'This is it' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(form).toMatchObject({ name: 'Taurus SC', activeIngredient: '', epaUnknown: true });
  expect(form).not.toHaveProperty('epaRegNumber');
  fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
  expect(form.epaUnknown).toBe(true); // saved now, it is still "not known", not "it has none"
  let arrive;
  fetch.mockReturnValueOnce(new Promise((resolve) => { arrive = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Look it up at EPA' }));
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled(); // an early save would store "no EPA number"
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(form).not.toHaveProperty('lookingUp');
  await act(async () => arrive({ ok: true, status: 200, json: async () => ({ id: 'late', name: 'Taurus SC', candidates: [record()] }) }));
  expect(form).not.toHaveProperty('lookupId');
});

it('a long ingredient list shows whole and is never cut to fit', async () => {
  const ingredients = ['One', 'Two', 'Four', 'Three'].map((word) => ({ name: `Synthetic ingredient number ${word} of a mix`, percent: 1.5 }));
  answer = { candidates: [record({ ingredients })] };
  await look();
  fireEvent.click(await screen.findByRole('button', { name: 'This is it' }));
  expect(screen.getByText(/number Three of a mix 1.5%$/)).toBeInTheDocument();
  expect(screen.getByText(/Type the active ingredient below/)).toBeInTheDocument();
  expect(form.activeIngredient).toBe('');
  // typed or pasted by hand, it is not cut short either: Save waits until it fits a visit record
  fireEvent.change(screen.getByLabelText('Active ingredient'), { target: { value: 'x'.repeat(101) } });
  expect(screen.getByRole('alert')).toHaveTextContent('At most 100 characters');
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Active ingredient'), { target: { value: 'x'.repeat(100) } });
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
});

it("a list that is not EPA's whole list is not filled in", async () => {
  answer = { candidates: [record({ partial: true })] };
  await look();
  expect(await screen.findByText(/ingredient list incomplete/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Active ingredient'), { target: { value: 'Typed by hand 5%' } });
  fireEvent.click(screen.getByRole('button', { name: 'This is it' }));
  expect(form).toMatchObject({ epaRegNumber: '53883-279', activeIngredient: 'Typed by hand 5%' });
});

it('after an error, another name starts without the old bottle number', async () => {
  answer = { candidates: [] };
  fetch.mockResolvedValue({ ok: false, status: 422, json: async () => ({ error: 'EPA has no active record' }) });
  await look();
  expect(await screen.findByText('EPA has no active record')).toBeInTheDocument();
  expect(form).not.toHaveProperty('lookingUp');
  expect(form.epaUnknown).toBe(true);
  fireEvent.change(screen.getByLabelText('EPA number on the bottle'), { target: { value: '53883-279' } });
  fireEvent.change(screen.getByLabelText(/^Product name/), { target: { value: 'Demand CS' } });
  expect(screen.queryByText('EPA has no active record')).toBeNull();
  expect(form).not.toHaveProperty('epaUnknown');
  fireEvent.click(screen.getByRole('button', { name: 'Look it up at EPA' }));
  expect(sent()[1]).toEqual({ name: 'Demand CS' });
});

it('a failure that arrives after the name changed says nothing about the new name', async () => {
  let fail;
  fetch.mockReturnValueOnce(new Promise((resolve) => { fail = resolve; }));
  await look();
  fireEvent.change(screen.getByLabelText(/^Product name/), { target: { value: 'Demand CS' } });
  await act(async () => fail({ ok: false, status: 502, json: async () => ({ error: 'EPA did not answer' }) }));
  expect(screen.queryByText('EPA did not answer')).toBeNull();
  expect(form).not.toHaveProperty('epaUnknown');
  expect(form).not.toHaveProperty('lookingUp');
});

it('another number on the bottle hides the records it does not match', async () => {
  answer = { candidates: [record()] };
  await look();
  await screen.findByRole('button', { name: 'This is it' });
  const type = (value) => fireEvent.change(screen.getByLabelText('EPA number on the bottle'), { target: { value } });
  type('999-87');
  expect(screen.queryByRole('button', { name: 'This is it' })).toBeNull();
  type('53883-279');
  expect(screen.getByRole('button', { name: 'This is it' })).toBeInTheDocument();
});

it("a store's own three-part number says why it cannot be looked up", async () => {
  answer = { candidates: [record()] };
  await look();
  fireEvent.change(await screen.findByLabelText('EPA number on the bottle'), { target: { value: '53883-279-100' } });
  expect(screen.getByText(/Three parts is a store's own number/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'This is it' })).toBeNull(); // the maker's record is not proof of this bottle
  expect(screen.getByRole('button', { name: 'Look it up at EPA' })).toBeDisabled();
});
