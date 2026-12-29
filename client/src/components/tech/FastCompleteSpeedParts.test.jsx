// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AmountEntry, quickAmountsForUnit } from './FastCompleteParts';
import {
  CollapsibleWrapUp,
  CustomerRequestStrip,
  HotspotMemoryStrip,
  LastTechHandoffStrip,
  PreviewGuardNotice,
  StagedSheetBody,
  StopClockBadge,
  UndoSendCountdownBar,
  customerRequestFromContext,
  hotspotMemoryFromContext,
  usePreviewGuardCheck,
} from './FastCompleteSpeedParts';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('StopClockBadge', () => {
  test('renders elapsed minutes against standard and flags overtime', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:30:00Z'));

    const { rerender } = render(<StopClockBadge since="2026-12-01T10:12:00Z" standardMinutes={25} />);
    const under = screen.getByLabelText('Stop clock 18 of 25 minute standard');
    expect(under.textContent).toBe('of 25 min');
    expect(under.className).not.toContain('tech-clock-badge--over');

    rerender(<StopClockBadge since="2026-12-01T10:00:00Z" standardMinutes={25} />);
    const over = screen.getByLabelText('Stop clock 30 of 25 minute standard');
    expect(over.textContent).toBe('of 25 min');
    expect(over.className).toContain('tech-clock-badge--over');
  });

  test('renders nothing without a start timestamp', () => {
    const { container } = render(<StopClockBadge since={null} standardMinutes={25} />);
    expect(container.firstChild).toBeNull();
  });
});

describe('CollapsibleWrapUp', () => {
  const makeWrapUp = (overrides = {}) => ({
    enabled: true,
    isAdmin: false,
    backdate: { offered: false, on: false },
    view: {
      choice: { sendSms: true, includePayLink: true, requestReview: true, reviewTiming: 'auto', reviewCustomAt: '', adjusted: '', nextVisitNote: '' },
      set: () => () => {},
      setReview: () => {},
      reviewLabel: 'Request a review',
      stepper: { seeds: null },
      nextVisit: null,
      willReview: true,
      suppression: null,
      hint: '',
      notice: '',
      willInvoice: false,
      payerBanner: '',
      ...overrides,
    },
  });

  test('renders wrap-up always open without Edit wrap-up click', () => {
    render(<CollapsibleWrapUp wrapUp={makeWrapUp()} />);
    expect(screen.queryByRole('button', { name: 'Edit wrap-up' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Wrap-up summary' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Send completion text' })).toBeNull();
  });

  test('renders payerBanner directly inside always-open wrap-up', () => {
    render(<CollapsibleWrapUp wrapUp={makeWrapUp({ payerBanner: 'Billing goes to owner' })} />);
    expect(screen.getByText('Billing goes to owner')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Send completion text' })).toBeNull();
  });
});

describe('quickAmountsForUnit & AmountEntry chips', () => {
  test('hides quick amount chips by default when quickAmounts is off', () => {
    render(
      <AmountEntry
        id="amt-off"
        row={{ dimension: 'liquid', amountUnit: 'gal', totalAmount: '' }}
        locked={false}
        onChange={vi.fn()}
      />,
    );
    expect(screen.queryByRole('group', { name: /Quick amounts/ })).toBeNull();
  });

  test('returns expected presets per unit and updates totalAmount on tap when quickAmounts is enabled', () => {
    expect(quickAmountsForUnit('gal')).toEqual([0.5, 1, 2, 3]);
    expect(quickAmountsForUnit('fl_oz')).toEqual([1, 2, 4, 8]);
    expect(quickAmountsForUnit('g')).toEqual([1, 2, 5, 10]); // 1 g = 30 seconds of B&G spray inside (owner 2026-12-21)
    expect(quickAmountsForUnit('lb')).toEqual([1, 2, 5, 10]);
    expect(quickAmountsForUnit('block')).toEqual([1, 2, 4, 8]);

    const onChange = vi.fn();
    render(
      <AmountEntry
        id="amt-1"
        row={{ dimension: 'liquid', amountUnit: 'gal', totalAmount: '' }}
        locked={false}
        quickAmounts
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '2 gal' }));
    expect(onChange).toHaveBeenCalledWith({ totalAmount: '2' });
  });
});

