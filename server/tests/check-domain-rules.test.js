const path = require('path');
const {
  checkSource,
  checkVirtualMocksInSource,
  checkMutedTestsInSource,
  checkFeatureGatesMockInSource,
  checkSourceCharSliceInSource,
  checkCronSchedulesInSource,
  checkInternalsExportInSource,
  reportAiFenceViolations,
  lateDesignLogHeadings,
} = require('../../scripts/check-domain-rules');

const REPO_ROOT = path.join(__dirname, '../..');

function ruleIds(relPath, src) {
  return checkSource(relPath, src).map((h) => h.rule);
}

test('the closed design log refuses entries dated 2026-12-24 or later', () => {
  const late = '## 2026-12-24 — New look';
  expect(lateDesignLogHeadings(`## 2026-04 — Baseline\n\n## 2026-12-22 — Old look\n\n${late}\n\ntext`)).toEqual([late]);
  expect(lateDesignLogHeadings('## 2027-01-02 — Later')).toHaveLength(1);
});

describe('check-domain-rules promoted AST gates', () => {
  describe('no-client-server-timezone-import', () => {
    const file = 'client/src/pages/admin/SamplePage.jsx';

    test('flags importing server/utils/datetime-et or server/utils/* in client code', () => {
      expect(ruleIds(file, `import { etParts } from '../../../server/utils/datetime-et';`)).toEqual([
        'no-client-server-timezone-import',
      ]);
      expect(ruleIds(file, `const dt = require('../../server/utils/datetime-et');`)).toEqual([
        'no-client-server-timezone-import',
      ]);
      expect(ruleIds(file, `import { foo } from '../../server/utils/other';`)).toEqual([
        'no-client-server-timezone-import',
      ]);
    });

    test('allows client/src/lib/timezone and ignores server files', () => {
      expect(ruleIds(file, `import { etParts } from '../../lib/timezone';`)).toEqual([]);
      expect(ruleIds('server/services/sample.js', `const { etParts } = require('../utils/datetime-et');`)).toEqual([]);
    });
  });

  describe('no-style-system-mixing', () => {
    test('flags mixing components/ui imports and const D in one client file', () => {
      const file = 'client/src/pages/admin/MixedPage.jsx';
      expect(ruleIds(file, `
        import { Card } from '../../components/ui/Card';
        const D = { bg: '#ffffff' };
        export default function MixedPage() { return <Card />; }
      `)).toEqual(['no-style-system-mixing']);

      expect(ruleIds(file, `
        import { Button } from '../../components/ui';
        const D = Object.freeze({ bg: '#ffffff' });
      `)).toEqual(['no-style-system-mixing']);

      expect(ruleIds(file, `
        import { Card } from '../../components/ui/Card';
        import { D } from '../../styles/tokens';
      `)).toEqual(['no-style-system-mixing']);

      expect(ruleIds('client/src/components/ui/LocalCard.jsx', `
        import { Button } from './Button';
        const D = { bg: '#ffffff' };
      `)).toEqual(['no-style-system-mixing']);
    });

    test('allows components/ui without D and allows D in legacy Tier-2 files', () => {
      expect(ruleIds('client/src/pages/admin/V2Page.jsx', `
        import { Card } from '../../components/ui/Card';
        export default function V2Page() { return <Card />; }
      `)).toEqual([]);
      expect(ruleIds('client/src/pages/admin/LegacyPage.jsx', `
        const D = { bg: '#ffffff' };
      `)).toEqual([]);
    });
  });

  describe('no-reloading-admin-link', () => {
    const file = 'client/src/pages/admin/SamplePage.jsx';

    test.each([
      ['a fixed address', '<a className="x" href="/admin/alerts?tab=dispatch">All</a>'],
      ['an address with an id', '<a onClick={() => go()}\n  href={`/admin/customers?customerId=${id}`}>Open</a>'],
    ])('flags a plain link to a staff page: %s', (_, jsx) => {
      expect(ruleIds(file, `export default () => ${jsx};`)).toEqual(['no-reloading-admin-link']);
    });

    test.each([
      ['a new tab', '<a href="/admin/alerts" target="_blank" rel="noreferrer">All</a>'],
      ['the shared link', '<AdminLink href="/admin/alerts">All</AdminLink>'],
      ['another address', '<a href="/administrators">All</a>'],
    ])('allows %s', (_, jsx) => {
      expect(ruleIds(file, `export default () => ${jsx};`)).toEqual([]);
    });
  });

  describe('retired-company-name', () => {
    test('flags retired company names in string literals, templates, and JSX text', () => {
      expect(ruleIds('server/services/mailer.js', `const s = 'Welcome to Waves Pest Control & Lawn Care';`)).toEqual([
        'retired-company-name',
      ]);
      expect(ruleIds('server/services/mailer.js', 'const s = `Waves Lawn & Pest`;')).toEqual([
        'retired-company-name',
      ]);
      expect(ruleIds('client/src/pages/Home.jsx', `export default () => <h1>Waves Lawn &amp; Pest</h1>;`)).toEqual([
        'retired-company-name',
      ]);
    });

    test('allows "Waves Pest Control", ignores comments, and skips allowlisted files', () => {
      expect(ruleIds('server/services/mailer.js', `
        // Migration note: renamed from Waves Lawn & Pest long ago.
        const s = 'Welcome to Waves Pest Control';
      `)).toEqual([]);
      expect(ruleIds('server/services/comms-lint.js', `const rx = /Waves Lawn & Pest/; const eg = 'Waves Lawn & Pest';`)).toEqual([]);
    });
  });

  describe('close-is-an-x', () => {
    const file = 'client/src/pages/admin/SamplePage.jsx';

    test('flags a button that shows the word Close, always or in one state', () => {
      for (const jsx of [
        '<Button onClick={onClose}>Close</Button>',
        '<button type="button">\n  Close\n</button>',
        "<Button>{open ? 'Close' : 'Edit'}</Button>",
        "<Button>{open ? 'Close' : saved ? 'Edit' : 'Add'}</Button>",
        "<Button>{open && 'Close'}</Button>",
        '<Button><span>Close</span></Button>',
        '<Button><span className="not-sr-only">Close</span></Button>',
        '<Button><X /><span className="max-md:sr-only">Close</span></Button>',
        '<Button><X /><span className="sr-only md:not-sr-only">Close</span></Button>',
        "<Button>{(open && 'Close') || 'Edit'}</Button>",
        "<Button>{busy && <Spinner />} Close{all ? ' all' : ''}</Button>",
        '<Button><><X /> Close</></Button>',
        '<Button>{open ? <span>Close</span> : <Pencil />}</Button>',
      ]) expect(ruleIds(file, `const a = ${jsx};`)).toEqual(['close-is-an-x']);
    });

    test('allows the X and labels where Close is part of the work', () => {
      for (const jsx of [
        '<CloseButton onClick={onClose} />',
        '<button aria-label="Close"><X /></button>',
        '<button><X /><span className="sr-only">Close</span></button>',
        '<Button>Close without cancelling</Button>',
        '<Button>Close project</Button>',
        '<Button><span>Close</span> project</Button>',
        '<Button>Close<span> without cancelling</span></Button>',
        '<Button>Close {name}</Button>',
        '<Go label="Close" to={finish} />',
      ]) expect(ruleIds(file, `const a = ${jsx};`)).toEqual([]);
    });
  });

  describe('staff-choices-are-switches', () => {
    const file = 'client/src/pages/admin/SamplePage.jsx';

    test('flags a checkbox or a radio circle on a staff screen, however its type is written', () => {
      for (const jsx of [
        '<input type="checkbox" checked={on} />',
        "<input type={'radio'} />",
        "<input type={many ? 'checkbox' : 'radio'} />",
        '<div role="checkbox" aria-checked={on} />',
      ]) expect(ruleIds(file, `const a = ${jsx};`)).toEqual(['staff-choices-are-switches']);
    });

    test('allows switches, other inputs and customer pages', () => {
      for (const jsx of ['<SwitchRow label="Taxable" checked={on} />', '<input type="date" />', '<input type={kind} />']) {
        expect(ruleIds(file, `const a = ${jsx};`)).toEqual([]);
      }
      expect(ruleIds('client/src/pages/MovingPage.jsx', 'const a = <input type="checkbox" />;')).toEqual([]);
    });
  });

  describe('no-direct-node-cron', () => {
    const file = 'server/services/sample-job.js';

    test('flags direct node-cron require, ESM import, dynamic import, and subpath imports', () => {
      expect(ruleIds(file, `const cron = require('node-cron');`)).toEqual(['no-direct-node-cron']);
      expect(ruleIds(file, `import cron from 'node-cron';`)).toEqual(['no-direct-node-cron']);
      expect(ruleIds(file, `async function load() { return import('node-cron'); }`)).toEqual(['no-direct-node-cron']);
      expect(ruleIds(file, `const tm = require('node-cron/src/time-matcher');`)).toEqual(['no-direct-node-cron']);
    });

    test('allows server/utils/scheduled-cron callers and allowlists scheduled-cron itself', () => {
      expect(ruleIds(file, `
        const cron = require('../utils/scheduled-cron');
        cron.schedule('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/utils/scheduled-cron.js', `
        const nodeCron = require('node-cron');
        module.exports = nodeCron;
      `)).toEqual([]);
    });
  });

  describe('no-virtual-mock-real-module', () => {
    const sampleTestPath = path.join(REPO_ROOT, 'server/tests/sample-virtual.test.js');

    test('flags inline { virtual: true } on real modules (packages, relative JS/JSX, quoted keys, doMock)', () => {
      const hits = checkVirtualMocksInSource(sampleTestPath, `
        jest.mock('@anthropic-ai/sdk', () => jest.fn(), { virtual: true });
        jest.mock('../utils/date-only', () => ({}), { virtual: true });
        jest.doMock('../utils/date-only', () => ({}), { 'virtual': true });
        jest.mock('../../client/src/pages/admin/SchedulePage', () => ({}), { virtual: true });
        jest.mock('../utils/date-only', { virtual: true });
      `);
      expect(hits.map((h) => h.spec)).toEqual([
        '@anthropic-ai/sdk',
        '../utils/date-only',
        '../utils/date-only',
        '../../client/src/pages/admin/SchedulePage',
        '../utils/date-only',
      ]);
    });

    test('fails closed on non-literal options, spreads, dynamic values, and dynamic calls when virtual appears', () => {
      const hits = checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        jest.doMock('../utils/date-only', () => ({}), options);
        jest.doMock('../utils/date-only', () => ({}), { ...options });
        jest.doMock('../utils/date-only', () => ({}), { virtual: flag });
        jest.doMock(...args);
        [{ virtual: true }].forEach((o) => jest.doMock('../utils/date-only', () => ({}), o));
      `);
      expect(hits).toHaveLength(5);
      expect(hits.every((h) => Boolean(h.reason))).toBe(true);

      const keywordFreeHits = checkVirtualMocksInSource(sampleTestPath, `
        const opts = { ['vir' + 'tual']: true };
        jest.doMock(...['../utils/date-only', () => ({}), opts]);
        jest[method]('../utils/date-only', () => ({}), opts);
      `);
      expect(keywordFreeHits).toHaveLength(2);
      expect(keywordFreeHits.every((h) => Boolean(h.reason))).toBe(true);
    });

    test('allows nonexistent { virtual: true }, inline { virtual: false }, and standard 2-arg factory mocks', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        jest.mock('./nonexistent-virtual-helper-xyz', () => ({}), { virtual: true });
        jest.doMock('openai', () => jest.fn(), { virtual: true });
        jest.mock('../utils/date-only', () => ({}), { virtual: false });
        jest.mock('../utils/date-only', () => ({}), undefined);
        jest.mock('../utils/date-only', () => ({}));
        jest.mock('../utils/date-only', factoryVar);
      `)).toEqual([]);
    });
  });

  describe('test-guard rules re-exported by check-domain-rules (rules 14–16)', () => {
    const sampleTestPath = path.join(REPO_ROOT, 'server/tests/sample-domain-rules-guard.test.js');

    test('exposes muted-test, feature-gates-mock, and source-char-slice checks', () => {
      expect(checkMutedTestsInSource(sampleTestPath, "test.only('x', () => {});")).toHaveLength(1);
      expect(checkFeatureGatesMockInSource(sampleTestPath, "jest.mock('../config/feature-gates', () => ({}));")).toHaveLength(1);
      expect(checkSourceCharSliceInSource(sampleTestPath, "const s = fs.readFileSync(p, 'utf8'); s.slice(0, 50);")).toHaveLength(1);
    });
  });

  describe('TypeScript scanning & AI fence rules (rules 17–18)', () => {
    test('scans .ts/.tsx files for runtime domain rules', () => {
      expect(ruleIds('server/services/typed-job.ts', `import cron from 'node-cron'; export const x: number = 1;`)).toEqual([
        'no-direct-node-cron',
      ]);
      expect(ruleIds('client/src/pages/Typed.tsx', `export const Page = (): JSX.Element => <h1>Waves Lawn &amp; Pest</h1>;`)).toEqual([
        'retired-company-name',
      ]);
    });

    test('blocks new cron.schedule calls and _internals exports above baseline', () => {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const emptyBase = { cronSchedules: {}, internalsExports: {} };
        const cronSrc = "const cron = require('../utils/scheduled-cron'); cron.schedule('0 8 * * *', () => {});";
        const intSrc = 'module.exports = { ok: 1, _internals: { secret: 2 } };';
        expect(checkCronSchedulesInSource('server/services/new.js', cronSrc)).toHaveLength(1);
        expect(checkInternalsExportInSource('server/services/new.js', intSrc)).toHaveLength(1);
        expect(reportAiFenceViolations('server/services/new.js', cronSrc, emptyBase)).toBe(1);
        expect(reportAiFenceViolations('server/services/new.js', intSrc, emptyBase)).toBe(1);
        expect(reportAiFenceViolations('server/services/new.js', cronSrc, { cronSchedules: { 'server/services/new.js': 1 }, internalsExports: {} })).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
