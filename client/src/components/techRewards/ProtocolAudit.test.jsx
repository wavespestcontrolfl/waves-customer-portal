// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProtocolAudit from './ProtocolAudit';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));

const months = [{ start: '2031-06-01', end: '2031-06-30' }, { start: '2031-07-01', end: '2031-07-21' }];
const tech = (id, name, counts, notChecked = 0) => ({ id, name, notChecked, buckets: months.map((m, i) => ({ ...m, checked: counts[i][0], followed: counts[i][1] })) });
const visit = (id, problems) => ({ id, day: '2031-07-02', customer: 'Sample Customer', tech: 'Sample One', problems });
const feed = (over = {}) => ({ unit: 'month', unfinished: true, buckets: months, techs: [tech('a', 'Sample One', [[10, 8], [5, 5]], 3)], visits: [], ...over });
const show = async (answer) => {
  adminFetch.mockResolvedValue(answer);
  render(<MemoryRouter><ProtocolAudit /></MemoryRouter>);
};

beforeEach(() => { sessionStorage.clear(); adminFetch.mockReset(); });
afterEach(cleanup);

describe('Staff > Pay > Audit', () => {
  it('says how many visits followed, and how many could not be checked, with no list when all did', async () => {
    await show(feed());
    expect(await screen.findByText('Sample One followed the lawn protocol on 13 of 15 visits')).toBeInTheDocument();
    expect(screen.getByText('3 more could not be checked')).toBeInTheDocument();
    expect(screen.queryByText('Did not follow')).not.toBeInTheDocument();
    expect(adminFetch).toHaveBeenCalledWith('/admin/tech-protocol-audits?period=6m');
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });

  it('lists what was off in plain words, and each row opens its visit', async () => {
    await show(feed({ visits: [visit('visit-1', [
      { kind: 'rate', name: 'Sample product', used: 5, planned: 3, unit: 'fl_oz' },
      { kind: 'rate', name: 'Tiny dose', used: 0.0912, planned: 0.057, unit: 'oz' },
      { kind: 'left_out', name: 'Skipped product', reason: 'Rain coming' },
      { kind: 'left_out', name: 'Other skipped product', reason: null },
      { kind: 'not_in_protocol', name: 'Extra product' },
    ])] }));
    const row = await screen.findByRole('link', { name: /Jul 2, Sample Customer/ });
    expect(row).toHaveAttribute('href', '/admin/dispatch?tab=schedule&date=2031-07-02&appointment=visit-1');
    for (const words of ['Sample product at 5 fl oz, should be 3', 'Tiny dose at 0.09 oz, should be 0.06', 'Skipped product left out: Rain coming',
      'Other skipped product left out', 'Extra product is not in the protocol']) expect(screen.getByText(words)).toBeInTheDocument();
  });

  it('names the technician on each row once there are two, and loads a long list in parts', async () => {
    await show(feed({ techs: [tech('b', 'Sample Two', [[0, 0], [0, 0]], 2), tech('a', 'Sample One', [[10, 8], [5, 5]])],
      visits: Array.from({ length: 21 }, (_, i) => visit(`v${i}`, [{ kind: 'not_in_protocol', name: 'Extra product' }])) }));
    expect(await screen.findByText("None of Sample Two's lawn visits could be checked")).toBeInTheDocument();
    expect(screen.getAllByText(/lawn (protocol|visits)/).map((say) => say.textContent.slice(0, 10))).toEqual(['Sample One', 'None of Sa']); // nothing checked comes last
    expect(screen.queryByText(/more could not be checked/)).not.toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Jul 2, Sample Customer, Sample One/ })).toHaveLength(20);
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(screen.getAllByRole('link')).toHaveLength(21);
  });

  it('says so when there are no visits, and offers Retry when it cannot be read', async () => {
    await show(feed({ techs: [] }));
    expect(await screen.findByText('No lawn visits yet')).toBeInTheDocument();
    cleanup();
    sessionStorage.clear();
    adminFetch.mockRejectedValue(new Error('down'));
    render(<MemoryRouter initialEntries={['/?period=year']}><ProtocolAudit /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
