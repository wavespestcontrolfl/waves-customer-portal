const path = require('path');
const {
  checkSource,
  checkVirtualMocksInSource,
} = require('../../scripts/check-domain-rules');

const REPO_ROOT = path.join(__dirname, '../..');

function ruleIds(relPath, src) {
  return checkSource(relPath, src).map((h) => h.rule);
}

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

  describe('no-blind-anthropic-content-zero', () => {
    const file = 'server/services/sample-llm.js';

    test('flags direct content[0], content.at(0), content.shift(), and destructured content in raw SDK files', () => {
      expect(ruleIds(file, `
        async function run(client) {
          const resp = await client.messages.create({ model: 'x', messages: [] });
          return resp.content[0].text;
        }
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds(file, `
        async function run(client) {
          const resp = await client.messages.stream({ model: 'x', messages: [] }).finalMessage();
          return resp?.content?.[0]?.text || resp.content['0'].text;
        }
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds(file, `
        async function run(client) {
          const resp = await client.messages.create({ model: 'x', messages: [] });
          const first = resp.content.at(0);
          return first?.text;
        }
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds(file, `
        async function run(client) {
          const resp = await client.messages.create({ model: 'x', messages: [] });
          return resp.content.shift()?.text;
        }
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds(file, `
        async function run(client) {
          const resp = await client.messages.create({ model: 'x', messages: [] });
          const [first] = resp.content;
          return first?.text;
        }
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds(file, `
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return Object.entries({ response: raw })[0][1].content[0].text;
        }
      `)).toEqual(['no-blind-anthropic-content-zero']);
    });

    test('allows anthropicText, stripThinkingBlocks, createDeepMessage, non-Anthropic content[0], and llm helpers', () => {
      expect(ruleIds(file, `
        const { anthropicText } = require('./llm/call');
        async function run(client) {
          const resp = await client.messages.create({ model: 'x', messages: [] });
          return anthropicText(resp);
        }
      `)).toEqual([]);

      expect(ruleIds(file, `
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const resp = await client.messages.create({ model: 'x', messages: [] });
          return stripThinkingBlocks(resp).content[0]?.text || '';
        }
      `)).toEqual([]);

      expect(ruleIds(file, `
        async function run(client) {
          const resp = await createDeepMessage(client, { messages: [] });
          return resp.content[0]?.text || '';
        }
      `)).toEqual([]);

      expect(ruleIds(file, `
        function pickTitle(context) { return context.content[0]?.title; }
      `)).toEqual([]);

      expect(ruleIds('server/services/llm/call.js', `
        async function run(client) {
          const r = await client.messages.create({});
          return r.content[0].text;
        }
      `)).toEqual([]);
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
});
