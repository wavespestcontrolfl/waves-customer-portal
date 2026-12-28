// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NestAddon from './NestAddon';

afterEach(cleanup);
const nests = (count) => ({ count, unitPrice: 10, max: 20 });
const show = (props) => {
  const onSave = vi.fn(async () => {});
  const onChanged = vi.fn(async () => {});
  render(<NestAddon nests={nests(0)} date="2027-01-11" isRecurring onSave={onSave} onChanged={onChanged} {...props} />);
  return { onSave, onChanged };
};
const REGULAR = /Your regular pest visits already include basic knockdown/;

describe('Mud Dauber Nest Removal on a visit', () => {
  it('shows nothing when the server does not offer nests', () => {
    show({ nests: undefined });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('adds three nests: the price follows the count and the save names the count shown before', async () => {
    const { onSave, onChanged } = show();
    fireEvent.click(screen.getByRole('button', { name: /\$10 a nest, done at this visit/ }));
    expect(screen.getByText(REGULAR)).toBeInTheDocument();
    expect(screen.getByLabelText('One less nest')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('One more nest'));
    fireEvent.click(screen.getByLabelText('One more nest'));
    expect(screen.getByText('$30')).toBeInTheDocument();
    expect(screen.getByText('Added to Jan 11')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add to my visit' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onSave).toHaveBeenCalledWith(3, 0);
    expect(onChanged).toHaveBeenCalled();
  });

  it('changes added nests down to none', async () => {
    const { onSave } = show({ nests: nests(1) });
    fireEvent.click(screen.getByRole('button', { name: /1 added.*\$10, you pay after the visit.*Change/ }));
    fireEvent.click(screen.getByLabelText('One less nest'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove from my visit' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(0, 1));
  });

  it('a one-time customer is not told about regular visits', () => {
    show({ isRecurring: false });
    fireEvent.click(screen.getByRole('button'));
    expect(screen.queryByText(REGULAR)).toBeNull();
  });

  it('a refused save stays open and says why', async () => {
    show({ onSave: vi.fn(async () => { throw Object.assign(new Error('This visit just changed. Please check it and try again.'), { status: 409 }); }) });
    fireEvent.click(screen.getByRole('button'));
    fireEvent.click(screen.getByRole('button', { name: 'Add to my visit' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This visit just changed');
  });
});