describe('Phase 1 off-switch behavior on shared speed parts', () => {
  test('enabled=false hides StopClockBadge and LastTechHandoffStrip', () => {
    const start = new Date(Date.now() - 10 * 60000).toISOString();
    render(
      <div>
        <StopClockBadge enabled={false} since={start} standardMinutes={25} />
        <LastTechHandoffStrip enabled={false} handoff={{ date: 'Nov 18', techName: 'Adam', summary: 'Gate unlocked.' }} />
      </div>,
    );
    expect(screen.queryByLabelText(/Stop clock/)).toBeNull();
    expect(screen.queryByRole('note', { name: 'Last technician note' })).toBeNull();
  });
});

describe('LastTechHandoffStrip', () => {
  test('renders nothing without a summary and displays 1-line prior note when present', () => {
    const { container, rerender } = render(<LastTechHandoffStrip handoff={null} />);
    expect(container.firstChild).toBeNull();

    rerender(
      <LastTechHandoffStrip
        handoff={{ date: 'Nov 18', techName: 'Adam', summary: 'Watched ants near back lanai slider.' }}
      />,
    );
    const note = screen.getByRole('note', { name: 'Last technician note' });
    expect(note.textContent).toBe('Last visit (Nov 18 · Adam): Watched ants near back lanai slider.');
  });
});

describe('HotspotMemoryStrip & CustomerRequestStrip (Phase 2)', () => {
  test('renders compact repeat hotspots strip only when enabled and count >= 2', () => {
    const hotspots = hotspotMemoryFromContext({
      hotspotMemory: [
        { label: 'Ants · Kitchen', count: 2, scannedVisits: 4, lastDate: 'Nov 12' },
        { label: 'Wasps · Eaves / soffits', count: 1, scannedVisits: 4, lastDate: 'Oct 1' },
      ],
    });
    expect(hotspots).toHaveLength(1);

    const { container, rerender } = render(<HotspotMemoryStrip enabled={false} hotspots={hotspots} />);
    expect(container.firstChild).toBeNull();

    rerender(<HotspotMemoryStrip enabled hotspots={hotspots} />);
    expect(screen.getByRole('note', { name: 'Repeat property hotspots' }).textContent)
      .toBe('Repeat hotspots: Ants · Kitchen (2/4 visits)');
  });

  test('renders verbatim CustomerRequestStrip cleanly and suppresses when ReserviceAsks already shows', () => {
    const req = customerRequestFromContext({
      customerRequest: { text: 'Ants on the lanai near sliding door.', pests: ['Ants'], quoted: true },
    });
    const { container, rerender } = render(<CustomerRequestStrip enabled suppressed request={req} />);
    expect(container.firstChild).toBeNull();

    rerender(<CustomerRequestStrip enabled={false} request={req} />);
    expect(container.firstChild).toBeNull();

    rerender(<CustomerRequestStrip enabled request={req} />);
    expect(screen.getByRole('note', { name: 'Customer request' }).textContent)
      .toBe('Customer asked: “Ants on the lanai near sliding door.” · Ants');
  });
});

