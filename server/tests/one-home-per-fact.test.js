const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const rows = read('docs/one-home-per-fact.md').split('\n').filter((line) => /^\| (?!Fact|---)/.test(line)).map((line) => line.split('|').slice(1, 4));
const codeOf = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]);

test('the list is read', () => expect(rows.length).toBeGreaterThan(10));

test.each(rows)('%s: its home still gives it out', (fact, home) => {
  const file = codeOf(home).find((name) => name.includes('/'));
  const given = read(file).split('module.exports').slice(1).join(' ');
  expect(codeOf(home).filter((name) => name !== file && !new RegExp(`\\b${name}\\b`).test(given))).toEqual([]);
});

test('every look-up it names is one the portal has', () => {
  const folder = 'server/services/intelligence-bar';
  const tools = fs.readdirSync(path.join(ROOT, folder)).filter((file) => file.endsWith('tools.js')).map((file) => read(`${folder}/${file}`)).join('\n');
  expect(rows.flatMap(([, , lookUp]) => codeOf(lookUp)).filter((name) => !tools.includes(`'${name}'`))).toEqual([]);
});

// No file gains its own copy of these. The money rules have the same check in billing-rule-home-ratchet.test.js.
// `had` is how many lines each file already had on 2027-01-01. Lower it when one goes; never raise it.
const COPIES = [
  {
    fact: 'miles and minutes of a drive',
    copy: /\/\s*30\)\s*\*\s*60|\*\s*2\s*\*\s*Math\.(?:atan2|asin)\(/i,
    homes: ['services/customer-tracking-eta.js', 'services/route-optimizer.js'],
    had: {
      'routes/admin-schedule.js': 1, 'services/bouncie-payload.js': 1, 'services/community-gates.js': 1,
      'services/fawn-weather.js': 1, 'services/gps-arrival-detector.js': 1,
    },
    use: 'For a truck on its way call straightLineEta or calculateBoundedTrackingEta (server/services/customer-tracking-eta.js). Between two planned stops call driveMin, or haversine for the miles (server/services/auto-dispatch/geo.js).',
  },
  {
    fact: 'visits of a customer',
    copy: /COUNT\(DISTINCT (?:\w+\.)?service_date\)|countDistinct\(['"`](?:\w+\.)?service_date|COALESCE\(service_records\.status, 'completed'\) = 'completed'/i,
    homes: ['services/customer-visit-history.js'],
    // The first is the customer list's date filter. The second is the days a technician worked, another fact.
    had: { 'routes/admin-customers.js': 2, 'services/intelligence-bar/tools.js': 1 },
    use: 'Count with VISIT_COUNT_SQL and COMPLETED_RECORD_SQL (server/services/customer-visit-history.js): days with a completed service, not records.',
  },
];
const SOURCES = ['routes', 'services', 'utils', 'middleware', 'sockets', 'config'].flatMap((folder) => (
  fs.readdirSync(path.join(ROOT, 'server', folder), { recursive: true }).filter((file) => file.endsWith('.js') && !/(^|\/)(tests|__tests__)\//.test(file)).map((file) => `${folder}/${file}`)))
  .map((file) => [file, read(`server/${file}`).split('\n').filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line))]);

test.each(COPIES)('$fact: no file gains its own copy', ({ copy, homes, had, use }) => {
  const grew = SOURCES.filter(([file, lines]) => !homes.includes(file) && lines.filter((line) => copy.test(line)).length > (had[file] || 0)).map(([file]) => file);
  expect(grew.length ? `${use}\n${grew.join('\n')}` : '').toBe('');
});
