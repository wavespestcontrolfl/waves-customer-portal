// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import OptionalOutlineReuseBanner, { useOutlineReuseSkip } from './OptionalOutlineReuseBanner';
import { TraceSection } from './FastCompleteReport';

afterEach(cleanup);

function OneTapTraceHarness({ trace, onTrace }) {
  const outlineReuse = useOutlineReuseSkip(trace);
  return (
    <div>
      <span data-testid="skip-payload">{JSON.stringify(outlineReuse.field())}</span>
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
    expect(screen.getByTestId('skip-payload').textContent).toBe('{}');
    fireEvent.click(screen.getByRole('button', { name: 'Skip this visit' }));
    expect(screen.getByTestId('skip-payload').textContent).toBe('{"skipOutlineReuse":true}');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(onTrace).toHaveBeenCalledTimes(1);
  });
});
