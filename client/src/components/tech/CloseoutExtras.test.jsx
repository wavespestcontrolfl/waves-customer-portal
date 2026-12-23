// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import CloseoutExtras from './CloseoutExtras';
import { WrapUpFooterStrip } from './FastCompleteWrapUp';

vi.mock('./FastCompleteSpeedParts', () => ({ CollapsibleWrapUp: () => null }));

afterEach(cleanup);

const row = () => screen.getByRole('button', { name: /^Extras/ });
const wrap = (view = {}, isAdmin = false) => ({ enabled: true, isAdmin, view: { choice: {}, ...view } });
const PROMISE = { id: 'p1', description: 'Check the garage door gap', wording: 1 };
const mount = (props) => render(<CloseoutExtras wrapUp={wrap()} {...props}><p>Inside</p></CloseoutExtras>);

describe('the Extras row', () => {
  test('is closed with nothing to answer, opens on a tap, and keeps its parts mounted', () => {
    mount();
    expect(row().getAttribute('aria-expanded')).toBe('false');
    expect(row().textContent).toBe('ExtrasNothing needs an answer');
    expect(screen.getByText('Inside').parentElement.hidden).toBe(true);
    fireEvent.click(row());
    expect(screen.getByText('Inside').parentElement.hidden).toBe(false);
  });

  test('opens itself for an unmarked promise, and marking it does not fold the row away', () => {
    const { rerender } = mount({ promises: [PROMISE] });
    expect(row().textContent).toBe('Extras1 needs an answer');
    expect(row().getAttribute('aria-expanded')).toBe('true');
    rerender(<CloseoutExtras wrapUp={wrap()} promises={[]}><p>Inside</p></CloseoutExtras>);
    expect(row().textContent).toBe('ExtrasNothing needs an answer');
    expect(row().getAttribute('aria-expanded')).toBe('true');
  });

  test('opens itself again when the send check finds a problem', () => {
    const { rerender } = mount();
    rerender(<CloseoutExtras wrapUp={wrap({ notice: 'Choose a review request time.' })}><p>Inside</p></CloseoutExtras>);
    expect(row().getAttribute('aria-expanded')).toBe('true');
  });

  test('says on the closed row what it must not hide: who pays, the card, and a filled-in time on site', () => {
    const { rerender } = mount({ wrapUp: wrap({ canSkipCardCharge: true, choice: { adjusted: '24' } }, true) });
    expect(row().textContent).toBe('ExtrasCharges the saved card · 24 min on site');
    rerender(<CloseoutExtras wrapUp={wrap({ canSkipCardCharge: true, choice: { skipCardCharge: 'check' } })}><p>Inside</p></CloseoutExtras>);
    expect(row().textContent).toBe('ExtrasSaved card not charged');
    rerender(<CloseoutExtras wrapUp={wrap({ payerBanner: 'Billed to Acme' })}><p>Inside</p></CloseoutExtras>);
    expect(row().textContent).toBe('ExtrasBilled to someone else');
  });

  test('has no row with nothing in it, and none on a visit that keeps the earlier layout', () => {
    mount({ wrapUp: { enabled: false } });
    expect(screen.queryByText('Inside')).toBeNull();
    cleanup();
    mount({ plain: true });
    expect(screen.queryByRole('button', { name: /^Extras/ })).toBeNull();
    expect(screen.getByText('Inside')).toBeTruthy();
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
