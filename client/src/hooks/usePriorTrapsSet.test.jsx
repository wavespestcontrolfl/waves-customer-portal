// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import usePriorTrapsSet, {
  countTrappingStationsFromPayload,
  needsTrapCountOutRoster,
} from './usePriorTrapsSet';
import { rodentTrapCountOutWarning } from '../lib/typed-findings-rules';

afterEach(cleanup);

function ExclusionWarningHarness({ serviceId, request, types, loadedCount = null, trapsRemoved = 6 }) {
  const priorTrapsSet = usePriorTrapsSet({
    serviceId,
    request,
    active: needsTrapCountOutRoster(types),
    loadedCount,
  });
  const warning = rodentTrapCountOutWarning('rodent_exclusion', {
    exclusion_work_completed: 'All traps removed (final check)',
    traps_removed: trapsRemoved,
  }, { priorTrapsSet });
  return (
    <div>
      <span data-testid="prior">{priorTrapsSet ?? 'none'}</span>
      <span data-testid="warn">{warning ?? 'clean'}</span>
    </div>
  );
}

describe('usePriorTrapsSet', () => {
  test('loads trapping roster on rodent_exclusion and triggers remaining-traps warning', async () => {
    const request = vi.fn(async () => ({
      available: true,
      stationsLoaded: true,
      stations: [
        ...Array.from({ length: 8 }, (_, i) => ({ id: `t-${i}`, program: 'trapping', number: i + 1 })),
        { id: 'b-1', program: 'rodent', number: 1 },
        { id: 'tm-1', program: 'termite', number: 1 },
      ],
    }));
    render(<ExclusionWarningHarness serviceId="svc-excl-1" request={request} types={['rodent_exclusion']} trapsRemoved={6} />);
    await waitFor(() => expect(screen.getByTestId('prior').textContent).toBe('8'));
    expect(request).toHaveBeenCalledWith('/admin/dispatch/svc-excl-1/property-map');
    expect(screen.getByTestId('warn').textContent).toMatch(/Removed 6 of 8 traps/);
  });

  test('skips fetch when loadedCount already supplies trapping count or visit is non-rodent', () => {
    const request = vi.fn(async () => ({ stations: [] }));
    const { rerender } = render(
      <ExclusionWarningHarness serviceId="svc-trap-1" request={request} types={['rodent_trapping']} loadedCount={8} trapsRemoved={8} />,
    );
    expect(screen.getByTestId('prior').textContent).toBe('8');
    expect(screen.getByTestId('warn').textContent).toBe('clean');
    expect(request).not.toHaveBeenCalled();

    rerender(<ExclusionWarningHarness serviceId="svc-pest-1" request={request} types={['pest_inspection']} />);
    expect(screen.getByTestId('prior').textContent).toBe('none');
    expect(request).not.toHaveBeenCalled();
  });

  test('countTrappingStationsFromPayload returns null when stationsLoaded is false', () => {
    expect(countTrappingStationsFromPayload({ stationsLoaded: false, stations: [{ id: '1', program: 'trapping' }] })).toBeNull();
  });
});
