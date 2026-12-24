/** `npm run test:coverage-floor` must run the tests that import a gated file, and only those. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { coverageFloorTests } = require('../../scripts/coverage-floor-tests');

const pick = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-floor-'));
  const all = { 'coverage-floor-files.json': '["src/hooks/useAuth.jsx"]', ...files };
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  const picked = coverageFloorTests(root);
  fs.rmSync(root, { recursive: true, force: true });
  return picked;
};

test.each([
  ['with its extension', "import { useAuth } from '../hooks/useAuth.jsx';"],
  ['without its extension', "import { useAuth } from '../hooks/useAuth';"],
  ['while the test runs', "const { useAuth } = await import('../hooks/useAuth');"],
  ['over several lines', "import {\n  useAuth,\n} from '../hooks/useAuth';"],
])('a test that imports a gated file %s is picked', (_how, text) => {
  expect(pick({ 'src/pages/a.test.jsx': text, 'src/pages/helper.jsx': text })).toEqual(['src/pages/a.test.jsx']);
});

test('a test that only replaces the gated file with a mock, or imports another file, is not', () => {
  expect(pick({
    'src/pages/mock.test.jsx': "vi.mock('../hooks/useAuth', () => ({}));",
    'src/pages/other.test.jsx': "import x from '../hooks/useAuthOther';",
  })).toEqual([]);
});

test('every gated file exists', () => {
  const client = path.join(__dirname, '../../client');
  const gated = JSON.parse(fs.readFileSync(path.join(client, 'coverage-floor-files.json'), 'utf8'));
  expect(gated.filter((file) => !fs.existsSync(path.join(client, file)))).toEqual([]);
  expect(coverageFloorTests().length).toBeGreaterThan(gated.length);
});
