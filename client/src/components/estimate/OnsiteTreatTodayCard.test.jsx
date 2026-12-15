// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import OnsiteTreatTodayCard from './OnsiteTreatTodayCard';

describe('OnsiteTreatTodayCard (GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT)', () => {
  const offer = {
    visitId: 'visit-assess-1',
    serviceLabel: 'Quarterly Pest Control',
    scheduledDate: '2026-12-15',
    paymentNote: 'If you choose today, annual prepay charges when you accept, and pay-at-visit or saved cards charge after today’s visit finishes. Or pick any later day below.',
    expiresAt: '2026-12-15T16:45:00.000Z',
  };

  it('renders un-preselected with truthful billing timing and toggles to Pick a different day when selected', () => {
    const onSelectToday = vi.fn();
    const onPickOtherDay = vi.fn();
    const { rerender } = render(
      <OnsiteTreatTodayCard offer={offer} selected={false} onSelectToday={onSelectToday} onPickOtherDay={onPickOtherDay} />,
    );

    expect(screen.getByText(/Want us to do Visit 1 \(Quarterly Pest Control\) today\?/)).toBeInTheDocument();
    expect(screen.getByText(/annual prepay charges when you accept/i)).toBeInTheDocument();
    expect(screen.queryByTestId('onsite-treat-today-selected')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Treat today while tech is here' }));
    expect(onSelectToday).toHaveBeenCalledWith('visit-assess-1');

    rerender(
      <OnsiteTreatTodayCard offer={offer} selected onSelectToday={onSelectToday} onPickOtherDay={onPickOtherDay} />,
    );
    expect(screen.getByTestId('onsite-treat-today-selected')).toHaveTextContent(/Selected: Treating today/i);
    fireEvent.click(screen.getByRole('button', { name: 'Pick a different day' }));
    expect(onPickOtherDay).toHaveBeenCalledTimes(1);
  });

  it('renders nothing when offer is absent', () => {
    const { container } = render(
      <OnsiteTreatTodayCard offer={null} selected={false} onSelectToday={vi.fn()} onPickOtherDay={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });
});
