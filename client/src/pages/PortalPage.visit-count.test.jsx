// @vitest-environment jsdom
// Visit history lists each record under its day and claims no visit count:
// a quarterly visit can leave a sibling record next to it, so a number built
// from rows would be wrong (counts removed, owner 2026-12-26).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/api', () => {
  const target = {};
  const proxy = new Proxy(target, {
    get: (obj, prop) => {
      if (typeof prop !== 'string') return obj[prop];
      if (!(prop in obj)) obj[prop] = vi.fn(() => new Promise(() => {}));
      return obj[prop];
    },
    set: (obj, prop, value) => { obj[prop] = value; return true; },
  });
  return { default: proxy };
});

import api from '../utils/api';
import { VisitsTab } from './PortalPage';

const customer = { id: 'cust-1', firstName: 'Pat', lastName: 'Customer', tier: 'Silver', property: {} };
const year = new Date().getFullYear();
const row = (id, date, status) => ({ id, date: `${year}-${date}`, type: 'Quarterly Pest Control', status, products: [] });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  api.getServices.mockResolvedValue({
    services: [
      row('r4', '07-20', 'in_progress'),
      row('r3', '07-20', 'completed'),
      row('r2', '07-20', 'completed'),
      row('r1', '04-15', 'completed'),
    ],
    total: 4,
  });
  api.getSchedule.mockResolvedValue({ upcoming: [] });
});
afterEach(() => cleanup());

describe('Visit history makes no visit count', () => {
  it('lists the visits with no "#2 of 4" and no yearly total', async () => {
    render(<VisitsTab customer={customer} properties={[{ id: 'cust-1' }]} activePropertyId="cust-1" subTab="completed" onSubTabChange={() => {}} />);
    expect((await screen.findAllByText('Quarterly Pest Control')).length).toBeGreaterThan(1);
    expect(screen.queryByText(/#\d/)).not.toBeInTheDocument();
    expect(screen.queryByText(`${year} visits`)).not.toBeInTheDocument();
  });
});
