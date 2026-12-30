const { visitSearchFilters } = require('../services/visit-search');

const EVER = '2000-01-01';
const TODAY = '2026-12-29'; // a Tuesday

test.each([
  ['smith', 'smith', undefined, TODAY, null, true, false],
  ['smith past visits', 'smith', undefined, EVER, '2026-12-28', false, true],
  ['smith canceled', 'smith', 'cancelled', EVER, null, false, true],
  ['completed last week', '', 'completed', '2026-12-21', '2026-12-27', false, true],
  ['smith past visits last year', 'smith', undefined, '2025-01-01', '2025-12-31', false, true],
  ['smith jan 5', 'smith', undefined, '2027-01-05', '2027-01-05', false, false],
  ['tomorrow', '', undefined, '2026-12-30', '2026-12-30', false, false],
  ['"friday" smith', 'smith friday', undefined, TODAY, null, true, false],
  ['smith friday', 'smith', undefined, '2027-01-01', '2027-01-01', false, false],
  ['“friday” smith', 'smith friday', undefined, TODAY, null, true, false],
  ['smith last  friday', 'smith', undefined, '2026-12-25', '2026-12-25', false, true],
  ['smith friday to sunday', 'smith', undefined, '2027-01-01', '2027-01-03', false, false],
  ['smith friday to tuesday', 'smith', undefined, '2027-01-01', '2027-01-05', false, false],
  ['last friday', '', undefined, '2026-12-25', '2026-12-25', false, true],
  ['smith until friday', 'smith', undefined, TODAY, '2027-01-01', false, false],
  ['smith june 1 to june 30', 'smith', undefined, '2027-06-01', '2027-06-30', false, false],
  ['smith dec 20 to jan 5', 'smith', undefined, '2026-12-20', '2027-01-05', false, false],
  ['smith until dec 1', 'smith', undefined, EVER, '2026-12-01', false, true],
  ['jan smith', 'jan smith', undefined, TODAY, null, true, false],
])('%s', (typed, search, status, from, to, upcomingOnly, newestFirst) => {
  expect(visitSearchFilters(typed, TODAY)).toEqual({ search, status, from, to, upcomingOnly, newestFirst });
});
