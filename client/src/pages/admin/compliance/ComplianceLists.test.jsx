import { describe, expect, it } from 'vitest';
import { applicationDates, exportDates } from './ComplianceLists';

// The Applications list and its export read one set of dates.
describe('application dates', () => {
  const today = '2027-01-02';

  it('turns a range choice into the two dates it stands for', () => {
    expect(applicationDates({ range: 'all', startDate: '2026-05-01', endDate: '' }, today)).toEqual({ startDate: '', endDate: '' });
    expect(applicationDates({ range: 'this_year' }, today)).toEqual({ startDate: '2027-01-01', endDate: '2027-12-31' });
    expect(applicationDates({ range: 'last_year' }, today)).toEqual({ startDate: '2026-01-01', endDate: '2026-12-31' });
    expect(applicationDates({ range: 'custom', startDate: '2026-05-01', endDate: '' }, today)).toEqual({ startDate: '2026-05-01', endDate: '' });
  });

  it('asks the export for every date when the list is open ended, never the server default of this year', () => {
    expect(exportDates({ startDate: '', endDate: '' })).toEqual({ startDate: '2000-01-01', endDate: '2999-12-31', fileName: 'dacs-report-all-dates.csv' });
    expect(exportDates({ startDate: '2026-05-01', endDate: '' })).toEqual({ startDate: '2026-05-01', endDate: '2999-12-31', fileName: 'dacs-report-2026-05-01-to-latest.csv' });
    expect(exportDates({ startDate: '2026-01-01', endDate: '2026-12-31' })).toEqual({ startDate: '2026-01-01', endDate: '2026-12-31', fileName: 'dacs-report-2026-01-01-to-2026-12-31.csv' });
  });
});
