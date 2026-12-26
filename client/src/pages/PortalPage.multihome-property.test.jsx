// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/api', () => ({
  default: {
    getPropertyPreferences: vi.fn(),
    getWateringPlan: vi.fn(),
    updatePropertyPreferences: vi.fn(),
    getServicePreferences: vi.fn(),
    updateServicePreferences: vi.fn(),
  },
}));

import api from '../utils/api';
import { PropertyTab } from './PortalPage';
import { openPropertySection } from '../test-property-sections';
import { AWAY_WATCH_COPY } from '../lib/awayWatchCopy';

const customer = {
  id: 'cust-1',
  firstName: 'Pat',
  lastName: 'Customer',
  phone: '9415551234',
  email: 'pat@example.com',
  tier: 'Gold',
  property: {},
};

const PROP_SECOND = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  vi.clearAllMocks();
  api.getWateringPlan.mockResolvedValue({ available: false });
  api.getServicePreferences.mockResolvedValue({ preferences: {} });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Multi-home PropertyTab', () => {
  it('loads secondary property preferences by propertyId, shows inherited banner, hides Away Watch, and saves with propertyId', async () => {
    api.getPropertyPreferences.mockResolvedValue({
      preferences: { neighborhoodGateCode: '#1111', petCount: 1 },
      hasLawnCare: false,
      awayWatchEnabled: true,
      inherited: true,
      isSecondary: true,
      propertyId: PROP_SECOND,
    });
    api.updatePropertyPreferences.mockResolvedValue({
      preferences: { neighborhoodGateCode: '#2222', petCount: 1 },
      saved: true,
      inherited: false,
      isSecondary: true,
      propertyId: PROP_SECOND,
    });

    render(
      <PropertyTab
        customer={customer}
        propertyId={PROP_SECOND}
        propertyLabel="Anna Maria Rental"
        isSecondaryProperty
      />,
    );

    const banner = await screen.findByTestId('secondary-property-prefs-banner');
    expect(banner).toHaveTextContent('Editing settings for Anna Maria Rental');
    expect(banner).toHaveTextContent('Showing settings from your primary home.');
    expect(api.getPropertyPreferences).toHaveBeenCalledWith(PROP_SECOND);

    // Away Watch is primary-only and must stay hidden on secondary properties.
    expect(screen.queryByText(AWAY_WATCH_COPY.title)).toBeNull();

    // Open Getting in and update gate code; autosave must pass PROP_SECOND.
    await openPropertySection('Getting in');
    const gateInput = await screen.findByDisplayValue('#1111');
    fireEvent.change(gateInput, { target: { value: '#2222' } });

    await waitFor(() => {
      expect(api.updatePropertyPreferences).toHaveBeenCalledTimes(1);
    }, { timeout: 3000 });
    expect(api.updatePropertyPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ neighborhoodGateCode: '#2222' }),
      PROP_SECOND,
    );
    await waitFor(() => {
      expect(screen.getByTestId('secondary-property-prefs-banner')).toHaveTextContent('Showing custom settings for this property.');
    });
  });
});
