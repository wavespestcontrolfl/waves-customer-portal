// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useConfirmDialog } from './ConfirmDialog';

afterEach(cleanup);

function setup(wrap = (children) => children) {
  const api = {};
  function Host() {
    const [confirm, confirmDialog] = useConfirmDialog();
    api.confirm = confirm;
    return wrap(confirmDialog);
  }
  const view = render(<Host />);
  const ask = (...args) => {
    let answer;
    act(() => { answer = api.confirm(...args); });
    return answer;
  };
  return { ...view, ask };
}

describe('useConfirmDialog', () => {
  it('names the action on the yellow button and answers true only when it is pressed', async () => {
    const { ask } = setup();
    const answer = ask('Remove this photo?', { confirmLabel: 'Remove' });
    const dialog = screen.getByRole('dialog', { name: 'Confirmation' });
    expect(dialog).toHaveTextContent('Remove this photo?');
    expect(within(dialog).getByRole('button', { name: 'Remove' })).toHaveClass('ui-btn-primary');
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).not.toHaveClass('ui-btn-primary');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await expect(answer).resolves.toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('answers false for Cancel, Escape, a second question and leaving the screen', async () => {
    const { ask, unmount } = setup();
    const cancelled = ask('First?');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await expect(cancelled).resolves.toBe(false);

    const escaped = ask('Second?', { title: 'Void invoice' });
    expect(screen.getByRole('dialog', { name: 'Void invoice' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await expect(escaped).resolves.toBe(false);

    const replaced = ask('Third?');
    const left = ask('Fourth?');
    await expect(replaced).resolves.toBe(false);
    expect(screen.getByRole('dialog')).toHaveTextContent('Fourth?');
    unmount();
    await expect(left).resolves.toBe(false);
  });

  it('names the way out when the action is itself a "Cancel ..."', async () => {
    const { ask } = setup();
    const answer = ask('Cancel this request?', { confirmLabel: 'Cancel request', cancelLabel: 'Keep it' });
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    await expect(answer).resolves.toBe(false);
  });

  it('shows one button for a message that only needs an OK', async () => {
    const { ask } = setup();
    const read = ask('The visit was moved.', { confirmLabel: 'OK', cancelLabel: null });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    await expect(read).resolves.toBe(true);
  });

  it('asks for text when an input is named, and answers null on cancel', async () => {
    const { ask } = setup();
    const typed = ask('Send anyway?', { input: 'Override reason', confirmLabel: 'Continue' });
    const box = screen.getByRole('textbox', { name: 'Override reason' });
    expect(box).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    fireEvent.change(box, { target: { value: '  Customer approved  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await expect(typed).resolves.toBe('Customer approved');

    const cancelled = ask('Send anyway?', { input: 'Override reason' });
    expect(screen.getByRole('textbox', { name: 'Override reason' })).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await expect(cancelled).resolves.toBeNull();
  });

  it('takes an empty answer when the text is optional, and starts from the value it is given', async () => {
    const { ask } = setup();
    const blank = ask('Pause the reminders?', { input: 'Reason (optional)', optional: true, confirmLabel: 'Pause' });
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await expect(blank).resolves.toBe('');

    const amount = ask('Discount for this line', { input: 'Amount ($)', value: '25.00', inputMode: 'decimal' });
    const box = screen.getByRole('textbox', { name: 'Amount ($)' });
    expect(box).toHaveValue('25.00');
    expect(box).toHaveAttribute('inputmode', 'decimal');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await expect(amount).resolves.toBe('25.00');
  });

  it('does not submit the form that asked the question', async () => {
    const onSubmit = vi.fn((event) => event.preventDefault());
    const { ask } = setup((dialog) => <form onSubmit={onSubmit}>{dialog}</form>);
    const answer = ask('Save and close?', { confirmLabel: 'Save' });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await expect(answer).resolves.toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

it('distinguishes a second explicit choice from dismissal', async () => {
  const { ask } = setup();
  const options = { alternateLabel: 'Apply fee', confirmLabel: 'Waive fee' };
  const answer = ask('Waive?', options);
  fireEvent.click(screen.getByRole('button', { name: 'Apply fee' }));
  await expect(answer).resolves.toBe('alternate');
  const dismissed = ask('Waive?', options);
  fireEvent.keyDown(document, { key: 'Escape' });
  await expect(dismissed).resolves.toBe(false);
});
