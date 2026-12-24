// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import PrepaidYearBox from './PrepaidYearBox';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = { yearEnds: '2027-01-14', answer: null, price: 444.6, saves: 23.4 };
const reply = (body, ok = true) => ({ ok, status: ok ? 200 : 409, json: async () => body });
const serve = (...replies) => vi.stubGlobal('fetch', vi.fn(async () => replies.shift()));
const tap = async (name) => fireEvent.click(await screen.findByRole('button', { name }));

it.each([
  ['Yes', 'yes', 'Office sends the $444.60 invoice.'],
  ['No', 'no', 'Office follows up on pay per visit.'],
  ['Unsure', 'unsure', 'Office follows up before Jan 14.'],
])('saves %s and says what the office does next', async (label, answer, next) => {
  serve(reply({ ask: open }), reply({ ask: { ...open, answer } }));
  const onAnswered = vi.fn();
  render(<PrepaidYearBox visitId="v1" onAnswered={onAnswered} />);
  expect(await screen.findByText('$444.60, saves $23.40. This year ends Jan 14.')).toBeInTheDocument();
  await tap(label);
  expect(await screen.findByText(`Prepay next year: ${label}`)).toBeInTheDocument();
  expect(screen.getByText(next)).toBeInTheDocument();
  expect(fetch.mock.calls[1][0]).toContain('/admin/schedule/v1/prepaid-year');
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ answer });
  expect(onAnswered).toHaveBeenCalledTimes(1);
});

it.each([
  ['Termite plan', { price: 249, saves: null }, '$249.00 for the year. It ends Jan 14.', 'yes', 'Office sends the $249.00 invoice.'],
  ['Termite bond', { price: null, saves: null }, 'Office will quote the price. It ends Jan 14.', 'yes', 'Office sets up the renewal.'],
  ['Termite bond', { price: null, saves: null }, 'Office will quote the price. It ends Jan 14.', 'no', 'Office closes it out. It ends Jan 14.'],
])('asks to renew a %s', async (plan, amounts, line, answer, next) => {
  const ask = { ...open, ...amounts, plan };
  serve(reply({ ask }), reply({ ask: { ...ask, answer } }));
  render(<PrepaidYearBox visitId="v1" />);
  expect(await screen.findByText(`Renew ${plan.toLowerCase()}?`)).toBeInTheDocument();
  expect(screen.getByText(line)).toBeInTheDocument();
  await tap(answer === 'yes' ? 'Yes' : 'No');
  expect(await screen.findByText(next)).toBeInTheDocument();
});

it('leaves the price to the office when the server has none', async () => {
  serve(reply({ ask: { ...open, price: null, saves: null } }));
  render(<PrepaidYearBox visitId="v1" />);
  expect(await screen.findByText('Office will quote the price. This year ends Jan 14.')).toBeInTheDocument();
});

it('Change asks again, and a refused answer keeps the question with the reason', async () => {
  serve(reply({ ask: { ...open, answer: 'yes' } }), reply({ error: 'Next year is already settled. Refresh the visit.' }, false));
  render(<PrepaidYearBox visitId="v1" />);
  await tap('Change');
  await tap('No');
  expect(await screen.findByRole('alert')).toHaveTextContent('Next year is already settled.');
  expect(screen.getByRole('button', { name: 'No' })).toBeEnabled();
});

it('shows nothing on a visit that does not ask', async () => {
  serve(reply({ ask: null }));
  const { container } = render(<PrepaidYearBox visitId="v1" />);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(container).toBeEmptyDOMElement();
});
