// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuickTopPlansBar, RestoredQuoteDraftNotice } from './QuotePhoneControls';

afterEach(() => {
  cleanup();
});

describe('QuotePhoneControls', () => {
  it('toggles top four plans with 44px plain-text buttons and no pills or icons', () => {
    const onToggle = vi.fn();
    render(
      <QuickTopPlansBar
        form={{ svcPest: true, svcLawn: false, svcMosquito: false, svcTermiteBait: false }}
        onToggle={onToggle}
      />,
    );

    const pest = screen.getByRole('button', { name: 'General Pest' });
    const lawn = screen.getByRole('button', { name: 'Lawn Care' });
    expect(pest).toHaveAttribute('aria-pressed', 'true');
    expect(lawn).toHaveAttribute('aria-pressed', 'false');
    expect(pest.className).not.toContain('rounded-full');
    expect(pest.querySelector('svg')).toBeNull();

    fireEvent.click(lawn);
    expect(onToggle).toHaveBeenCalledWith('svcLawn');
    fireEvent.click(screen.getByRole('button', { name: 'Mosquito' }));
    expect(onToggle).toHaveBeenCalledWith('svcMosquito');
    fireEvent.click(screen.getByRole('button', { name: 'Termite' }));
    expect(onToggle).toHaveBeenCalledWith('svcTermiteBait');
  });

  it('shows restored draft notice only when restoredAt is set and calls onDiscard', () => {
    const onDiscard = vi.fn();
    const { rerender } = render(<RestoredQuoteDraftNotice restoredAt={null} onDiscard={onDiscard} />);
    expect(screen.queryByRole('button', { name: 'Discard draft' })).toBeNull();

    rerender(<RestoredQuoteDraftNotice restoredAt={Date.now()} onDiscard={onDiscard} />);
    const btn = screen.getByRole('button', { name: 'Discard draft' });
    expect(btn.className).not.toContain('rounded-full');
    fireEvent.click(btn);
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });
});
