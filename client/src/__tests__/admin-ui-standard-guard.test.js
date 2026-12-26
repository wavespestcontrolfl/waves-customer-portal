// Phone-first admin standard guard (owner 2026-12-19,
// docs/design/admin-ui-consistency-contract.md "Phone-first standard").
//
// A file that has been brought to the standard carries the comment
// `admin-ui-standard: v1` in its first 15 lines. Every marked file is then held
// to the rules a machine can read:
//   rule 2  no retired `secondary` / `danger` button variants, no red fill, and
//           confirm steps use `useConfirmDialog`, not the browser's own pop-ups
//   rule 6  search goes through `SearchInput` and carries no placeholder text
// Unmarked files are not checked, so in-flight work on other screens stays
// green. Add the marker in the same PR that converts the file.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MARKER = 'admin-ui-standard: v1';
// The search primitive is the one place allowed to write the native input.
const SEARCH_PRIMITIVE = 'components/ui/SearchInput.jsx';

const RULES = [
  { label: 'rule 2: retired button variant', re: /variant[^\n]{0,80}?['"`](?:secondary|danger)['"`]/ },
  { label: 'rule 2: red button fill', re: /\bbg-alert-fg\b/ },
  { label: 'rule 2: browser pop-up (use useConfirmDialog)', re: /\bwindow\.(?:confirm|alert|prompt)\(|(?<!await |function |[.\w$])(?:confirm|alert|prompt)\(/ },
  { label: 'rule 6: native search input (use SearchInput)', re: /type\s*=\s*\{?\s*['"`]search['"`]/ },
  { label: 'rule 6: search placeholder text', re: /placeholder\s*=\s*\{?\s*['"`]\s*(?:search|find|filter)\b/i },
];

// On a row of people in Quotes only the next step is yellow, and the other buttons are white (owner 2026-12-25,
// docs/design/decisions/2026-12-25-quotes-are-one-list-of-people.md). These files draw those rows.
const WHITE_BUTTON_FILES = ['pages/admin/quotes/PersonRow.jsx', 'pages/admin/EstimatesPageV2.jsx', 'pages/admin/LeadsTabs.jsx'];

export function findViolations(src) {
  const hits = [];
  src.split('\n').forEach((text, idx) => {
    for (const { label, re } of RULES) {
      if (re.test(text)) hits.push(`L${idx + 1} [${label}]: ${text.trim()}`);
    }
  });
  return hits;
}

function sourceFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(full);
    return /\.(jsx|js)$/.test(name) && !/\.test\.(jsx|js)$/.test(name) ? [full] : [];
  });
}

const markedFiles = sourceFiles(SRC_ROOT)
  .map((full) => ({ rel: relative(SRC_ROOT, full).split('\\').join('/'), src: readFileSync(full, 'utf8') }))
  .filter(({ rel, src }) => rel !== SEARCH_PRIMITIVE && src.split('\n').slice(0, 15).join('\n').includes(MARKER));

describe('phone-first admin standard guard', () => {
  it.each([
    ['<Button variant="secondary">Edit</Button>', 'retired button variant'],
    ["<Button variant='danger'>Delete</Button>", 'retired button variant'],
    ['{ label: "Record check", variant: "secondary" }', 'retired button variant'],
    ['buttonStyles({ variant: `danger` })', 'retired button variant'],
    ['<Button variant={busy ? "primary" : "secondary"}>Save</Button>', 'retired button variant'],
    ['<button className="bg-alert-fg text-white">Remove</button>', 'red button fill'],
    ["if (!window.confirm('Delete it?')) return;", 'browser pop-up'],
    ["if (!confirm('Delete it?')) return;", 'browser pop-up'],
    ['alert(error.message);', 'browser pop-up'],
    ["const reason = window.prompt('Why?');", 'browser pop-up'],
    ['<Input type="search" value={q} />', 'native search input'],
    ["<input type={'search'} />", 'native search input'],
    ['<Input placeholder="Search invoices" />', 'search placeholder text'],
    ['<Input placeholder={"Filter by name"} />', 'search placeholder text'],
  ])('flags %s', (line, label) => {
    expect(findViolations(line).join('\n')).toContain(label);
  });

  it.each([
    '<Button variant="primary">Save</Button>',
    '<Button variant="ghost">Cancel</Button>',
    '<SearchInput value={q} onChange={setQ} />',
    '<Tabs variant="section" />',
    "if (!(await confirm('Delete it?', { confirmLabel: 'Delete' }))) return;",
    'const [confirm, confirmDialog] = useConfirmDialog();',
    '<Input placeholder="Amount" />',
    '<p className="text-alert-fg">Card declined</p>',
  ])('allows %s', (line) => {
    expect(findViolations(line)).toEqual([]);
  });

  it('checks at least the shared parts that already follow the standard', () => {
    const names = markedFiles.map(({ rel }) => rel);
    expect(names).toContain('components/ui/TableControls.jsx');
    expect(names).toContain('components/admin/AdminCommandHeader.jsx');
  });

  for (const { rel, src } of markedFiles) {
    it(`${rel} follows the standard`, () => {
      const checked = WHITE_BUTTON_FILES.includes(rel) ? src.replace(/(['"])secondary\1/g, '"white"') : src;
      expect(findViolations(checked)).toEqual([]);
    });
  }
});
