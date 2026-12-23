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

describe('the line above Send and finish', () => {
  const HELD = { enabled: true, acceptNew: true };
  test('says the send can be undone only when it is held', () => {
    const { rerender, container } = render(<WrapUpFooterStrip wrapUp={{ enabled: false }} undoSend={HELD} />);
    expect(screen.getByText('Sends the report. You have 60 seconds to undo.')).toBeTruthy();
    rerender(<WrapUpFooterStrip wrapUp={{ enabled: false }} undoSend={{ enabled: true, acceptNew: false }} />);
    expect(container.textContent).toBe('');
  });

  test('does not say the report is sent with the completion text off', () => {
    render(<WrapUpFooterStrip wrapUp={wrap({ choice: { sendSms: false } })} undoSend={HELD} />);
    expect(screen.getByText('You have 60 seconds to undo.')).toBeTruthy();
    expect(screen.getByText('Completion text is OFF')).toBeTruthy();
  });
});
