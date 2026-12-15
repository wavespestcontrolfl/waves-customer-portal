// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProgramGuideAction from './ProgramGuideAction';
import { BiometricLockContext } from '../BiometricGate';
import { api } from '../../utils/api';

vi.mock('../../utils/api', () => ({
  api: {
    getProgramGuide: vi.fn(),
  },
}));

describe('ProgramGuideAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.scrollTo = vi.fn();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders only for supported residential plans and stays hidden for commercial or unsupported rows', () => {
    const { container, rerender } = render(
      <ProgramGuideAction serviceId="termite" />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <ProgramGuideAction
        serviceId="pest_control"
        customer={{ propertyType: 'commercial' }}
      />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <ProgramGuideAction
        serviceId="pest_control"
        upcomingServices={[{ serviceFamily: 'pest_control', isCommercial: true }]}
      />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(<ProgramGuideAction serviceId="tree_shrub" />);
    expect(screen.getByRole('button', { name: /Seasonal program guide/i })).toBeInTheDocument();
  });

  it('fetches and renders the seasonal guide modal, retries on error, and closes cleanly', async () => {
    api.getProgramGuide
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({
        available: true,
        serviceLine: 'pest_control',
        content: {
          serviceLine: 'pest_control',
          title: 'Your Waves Pest Control Program Overview',
          intro: 'Your seasonal Southwest Florida pest control guide.',
          property: {
            addressSummary: '100 Palm Way, Sarasota',
            programLabel: 'One program for every home',
          },
          season: { month: 12, monthName: 'Dec' },
          sections: [
            {
              key: 'program_year',
              title: 'Your Year At A Glance',
              body: 'Every visit follows the same routine.',
              bullets: [],
              visual: {
                type: 'months',
                labels: {},
                limitLabel: null,
                months: [
                  {
                    month: 1,
                    label: 'Winter',
                    main: [],
                    asNeeded: [],
                    limited: false,
                    open: true,
                    visit: 'January to March: Ghost ants trail in kitchens and baths.',
                    atHome: 'Wipe sticky syrup or honey jars.',
                  },
                ],
              },
            },
          ],
        },
      });

    const onSwitchTab = vi.fn();
    render(
      <div data-glass="card" style={{ overflow: 'hidden' }}>
        <ProgramGuideAction
          serviceId="pest_control"
          selectedProperty={{ propertyId: '22222222-2222-4222-8222-222222222222' }}
          onSwitchTab={onSwitchTab}
        />
      </div>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Seasonal program guide/i }));
    expect(screen.getByRole('dialog').parentElement).toBe(document.body);

    await waitFor(() => {
      expect(screen.getByText(/Could not load this seasonal program guide right now/i)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }));

    await waitFor(() => {
      expect(screen.getByText('Your Waves Pest Control Program Overview')).toBeInTheDocument();
    });
    expect(api.getProgramGuide).toHaveBeenCalledWith('pest_control', {
      propertyId: '22222222-2222-4222-8222-222222222222',
    });
    expect(screen.getByText('Your Year At A Glance')).toBeInTheDocument();
    expect(screen.getByText('January to March: Ghost ants trail in kitchens and baths.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /View applied products & labels/i }));
    expect(onSwitchTab).toHaveBeenCalledWith('documents');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Seasonal program guide/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('suppresses the portaled modal while Face ID is locked and restores it when unlocked', () => {
    api.getProgramGuide.mockResolvedValue({ available: false });
    const { rerender } = render(
      <BiometricLockContext.Provider value={false}>
        <ProgramGuideAction serviceId="pest_control" />
      </BiometricLockContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Seasonal program guide/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    rerender(
      <BiometricLockContext.Provider value={true}>
        <ProgramGuideAction serviceId="pest_control" />
      </BiometricLockContext.Provider>,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    rerender(
      <BiometricLockContext.Provider value={false}>
        <ProgramGuideAction serviceId="pest_control" />
      </BiometricLockContext.Provider>,
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