describe('UndoSendCountdownBar, StagedSheetBody & Tech #2 Preview Guard', () => {
  test('renders 60s hold bar with Undo / Edit and Send now, plus failed state retry', () => {
    const onCancel = vi.fn();
    const onFlush = vi.fn();
    const { rerender } = render(
      <UndoSendCountdownBar
        staged={{ id: 'stg-1', status: 'pending', sendAfter: new Date(Date.now() + 30000).toISOString() }}
        onCancel={onCancel}
        onFlush={onFlush}
      />,
    );
    expect(screen.getByRole('status', { name: 'Undo send countdown' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onFlush).toHaveBeenCalledTimes(1);

    rerender(
      <UndoSendCountdownBar
        staged={{ id: 'stg-1', status: 'failed', lastError: 'Missing station reading' }}
        onCancel={onCancel}
        onFlush={onFlush}
        error="Missing station reading"
      />,
    );
    expect(screen.getByText('Missing station reading')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send now' })).toBeNull();
  });

  test('StagedSheetBody keeps the same form mounted and preserves typed edits across Undo', () => {
    function FormInput() {
      const [val, setVal] = useState('');
      return <input aria-label="Tech note" value={val} onChange={(e) => setVal(e.target.value)} />;
    }

    const { rerender } = render(
      <StagedSheetBody submission={{ staged: null }}>
        <FormInput />
      </StagedSheetBody>,
    );
    const input = screen.getByLabelText('Tech note');
    expect(input.parentElement.className).toContain('tech-visit-staged-body');
    fireEvent.change(input, { target: { value: 'Sprayed exterior fence' } });
    expect(input.value).toBe('Sprayed exterior fence');

    rerender(
      <StagedSheetBody submission={{ staged: { id: 'stg-1', status: 'pending', sendAfter: new Date(Date.now() + 20000).toISOString() }, cancelStaged: vi.fn(), flushStaged: vi.fn() }}>
        <FormInput />
      </StagedSheetBody>,
    );
    expect(screen.getByLabelText('Tech note').parentElement.className).toContain('tech-visit-staged-hidden');
    expect(screen.getByRole('status', { name: 'Undo send countdown' }).parentElement.className).toContain('tech-visit-body');

    rerender(
      <StagedSheetBody submission={{ staged: null }}>
        <FormInput />
      </StagedSheetBody>,
    );
    expect(screen.getByLabelText('Tech note')).toBe(input);
    expect(screen.getByLabelText('Tech note').parentElement.className).toContain('tech-visit-staged-body');
    expect(screen.getByLabelText('Tech note').value).toBe('Sprayed exterior fence');
  });

  test('tech-workflow.css keeps tech-visit-staged-body in the dialog flex scroll chain', () => {
    const cssPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../styles/tech-workflow.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    const bodyMatch = css.match(/\.tech-visit-staged-body\s*\{([^}]*)\}/);
    expect(bodyMatch).toBeTruthy();
    expect(bodyMatch[1]).toMatch(/flex:\s*1\b/);
    expect(bodyMatch[1]).toMatch(/min-height:\s*0\b/);
    expect(bodyMatch[1]).toMatch(/display:\s*flex\b/);
    expect(bodyMatch[1]).toMatch(/flex-direction:\s*column\b/);
    expect(css).toMatch(/\.tech-visit-staged-hidden\s*\{[^}]*display:\s*none\b/);
  });

  test('PreviewGuardNotice & usePreviewGuardCheck enforce 30-day review when directAllowed is false', () => {
    function Harness({ ctx }) {
      const guard = usePreviewGuardCheck(ctx, false);
      return (
        <div>
          <PreviewGuardNotice ctx={ctx} />
          {guard.control}
          <span data-testid="reason">{guard.missingReason('')}</span>
        </div>
      );
    }

    const { rerender } = render(<Harness ctx={{ undoSend: { enabled: true, directAllowed: false } }} />);
    expect(screen.getByRole('note', { name: 'New technician preview guard' })).toBeTruthy();
    expect(screen.getByTestId('reason').textContent).toBe('Confirm report details reviewed above before sending.');
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByTestId('reason').textContent).toBe('');

    rerender(<Harness ctx={{ undoSend: { enabled: true, directAllowed: true } }} />);
    expect(screen.queryByRole('note', { name: 'New technician preview guard' })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
