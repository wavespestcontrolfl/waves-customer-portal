// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import PendingActionsCard from './PendingActionsCard';

const plain = { title: "Move Sam Rivera's pest visit?", place: 'Bradenton, with Adam', from: 'Thu, Dec 24, 10 AM', to: 'Wed, Jan 20, 12 PM',
  lines: ['No text goes to Sam now. Reminders follow the new date.'], warnings: ['Pat Lee is already booked at 12 PM that day.'], button: 'Move anyway', done: "Sam's visit is moved.", not_done: 'Not moved.' };
const contract = { tier: 'yellow', action_label: 'Move an appointment', effects: [{ kind: 'operational', label: 'Move Pest Control for Sam Rivera (confirmed) from 2026-12-24' }], plain };
const action = { id: '11111111-1111-4111-8111-111111111111', tool: 'reschedule_appointment', contract, contract_hash: 'hash-1', expiresInMs: 600000 };
const response = (body) => ({ ok: true, json: async () => body });
const tap = async (body) => {
  const fetch = vi.fn().mockResolvedValue(response(body));
  vi.stubGlobal('fetch', fetch);
  render(<PendingActionsCard actions={[action]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Move anyway' }));
  return fetch;
};
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('asks the question in plain words, keeps the warning outside the fold and the full contract inside it', () => {
  render(<PendingActionsCard actions={[action]} />);
  expect(screen.getByText("Move Sam Rivera's pest visit?")).toBeVisible();
  expect(screen.getByText('Wed, Jan 20, 12 PM')).toBeVisible();
  const fold = screen.getByText('Show details').closest('details');
  expect(fold.open).toBe(false);
  expect(fold).toHaveTextContent('from 2026-12-24');
  expect(fold).not.toContainElement(screen.getByText('Pat Lee is already booked at 12 PM that day.'));
  expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
});

it('has no fold when the words already say the whole contract, and the result still says who', async () => {
  render(<PendingActionsCard actions={[{ ...action, contract: { ...contract, plain: { ...plain, who: 'Sam Rivera, number ending 0100' } } }]} />);
  expect(screen.queryByText('Show details')).toBeNull();
  expect(screen.getByText('Pat Lee is already booked at 12 PM that day.')).toBeVisible();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ success: false, outcome: 'failed', result: {} })));
  fireEvent.click(screen.getByRole('button', { name: 'Move anyway' }));
  expect(await screen.findByText('Not moved.')).toBeVisible();
  expect(screen.getByText('Sam Rivera, number ending 0100')).toBeVisible();
});

it('says what happened after the tap, and still echoes the contract hash', async () => {
  const fetch = await tap({ success: true, outcome: 'completed', result: {} });
  expect(await screen.findByText("Done. Sam's visit is moved.")).toBeVisible();
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ pending_action_id: action.id, contract_hash: 'hash-1' });
});

it('a refusal says what did not happen, why, and what to do next', async () => {
  await tap({ success: false, outcome: 'failed', result: { error: "Adam moved Sam's March visit after you asked." } });
  expect(await screen.findByText('Not moved.')).toBeVisible();
  expect(screen.getByText("Adam moved Sam's March visit after you asked.")).toBeVisible();
  expect(screen.getByText('Ask again to get a new card.')).toBeVisible();
});

it('a refusal with no reason says the reason is not known', async () => {
  await tap({ success: false, outcome: 'failed', result: {} });
  expect(await screen.findByText('The bar was not told why.')).toBeVisible();
});

it('an expired card says so and what it was for, with nothing left to confirm or open', () => {
  render(<PendingActionsCard actions={[{ ...action, receipt: { outcome: 'expired', result: null } }]} />);
  expect(screen.getByText('This card expired.')).toBeVisible();
  expect(screen.getByText("Move Sam Rivera's pest visit")).toBeVisible();
  expect(screen.queryByRole('button')).toBeNull();
  expect(document.querySelector('details')).toBeNull();
});

it('an unknown outcome offers only a check', async () => {
  await tap({ success: false, outcome: 'outcome_unknown', result: null });
  expect(await screen.findByText("I don't know if that saved.")).toBeVisible();
  expect(screen.getByRole('button', { name: 'Check now' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Move anyway' })).toBeNull();
});

it('an unknown outcome keeps the server\'s own way to check', async () => {
  await tap({ success: false, outcome: 'outcome_unknown', result: { warning: 'Gmail did not confirm it. Look in the sent thread first.' } });
  expect(await screen.findByText('Gmail did not confirm it. Look in the sent thread first.')).toBeVisible();
  expect(screen.getByText("Check before you try again, so it doesn't happen twice.")).toBeVisible();
});

it('a card that cancels something does not put "Cancel" beside its button', () => {
  render(<PendingActionsCard actions={[{ ...action, contract: { ...contract, plain: { ...plain, button: 'Cancel visit' } } }]} />);
  expect(screen.getByRole('button', { name: 'Go back' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
});
