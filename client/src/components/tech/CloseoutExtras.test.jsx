// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import CloseoutExtras from './CloseoutExtras';
import { WrapUpFooterStrip } from './FastCompleteWrapUp';

vi.mock('./FastCompleteSpeedParts', () => ({ CollapsibleWrapUp: () => null }));

afterEach(cleanup);

const wrap = (view = {}, isAdmin = false) => ({ enabled: true, isAdmin, view: { choice: {}, ...view } });

describe('the optional parts of a closeout', () => {
  test('stand open with no Extras row to tap (owner 2026-12-23)', () => {
    render(<CloseoutExtras wrapUp={wrap()}><p>Inside</p></CloseoutExtras>);
    expect(screen.getByText('Inside')).toBeTruthy();
    expect(screen.queryByText('Extras')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  test('show with the Wrap-up off when the sheet has a part of its own, and nothing with none', () => {
    const { rerender } = render(<CloseoutExtras wrapUp={{ enabled: false }} optional={[false, true]}><p>Inside</p></CloseoutExtras>);
    expect(screen.getByText('Inside')).toBeTruthy();
    rerender(<CloseoutExtras wrapUp={{ enabled: false }} optional={[false]}><p>Inside</p></CloseoutExtras>);
    expect(screen.queryByText('Inside')).toBeNull();
  });
});

test('nothing about undo stands above Send and finish (owner 2026-12-30); a text turned off still does', () => {
  const { container, rerender } = render(<WrapUpFooterStrip wrapUp={wrap()} />);
  expect(container.textContent).toBe('Review ask is OFF');
  rerender(<WrapUpFooterStrip wrapUp={{ enabled: false }} />);
  expect(container.textContent).toBe('');
  rerender(<WrapUpFooterStrip wrapUp={wrap({ choice: { sendSms: false }, willReview: true })} />);
  expect(container.textContent).toBe('Completion text is OFF');
});
