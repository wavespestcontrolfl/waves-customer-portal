// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import OptionalOutlineReuseBanner, { useOutlineReuseSkip } from './OptionalOutlineReuseBanner';
import { TraceSection } from './FastCompleteReport';

afterEach(cleanup);

function OneTapTraceHarness({ trace, onTrace, service = null }) {
  const outlineReuse = useOutlineReuseSkip(trace, true, service);
  return (
    <div>
      <span data-testid="skip-payload">{JSON.stringify(outlineReuse.field())}</span>
      <span data-testid="tracer-modes">{`${String(outlineReuse.lawnMode)}|${String(outlineReuse.yardMode)}`}</span>
      <TraceSection trace={null} locked={false} onTrace={onTrace} outlineReuse={outlineReuse} />
    </div>
  );
}

describe('OptionalOutlineReuseBanner', () => {
  it('renders nothing when reusableOutline is absent or unavailable', () => {
    const { container } = render(<OptionalOutlineReuseBanner reusableOutline={null} onToggleSkip={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it('shows optional saved-outline copy and lets the tech skip or edit in one tap', () => {
    const onToggleSkip = vi.fn();
    const onEdit = vi.fn();
    const { rerender } = render(
      <OptionalOutlineReuseBanner
        reusableOutline={{ available: true, family: 'pest', linearFt: 245 }}
        skipped={false}
        onToggleSkip={onToggleSkip}
        onEdit={onEdit}
      />,
    );
    expect(screen.getByText(/Saved home outline \(245 ft\)/)).toBeTruthy();
    expect(screen.getByText(/Optional: included on report/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Skip this visit' }));
    expect(onToggleSkip).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(onEdit).toHaveBeenCalledTimes(1);

    rerender(
      <OptionalOutlineReuseBanner
        reusableOutline={{ available: true, family: 'pest', linearFt: 245 }}
        skipped
        onToggleSkip={onToggleSkip}
        onEdit={onEdit}
      />,
    );
    expect(screen.getByText(/Skipped for this visit \(optional\)/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use outline' })).toBeTruthy();
  });

  it('exposes the Skip control in TraceSection on one-tap visits before any draft exists', () => {
    const onTrace = vi.fn();
    render(
      <OneTapTraceHarness
        trace={{ enabled: true, zone: null, reusableOutline: { available: true, family: 'pest', linearFt: 245 } }}
        onTrace={onTrace}
      />,
    );
    expect(screen.getByTestId('optional-outline-reuse-banner')).toBeTruthy();
    expect(screen.getByTestId('skip-payload').textContent).toBe('{"allowOutlineReuse":true}');
    expect(screen.getByTestId('tracer-modes').textContent).toBe('false|false');
    fireEvent.click(screen.getByRole('button', { name: 'Skip this visit' }));
    expect(screen.getByTestId('skip-payload').textContent).toBe('{"skipOutlineReuse":true}');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(onTrace).toHaveBeenCalledTimes(1);
  });

  it('returns an empty payload when no reusableOutline is offered (gate-off byte-identical)', () => {
    render(<OneTapTraceHarness trace={{ enabled: true, zone: null, reusableOutline: null }} onTrace={vi.fn()} />);
    expect(screen.getByTestId('skip-payload').textContent).toBe('{}');
  });

  it('derives and preserves yardMode and lawnMode for mosquito reusable outlines after saving an edit', () => {
    const { rerender } = render(
      <OneTapTraceHarness
        trace={{ enabled: true, zone: null, reusableOutline: { available: true, family: 'mosquito', linearFt: 410 } }}
        onTrace={vi.fn()}
      />,
    );
    expect(screen.getByTestId('tracer-modes').textContent).toBe('true|true');

    // Saving clears reusableOutline and sets trace.zone — tracer modes must stay yard/lawn while mounted or reopened
    rerender(
      <OneTapTraceHarness
        trace={{ enabled: true, zone: { id: 'z1' }, reusableOutline: null }}
        onTrace={vi.fn()}
      />,
    );
    expect(screen.getByTestId('tracer-modes').textContent).toBe('true|true');

    // Removing the saved trace without an active reuse offer clears stickyFamily back to default
    rerender(
      <OneTapTraceHarness
        trace={{ enabled: true, zone: null, reusableOutline: null }}
        onTrace={vi.fn()}
      />,
    );
    expect(screen.getByTestId('tracer-modes').textContent).toBe('false|false');
  });

  it('does not trap tracer mode from an existing non-reuse zone when no reuse offer is present', () => {
    render(
      <OneTapTraceHarness
        trace={{ enabled: true, zone: { id: 'z-existing', capture_mode: 'yard' }, reusableOutline: null }}
        onTrace={vi.fn()}
      />,
    );
    expect(screen.getByTestId('tracer-modes').textContent).toBe('false|false');
  });

  it('preserves skipOutlineReuse across Undo restore and binds sourceId/sourceUpdatedAt when un-skipped', () => {
    const offer = {
      available: true,
      family: 'pest',
      linearFt: 245,
      sourceId: 'tz-1',
      sourceUpdatedAt: '2026-10-01T14:22:33.000Z',
    };
    render(
      <OneTapTraceHarness
        trace={{ enabled: true, zone: null, reusableOutline: offer }}
        service={{ id: 'svc-1', restoredFromUndo: { skipOutlineReuse: true } }}
        onTrace={vi.fn()}
      />,
    );
    expect(screen.getByText(/Skipped for this visit \(optional\)/)).toBeTruthy();
    expect(screen.getByTestId('skip-payload').textContent).toBe('{"skipOutlineReuse":true}');

    fireEvent.click(screen.getByRole('button', { name: 'Use outline' }));
    expect(screen.getByTestId('skip-payload').textContent).toBe(
      '{"allowOutlineReuse":true,"reusableOutlineSourceId":"tz-1","reusableOutlineUpdatedAt":"2026-10-01T14:22:33.000Z"}',
    );
  });
});
