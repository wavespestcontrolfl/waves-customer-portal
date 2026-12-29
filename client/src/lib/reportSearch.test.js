import { describe, expect, it } from 'vitest';
import { PROJECT_TYPES } from '../../../server/services/project-types';
import { isOverdueWdoDraft, reportMatches, reportSearchTokens } from './reportSearch';

const report = {
  customer_name: "Dana O'Example-Smith", project_type: 'wdo_inspection', status: 'sent', title: 'Closing on lot 14', tech_name: 'Fixture Technician',
  city: 'Lakewood Ranch', address_line1: '100 Sample Street', project_date: '2026-12-07', created_at: '2026-12-09T15:00:00.000Z',
  findings: { property_address: '42 Placeholder Court, Parrish, FL 34219' },
};
const labels = { typeLabel: 'WDO', fullTypeLabel: 'WDO Inspection', statusLabel: 'Sent' };
const finds = (query, over = {}, display = labels) => reportMatches({ ...report, ...over }, reportSearchTokens({ ...report, ...over }, display), query, '2026-12-29');

describe('report search', () => {
  it.each([
    'dana', 'EXAMPLE', 'smith', 'wdo', 'inspection', 'sent', 'lot 14', 'technician', 'lakewood', '100 sample', 'parrish', '34219',
    'december', 'dec 7', '12/7', '12/7/2026', '2026-12-07', 'parrish dana sent', '', '   ',
    'this month', 'dana since dec 1', 'dec 1 to dec 15', '"dana" this month', 'in december 2026',
  ])('finds the report by "%s"', (query) => expect(finds(query)).toBe(true));

  it.each(['draft', 'ample', 'jan', '2/7', 'dana draft', 'overdue', 'last month', 'dana yesterday', 'before dec 7', 'in december 2025'])('does not find it by "%s"', (query) => expect(finds(query)).toBe(false));

  it('matches the calendar day, including leading zeroes and combined searches', () => {
    expect(finds('Dec 20')).toBe(false); // the year starts with 20
    expect(finds('December 14')).toBe(false); // the title mentions lot 14
    expect(finds('Dec 1', { project_date: '2026-12-19' })).toBe(false);
    expect(finds('12/1', { project_date: '2026-12-19' })).toBe(false);
    expect(finds('12/07/2026')).toBe(true);
    expect(finds('WDO Dec. 07, 2026')).toBe(true);
    expect(finds('09/01/2026', { project_date: '2026-09-01' })).toBe(true);
    expect(finds('9/1/2026', { project_date: '2026-09-01' })).toBe(true);
  });

  it('finds each report type by its full name', () => {
    for (const [key, { label }] of Object.entries(PROJECT_TYPES)) {
      expect(finds(label, { project_type: key }, { typeLabel: 'Report', fullTypeLabel: label, statusLabel: 'Draft' }), label).toBe(true);
    }
  });

  it('reads the date on the row, whatever the time zone of the browser', () => {
    expect(finds('december 9', { project_date: null })).toBe(true);
    expect(finds('december 9')).toBe(false);
    // 9 PM on December 19 in Florida is already December 20 in UTC.
    const evening = { project_date: null, created_at: '2026-12-20T02:00:00.000Z' };
    expect(finds('12/19/2026', evening)).toBe(true);
    expect(finds('12/20/2026', evening)).toBe(false);
  });

  it('calls out only a WDO draft older than a day', () => {
    const now = Date.parse('2026-12-11T00:00:00Z');
    const draft = { ...report, status: 'draft' };
    expect(isOverdueWdoDraft(draft, now)).toBe(true);
    expect(isOverdueWdoDraft(draft, Date.parse('2026-12-10T14:00:00Z'))).toBe(false);
    expect(isOverdueWdoDraft({ ...draft, status: 'sent' }, now)).toBe(false);
    expect(isOverdueWdoDraft({ ...draft, status: 'closed' }, now)).toBe(false);
    expect(isOverdueWdoDraft({ ...draft, project_type: 'bed_bug' }, now)).toBe(false);
    expect(isOverdueWdoDraft({ ...draft, created_at: null }, now)).toBe(false);
    expect(finds('overdue draft', { status: 'draft', created_at: '2026-01-01T00:00:00Z' }, { ...labels, statusLabel: 'Overdue draft', overdue: true })).toBe(true);
  });
});
