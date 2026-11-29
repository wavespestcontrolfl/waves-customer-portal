/**
 * Unit tests for the promoted mechanical rules in scripts/check-domain-rules.js
 * (rules 9–14). Proves each rule catches real violations and allows valid
 * code paths without false positives.
 */
const path = require('path');
const {
  checkSource,
  checkVirtualMocksInSource,
} = require('../../scripts/check-domain-rules');

const ruleIds = (relPath, src) => checkSource(relPath, src).map((h) => h.rule);

describe('scripts/check-domain-rules.js promoted rules', () => {
  describe('no-client-server-timezone-import', () => {
    test('flags importing server datetime-et or server/utils into client/src', () => {
      expect(ruleIds('client/src/pages/Sample.jsx', `
        import { etDateString } from '../../../server/utils/datetime-et';
        export default function Sample() { return etDateString(new Date()); }
      `)).toEqual(['no-client-server-timezone-import']);

      expect(ruleIds('client/src/lib/helper.js', `
        const { dateOnlyString } = require('../../../server/utils/date-only');
        module.exports = dateOnlyString;
      `)).toEqual(['no-client-server-timezone-import']);
    });

    test('allows client/src/lib/timezone.js and ignores comments mentioning datetime-et', () => {
      expect(ruleIds('client/src/pages/Sample.jsx', `
        // Never import server/utils/datetime-et here — use lib/timezone instead.
        import { formatETDate } from '../lib/timezone';
        export default function Sample() { return formatETDate(new Date()); }
      `)).toEqual([]);
    });
  });

  describe('no-style-system-mixing', () => {
    test('flags files that import components/ui and declare or import the legacy D palette', () => {
      expect(ruleIds('client/src/pages/admin/Mixed.jsx', `
        import { Button } from '../../components/ui/button';
        const D = { bg: '#0b0c0e', text: '#fff' };
        export default function Mixed() { return <Button style={{ color: D.text }}>Go</Button>; }
      `)).toEqual(['no-style-system-mixing']);

      expect(ruleIds('client/src/pages/admin/MixedImport.jsx', `
        import { Card } from '../../components/ui/card';
        import { D } from './legacy-theme';
        export default function MixedImport() { return <Card style={{ color: D.text }} />; }
      `)).toEqual(['no-style-system-mixing']);

      expect(ruleIds('client/src/pages/admin/MixedFrozen.jsx', `
        import { Button } from '../../components/ui/button';
        const D = Object.freeze({ bg: '#0b0c0e' });
        export default function MixedFrozen() { return <Button style={{ background: D.bg }}>Go</Button>; }
      `)).toEqual(['no-style-system-mixing']);

      expect(ruleIds('client/src/components/schedule/MixedRelativeUi.jsx', `
        import { Button } from '../ui/Button';
        const D = { bg: '#0b0c0e' };
        export default function MixedRelativeUi() { return <Button style={{ background: D.bg }}>Go</Button>; }
      `)).toEqual(['no-style-system-mixing']);

      expect(ruleIds('client/src/components/schedule/MixedRelativeUiIndex.jsx', `
        import { Button } from '../ui';
        const D = { bg: '#0b0c0e' };
        export default function MixedRelativeUiIndex() { return <Button style={{ background: D.bg }}>Go</Button>; }
      `)).toEqual(['no-style-system-mixing']);

      expect(ruleIds('client/src/components/ui/MixedSiblingUi.jsx', `
        import { Button } from './Button';
        const D = { text: '#111' };
        export default function MixedSiblingUi() { return <Button style={{ color: D.text }}>Save</Button>; }
      `)).toEqual(['no-style-system-mixing']);
    });

    test('allows pure V2 components/ui files, pure legacy D files, and non-UI relative imports inside ui', () => {
      expect(ruleIds('client/src/pages/admin/PureV2.jsx', `
        import { Button } from '../../components/ui/button';
        export default function PureV2() { return <Button className="text-sm">Go</Button>; }
      `)).toEqual([]);

      expect(ruleIds('client/src/pages/admin/PureLegacy.jsx', `
        const D = { bg: '#0b0c0e' };
        export default function PureLegacy() { return <div style={{ background: D.bg }} />; }
      `)).toEqual([]);

      expect(ruleIds('client/src/components/ui/NonUiRelative.jsx', `
        import { helper } from '../../lib/helper';
        const D = { text: '#111' };
        export default function NonUiRelative() { return <div style={{ color: D.text }}>{helper()}</div>; }
      `)).toEqual([]);
    });
  });

  describe('retired-company-name', () => {
    test('flags retired company names in strings, templates, and JSX text', () => {
      expect(ruleIds('server/services/sample.js', `
        const prompt = "Welcome to Waves Pest Control & Lawn Care!";
        module.exports = prompt;
      `)).toEqual(['retired-company-name']);

      expect(ruleIds('client/src/pages/Sample.jsx', `
        export default function Sample() { return <h1>Waves Lawn &amp; Pest</h1>; }
      `)).toEqual(['retired-company-name']);

      expect(ruleIds('client/src/pages/WrappedHeading.jsx', `
        export default function WrappedHeading() {
          return (
            <h1>
              Waves Pest Control &amp;
              Lawn Care
            </h1>
          );
        }
      `)).toEqual(['retired-company-name']);

      expect(ruleIds('server/services/sample2.js', `
        const msg = \`Call Waves Lawn & Pest today\`;
        module.exports = msg;
      `)).toEqual(['retired-company-name']);
    });

    test('allows Waves Pest Control, explanatory comments, and allowlisted detector files', () => {
      expect(ruleIds('server/services/sample.js', `
        // Legacy mascot art says Waves Lawn & Pest; runtime copy uses Waves Pest Control.
        const name = 'Waves Pest Control';
        module.exports = name;
      `)).toEqual([]);

      expect(ruleIds('server/services/comms-lint.js', `
        const RETIRED = 'Waves Lawn & Pest';
        module.exports = RETIRED;
      `)).toEqual([]);
    });
  });

  describe('no-blind-anthropic-content-zero', () => {
    test('flags direct, destructured, helper, ledgerCall, IB, and stream.finalMessage() content[0].text reads', () => {
      expect(ruleIds('server/services/raw-llm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          return response.content[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructured-llm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const { content } = await client.messages.create({ model: 'x', messages: [] });
          return content[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/ledger-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client, ledgerCall) {
          const response = await ledgerCall('anthropic', 'routine', () => client.messages.create({ messages: [] }));
          return response.content[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/routes/ib-raw.js', `
        async function run(ledgerCall, createIbMessage) {
          const response = await ledgerCall('anthropic', 'ib', () => createIbMessage({ messages: [] }));
          return response.content[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/stream-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const stream = client.messages.stream({ messages: [] });
          const msg = await stream.finalMessage();
          return msg.content[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/hoisted-helper.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ messages: [] });
          return readLater(raw);
        }
        function readLater(resp) {
          return resp.content[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/split-first-block.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ messages: [] });
          const first = response.content[0];
          return first?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-destructured-content.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ messages: [] });
          const [first] = response.content;
          return first?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/shadowed-deep-param.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const deep = await createDeepMessage(client, { messages: [] });
          const raw = await client.messages.create({ messages: [] });
          return read(raw);
          function read(deep) { return deep.content[0]?.text || ''; }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/renamed-destructured-content.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const { content: blocks } = await client.messages.create({ messages: [] });
          return blocks[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/assigned-content-alias.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ messages: [] });
          const blocks = response.content;
          return blocks[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/logical-fallback-content.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ messages: [] });
          return (response.content || [])[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/try-block-assigned-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let response;
          try {
            response = await client.messages.create({ model: 'x', messages: [] });
          } catch (e) {
            throw e;
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);
    });

    test('allows normalized responses, Twilio calls, and unrelated req.body.content arrays', () => {
      expect(ruleIds('server/services/try-block-normalized-response.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          try {
            response = stripThinkingBlocks(response);
          } catch (e) {
            throw e;
          }
          return response.content[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual([]);
      expect(ruleIds('server/services/twilio-sender.js', `
        const twilio = require('twilio');
        async function sendSms(items) {
          const client = twilio('AC123', 'tok');
          await client.messages.create({ to: '+15550001111', from: '+15550002222', body: items.content[0]?.text || 'hi' });
        }
        module.exports = sendSms;
      `)).toEqual([]);

      expect(ruleIds('server/routes/mixed-req-body-content.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { anthropicText } = require('../services/llm/call');
        async function handler(req, client) {
          const raw = await client.messages.create({ messages: [] });
          return { itemId: req.body.content[0].id, reply: anthropicText(raw) };
        }
        module.exports = handler;
      `)).toEqual([]);

      expect(ruleIds('server/services/safe-renamed-deep.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        const { anthropicText } = require('./llm/call');
        async function run(client) {
          const { content: blocks } = await createDeepMessage(client, { messages: [] });
          const raw = await client.messages.create({ messages: [] });
          return (blocks[0]?.text || '') + anthropicText(raw);
        }
        module.exports = run;
      `)).toEqual([]);
      expect(ruleIds('server/services/safe-strip.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ messages: [] });
          const cleaned = stripThinkingBlocks(raw);
          return cleaned.content?.[0]?.text || stripThinkingBlocks(raw).content?.[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/mixed-deep-and-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        const { anthropicText } = require('./llm/call');
        async function run(client) {
          const deep = await createDeepMessage(client, { messages: [] });
          const raw = await client.messages.create({ messages: [] });
          return (deep.content?.[0]?.text || '') + anthropicText(raw);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/mixed-deep-and-raw-bug.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const deep = await createDeepMessage(client, { messages: [] });
          const raw = await client.messages.create({ messages: [] });
          return (deep.content?.[0]?.text || '') + (raw.content?.[0]?.text || '');
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/non-anthropic.js', `
        function pick(context) { return context.content[0]?.text || ''; }
        module.exports = pick;
      `)).toEqual([]);
    });

    test('merges raw-response origins across conditional, logical, try/catch, and loop paths', () => {
      // 1. Single-branch conditional normalization leaves false branch raw -> flagged.
      expect(ruleIds('server/services/cond-norm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, normalize) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          if (normalize) response = stripThinkingBlocks(response);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // 2. Normalizing in both branches cleans all paths -> passes.
      expect(ruleIds('server/services/both-branch-norm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, flag) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          if (flag) response = stripThinkingBlocks(response);
          else response = stripThinkingBlocks(response);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      // 3. Reading inside the normalized branch is clean -> passes.
      expect(ruleIds('server/services/in-branch-read.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, normalize) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          if (normalize) {
            response = stripThinkingBlocks(response);
            return response.content[0].text;
          }
          return '';
        }
        module.exports = run;
      `)).toEqual([]);

      // 4. Short-circuit logical normalization can skip -> flagged.
      expect(ruleIds('server/services/logical-norm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, normalize) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          normalize && (response = stripThinkingBlocks(response));
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // 5a. Swallowed catch after try normalization keeps raw path -> flagged.
      expect(ruleIds('server/services/try-swallow-norm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          try {
            response = stripThinkingBlocks(response);
          } catch (e) {
            console.warn(e);
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // 5b. Rethrowing catch guarantees try normalization ran -> passes.
      expect(ruleIds('server/services/try-rethrow-norm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          try {
            response = stripThinkingBlocks(response);
          } catch (e) {
            throw e;
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      // 6. Loop body normalization may execute zero times -> flagged.
      expect(ruleIds('server/services/loop-norm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, cond) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          while (cond) {
            response = stripThinkingBlocks(response);
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);
    });

    test('propagates ternary raw origins and isolates nested function definitions', () => {
      // Ternary picking a raw response on one branch -> flagged.
      expect(ruleIds('server/services/ternary-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, retry) {
          const response = retry ? await client.messages.create({ model: 'x', messages: [] }) : await createDeepMessage(client, {});
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Awaited ternary picking a raw response on one branch -> flagged.
      expect(ruleIds('server/services/awaited-ternary-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, retry) {
          const response = await (retry ? client.messages.create({ model: 'x', messages: [] }) : createDeepMessage(client, {}));
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Ternary picking a raw content array -> flagged.
      expect(ruleIds('server/services/ternary-content-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, flag) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const blocks = flag ? raw.content : safe.content;
          return blocks[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Ternary where both branches are normalized/safe -> passes.
      expect(ruleIds('server/services/ternary-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage, stripThinkingBlocks } = require('./llm/deep');
        async function run(client, retry) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const response = retry ? await createDeepMessage(client, {}) : stripThinkingBlocks(raw);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      // Uncalled nested function normalizing outer variable must not clear outer taint -> flagged.
      expect(ruleIds('server/services/nested-fn-normalizes.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          function normalizeLater() { response = stripThinkingBlocks(response); }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Nested callback reading an enclosing raw response still flags.
      expect(ruleIds('server/services/nested-fn-reads-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          return () => response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);
    });

    test('rechecks loop-carried origins, object-pattern assignments, and switch fallthrough exits', () => {
      // Loop-carried raw response flags the read on the second iteration.
      expect(ruleIds('server/services/loop-carried-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          let response = await createDeepMessage(client, {});
          for (let i = 0; i < 2; i++) {
            console.log(response.content[0].text);
            response = await client.messages.create({ model: 'x', messages: [] });
          }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // do..while always executes once before checking condition -> safe.
      expect(ruleIds('server/services/do-while-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, cond) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          do {
            response = stripThinkingBlocks(response);
          } while (cond);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      // do..while assigning raw response later in body flags second-iteration read.
      expect(ruleIds('server/services/do-while-carried-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, cond) {
          let response = await createDeepMessage(client, {});
          do {
            console.log(response.content[0].text);
            response = await client.messages.create({ model: 'x', messages: [] });
          } while (cond);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Object-pattern destructuring assignments propagate raw content and clear when safe.
      expect(ruleIds('server/services/obj-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let blocks;
          ({ content: blocks } = await client.messages.create({ model: 'x', messages: [] }));
          return blocks[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/obj-assign-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let blocks = raw.content;
          ({ content: blocks } = await createDeepMessage(client, {}));
          return blocks[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/obj-assign-array-pattern.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let first;
          ({ content: [first] } = await client.messages.create({ model: 'x', messages: [] }));
          return first;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Switch case falling through into normalizing default -> passes.
      expect(ruleIds('server/services/switch-fallthrough-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, flag) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          switch (flag) {
            case 'x':
              console.log('x');
            default:
              response = stripThinkingBlocks(response);
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      // Switch case with conditional break before normalizing default -> flagged.
      expect(ruleIds('server/services/switch-conditional-break.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, flag, early) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          switch (flag) {
            case 'x':
              if (early) break;
            default:
              response = stripThinkingBlocks(response);
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Exception path inside try preserves intermediate raw origin for empty catch.
      expect(ruleIds('server/services/try-intermediate-throw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage, stripThinkingBlocks } = require('./llm/deep');
        async function run(client, doSomething) {
          let response = await createDeepMessage(client, {});
          try {
            response = await client.messages.create({ model: 'x', messages: [] });
            await doSomething();
            response = stripThinkingBlocks(response);
          } catch (e) {}
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Same try block passes when catch returns cleanly.
      expect(ruleIds('server/services/try-intermediate-catch-return.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage, stripThinkingBlocks } = require('./llm/deep');
        async function run(client, doSomething) {
          let response = await createDeepMessage(client, {});
          try {
            response = await client.messages.create({ model: 'x', messages: [] });
            await doSomething();
            response = stripThinkingBlocks(response);
          } catch (e) {
            return null;
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      // Loop break/continue before normalization preserves raw origin after loop exit.
      expect(ruleIds('server/services/do-while-break-before-norm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, stop, cond) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          do {
            if (stop) break;
            response = stripThinkingBlocks(response);
          } while (cond);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/do-while-continue-before-norm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, stop, cond) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          do {
            if (stop) continue;
            response = stripThinkingBlocks(response);
          } while (cond);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/while-break-before-norm.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, cond, stop) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          while (cond) {
            if (stop) break;
            response = stripThinkingBlocks(response);
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/do-while-safe-break.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, stop, cond) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          do {
            response = stripThinkingBlocks(response);
            if (stop) break;
          } while (cond);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      // Lexical helper resolution isolates same-named helpers across enclosing functions.
      expect(ruleIds('server/services/helper-lexical-unsafe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { anthropicText } = require('./llm/call');
        async function run(client) {
          function read(resp) {
            return resp.content[0].text;
          }
          const response = await client.messages.create({ model: 'x', messages: [] });
          return read(response);
        }
        function other() {
          function read(resp) {
            return anthropicText(resp);
          }
          return read;
        }
        module.exports = { run, other };
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-lexical-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { anthropicText } = require('./llm/call');
        async function run(client) {
          function read(resp) {
            return anthropicText(resp);
          }
          const response = await client.messages.create({ model: 'x', messages: [] });
          return read(response);
        }
        function other() {
          function read(resp) {
            return resp.content[0].text;
          }
          return read;
        }
        module.exports = { run, other };
      `)).toEqual([]);

      expect(ruleIds('server/services/helper-lexical-hoisted.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          return read(response);
          function read(resp) {
            return resp.content[0].text;
          }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Reassigning a variable to its own .content preserves raw origin before write.
      expect(ruleIds('server/services/self-reassign-content.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          response = response.content;
          return response[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Pending break/continue exits through try..finally apply finalizer effects.
      expect(ruleIds('server/services/try-break-finally-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          let response = await createDeepMessage(client, {});
          do {
            try {
              break;
            } finally {
              response = await client.messages.create({ model: 'x', messages: [] });
            }
          } while (false);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/try-break-finally-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          do {
            try {
              break;
            } finally {
              response = stripThinkingBlocks(response);
            }
          } while (false);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/try-continue-finally-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, cond) {
          let response = await createDeepMessage(client, {});
          do {
            try {
              continue;
            } finally {
              response = await client.messages.create({ model: 'x', messages: [] });
            }
          } while (cond);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/try-continue-finally-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, cond) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          do {
            try {
              continue;
            } finally {
              response = stripThinkingBlocks(response);
            }
          } while (cond);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      // Multiline member chains pass the raw-response precheck and trigger the AST check.
      expect(ruleIds('server/services/multiline-sdk-call.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages
            .create({ model: 'x', messages: [] });
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Object and class methods run in isolated function state without terminating the caller.
      expect(ruleIds('server/services/object-method-isolation.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const helpers = {
            noop() {
              return 1;
            },
          };
          const response = await client.messages.create({ model: 'x', messages: [] });
          return [helpers, response.content[0].text];
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/class-method-isolation.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          class Helper {
            noop() {
              return 1;
            }
          }
          const response = await client.messages.create({ model: 'x', messages: [] });
          return [Helper, response.content[0].text];
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // var declarations bind in the enclosing function scope across blocks.
      expect(ruleIds('server/services/var-block-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          if (true) {
            var response = await client.messages.create({ model: 'x', messages: [] });
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/var-block-normalized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          var response = await client.messages.create({ model: 'x', messages: [] });
          {
            var response = stripThinkingBlocks(response);
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/var-block-bare-redecl.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          var response = await client.messages.create({ model: 'x', messages: [] });
          {
            var response;
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Class static initialization blocks propagate enclosing raw assignment and normalization.
      expect(ruleIds('server/services/static-block-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let response = await createDeepMessage(client, {});
          class Helper {
            static {
              response = raw;
            }
          }
          return [Helper, response.content[0].text];
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/static-block-normalized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          class Helper {
            static {
              response = stripThinkingBlocks(response);
            }
          }
          return [Helper, response.content[0].text];
        }
        module.exports = run;
      `)).toEqual([]);

      // Multi-iteration loop shift chains converge to a fixed point rather than stopping at 4 passes.
      expect(ruleIds('server/services/loop-five-step-shift.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          let a = await createDeepMessage(client, {});
          let b = await createDeepMessage(client, {});
          let c = await createDeepMessage(client, {});
          let d = await createDeepMessage(client, {});
          for (let i = 0; i < 10; i += 1) {
            console.log(a.content[0].text);
            a = b;
            b = c;
            c = d;
            d = await client.messages.create({ model: 'x', messages: [] });
          }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Deferred instance-field initializers stay isolated; static fields and computed keys run immediately.
      expect(ruleIds('server/services/instance-field-isolated.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          class Helper {
            field = (response = stripThinkingBlocks(response));
          }
          return [Helper, response.content[0].text];
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/static-field-normalized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          class Helper {
            static field = (response = stripThinkingBlocks(response));
          }
          return [Helper, response.content[0].text];
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/computed-field-key-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          class Helper {
            [response.content[0].text] = 1;
          }
          return Helper;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Promise .catch() and .finally() handlers preserve raw vs safe response origins.
      expect(ruleIds('server/services/promise-catch-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] }).catch((err) => {
            throw err;
          });
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/promise-finally-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const pending = client.messages.create({ model: 'x', messages: [] });
          const response = await pending.finally(() => {});
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/promise-catch-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const response = await createDeepMessage(client, {}).catch((err) => {
            throw err;
          });
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      // Zero-arg local helpers reanalyze captured enclosing raw response origins at call time.
      expect(ruleIds('server/services/captured-helper-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let response;
          function read() {
            return response.content[0].text;
          }
          response = await client.messages.create({ model: 'x', messages: [] });
          return read();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/captured-helper-shadow-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, flag) {
          const response = await createDeepMessage(client, {});
          function read() {
            return response.content[0].text;
          }
          if (flag) {
            const response = await client.messages.create({ model: 'x', messages: [] });
            console.log(response.id);
            return read();
          }
          return null;
        }
        module.exports = run;
      `)).toEqual([]);

      // Dependency-injected streams preserve raw origin through finalMessage() without an SDK import.
      expect(ruleIds('server/services/injected-stream-final-message.js', `
        async function run(client) {
          const stream = client.messages.stream({ model: 'x', messages: [] });
          const response = await stream.finalMessage();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/injected-stream-chained-final-message.js', `
        async function run(client) {
          const response = await client.messages.stream({ model: 'x', messages: [] }).finalMessage();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      // Destructured helper parameters propagate raw content origins and flag nested destructuring.
      expect(ruleIds('server/services/destructured-helper-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          function read({ content }) {
            return content[0].text;
          }
          const response = await client.messages.create({ model: 'x', messages: [] });
          return read(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructured-helper-renamed-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          function read({ content: blocks } = {}) {
            return blocks[0].text;
          }
          const response = await client.messages.create({ model: 'x', messages: [] });
          return read(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructured-helper-array-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          function read({ content: [first] }) {
            return first.text;
          }
          const response = await client.messages.create({ model: 'x', messages: [] });
          return read(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructured-helper-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          function read({ content }) {
            return content[0].text;
          }
          const response = await createDeepMessage(client, {});
          return read(response);
        }
        module.exports = run;
      `)).toEqual([]);

      // Promise .then() success callbacks receive the tracked receiver origin.
      expect(ruleIds('server/services/promise-then-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        function run(client) {
          return client.messages.create({ model: 'x', messages: [] }).then((response) => response.content[0].text);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/promise-then-destructured-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        function run(client) {
          return client.messages.create({ model: 'x', messages: [] }).then(({ content }) => content[0].text);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/promise-then-helper-ref.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        function run(client) {
          function read(response) {
            return response.content[0].text;
          }
          return client.messages.create({ model: 'x', messages: [] }).then(read);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/promise-then-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        function run(client) {
          return createDeepMessage(client, {}).then((response) => response.content[0].text);
        }
        module.exports = run;
      `)).toEqual([]);

      // Invoked local helpers propagate captured-binding updates (both raw and normalized) to caller.
      expect(ruleIds('server/services/helper-effect-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          let response = await createDeepMessage(client, {});
          async function load() {
            response = await client.messages.create({ model: 'x', messages: [] });
          }
          await load();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-effect-normalize-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          function normalize() {
            response = stripThinkingBlocks(response);
          }
          normalize();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/helper-effect-early-return-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, early) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          function maybeNormalize() {
            if (early) return;
            response = stripThinkingBlocks(response);
          }
          maybeNormalize();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);
    });

    test('distinguishes unawaited async helper effects from awaited ones and propagates helper return origins', () => {
      expect(ruleIds('server/services/unawaited-async-helper.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          async function normalizeLater() {
            await Promise.resolve();
            response = stripThinkingBlocks(response);
          }
          normalizeLater();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/awaited-async-helper.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          async function normalizeLater() {
            await Promise.resolve();
            response = stripThinkingBlocks(response);
          }
          await normalizeLater();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/helper-return-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          async function load() {
            return client.messages.create({ model: 'x', messages: [] });
          }
          const response = await load();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-arrow-return-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        function run(client) {
          const load = () => client.messages.create({ model: 'x', messages: [] });
          return load().content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-return-sanitized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          async function loadSafe() {
            const raw = await client.messages.create({ model: 'x', messages: [] });
            return stripThinkingBlocks(raw);
          }
          const response = await loadSafe();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);
    });

    test('tracks returned origins through .then() callbacks, helper parameter defaults, and branch-merged helper bindings', () => {
      expect(ruleIds('server/services/then-passthrough-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] }).then(r => r);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/then-chained-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        function run(client) {
          return client.messages.create({ model: 'x', messages: [] }).then(r => r).then(x => x.content[0].text);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/then-null-passthrough.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] }).then(null, err => { throw err; });
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/then-sanitized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] }).then(r => stripThinkingBlocks(r));
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/then-named-helper.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          function identity(r) { return r; }
          const response = await client.messages.create({ model: 'x', messages: [] }).then(identity);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-default-param-omitted.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function read(r = response) { return r.content[0].text; }
          return read();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-default-param-undefined.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function read(r = response) { return r.content[0].text; }
          return read(undefined);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-default-param-explicit-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function read(r = response) { return r.content[0].text; }
          return read(stripThinkingBlocks(response));
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/helper-branch-merge-unsafe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { anthropicText } = require('./llm/deep');
        async function run(client, flag) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          let read;
          if (flag) read = r => anthropicText(r);
          else read = r => r.content[0].text;
          return read(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-branch-merge-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { anthropicText, stripThinkingBlocks } = require('./llm/deep');
        async function run(client, flag) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          let read;
          if (flag) read = r => anthropicText(r);
          else read = r => stripThinkingBlocks(r).content[0].text;
          return read(response);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/catch-recovery-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const response = await createDeepMessage({}).catch(() => client.messages.create({ model: 'x', messages: [] }));
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/catch-recovery-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage, stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const response = await createDeepMessage({}).catch(async () => stripThinkingBlocks(await client.messages.create({ model: 'x', messages: [] })));
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/then-second-arg-recovery-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const response = await createDeepMessage({}).then(r => r, () => client.messages.create({ model: 'x', messages: [] }));
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-alias-var.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          const read = r => r.content[0].text;
          const alias = read;
          return alias(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-alias-assign.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          const read = r => r.content[0].text;
          let fn;
          fn = read;
          return fn(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-callback-arg-unsafe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function apply(read, r) { return read(r); }
          return apply(r => r.content[0].text, response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-callback-arg-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { anthropicText } = require('./llm/deep');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function apply(read, r) { return read(r); }
          return apply(r => anthropicText(r), response);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/generator-helper-deferred.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          function* normalize() {
            response = stripThinkingBlocks(response);
            yield 1;
          }
          normalize();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/optional-call-helper.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          const read = r => r.content[0].text;
          return read?.(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/optional-call-short-circuit.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, maybeNormalize) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          function normalize() { response = stripThinkingBlocks(response); }
          (maybeNormalize ? normalize : null)?.();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/switch-case-fallthrough.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client, code) {
          switch (code) {
            case 0:
              const response = await client.messages.create({ model: 'x', messages: [] });
            case 1:
              return response.content[0].text;
            default:
              return null;
          }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/chained-assignment-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let raw;
          const response = (raw = await client.messages.create({ model: 'x', messages: [] }));
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/chained-assignment-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let raw;
          const response = (raw = stripThinkingBlocks(await client.messages.create({ model: 'x', messages: [] })));
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/alias-preserves-lexical-env.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          let response;
          function read() { return response.content[0].text; }
          response = await client.messages.create({ model: 'x', messages: [] });
          {
            const response = createDeepMessage({});
            const alias = read;
            return alias();
          }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/awaited-then-binding-effect.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          let response = createDeepMessage({});
          await Promise.resolve().then(async () => {
            response = await client.messages.create({ model: 'x', messages: [] });
          });
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/catch-skipped-normalization.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          await Promise.resolve().catch(() => {
            response = stripThinkingBlocks(response);
          });
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-rest-retains-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const { usage, ...response } = raw;
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-rest-assign-retains-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let response;
          ({ usage: _, ...response } = raw);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-rest-excludes-content.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const { content: _c, ...meta } = raw;
          return meta.content?.[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/object-rest-sanitized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const clean = stripThinkingBlocks(await client.messages.create({ model: 'x', messages: [] }));
          const { usage, ...response } = clean;
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/computed-prop-anthropic.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages['create']({ model: 'x', messages: [] });
          return response['content']['0'].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-spread-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const response = { ...raw };
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-literal-content-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const response = { content: raw.content };
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const response = Object.assign({}, raw);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-spread-sanitized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const response = { ...stripThinkingBlocks(raw) };
          const overridden = { ...raw, content: stripThinkingBlocks(raw).content };
          return response.content[0].text + overridden.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/arg-snapshot-before-mutation.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks, anthropicText } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          let fn = r => r.content[0].text;
          function read(r, ignored) { return r.content[0].text; }
          read(response, response = stripThinkingBlocks(response));
          fn(await client.messages.create({ model: 'x', messages: [] }), fn = r => anthropicText(r));
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero', 'no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-spread-raw-content.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const content = [...raw.content];
          return content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-shallow-copies-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const a = raw.content.slice();
          const b = Array.from(raw.content);
          const first = a[0].text;
          const second = b[0].text;
          return first + second;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero', 'no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-spread-sanitized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const clean = [...stripThinkingBlocks(raw).content];
          const prepended = [{ type: 'text', text: 'ok' }, ...raw.content];
          return clean[0].text + prepended[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/iife-unsafe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          return (r => r.content[0].text)(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/iife-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { anthropicText } = require('./llm/deep');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          return (r => anthropicText(r))(response);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/iife-ternary-unsafe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { anthropicText } = require('./llm/deep');
        async function run(client, flag) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          return (flag ? (r => anthropicText(r)) : (r => r.content[0].text))(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/prop-assign-content-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const response = {};
          response.content = raw.content;
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/prop-assign-content-sanitized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          response.content = stripThinkingBlocks(response).content;
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/rest-param-array-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function read(...[r]) { return r.content[0].text; }
          return read(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/rest-param-array-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function read(...[r]) { return r.content[0].text; }
          return read(stripThinkingBlocks(response));
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/rest-param-args-index-and-destruct.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function readIdx(...args) { return args[0].content[0].text; }
          function readDestruct(...args) { const [r] = args; return r.content[0].text; }
          readIdx(response);
          readDestruct(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero', 'no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/spread-args-helper.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function read(r) { return r.content[0].text; }
          read(...[response]);
          read(...[stripThinkingBlocks(response)]);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/spread-args-forwarder.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const response = await client.messages.create({ model: 'x', messages: [] });
          function read(r) { return r.content[0].text; }
          function wrap(...args) { return read(...args); }
          return wrap(response);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-assign-mutation-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const response = {};
          Object.assign(response, raw);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-assign-mutation-overridden.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const response = {};
          Object.assign(response, raw, { content: stripThinkingBlocks(raw).content });
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/for-of-array-literal-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          for (const response of [raw]) {
            console.log(response.content[0].text);
          }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/for-of-named-list-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const list = [raw];
          let response;
          for (response of list) {
            console.log(response.content[0].text);
          }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/for-of-sanitized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          for (const response of [stripThinkingBlocks(raw)]) {
            console.log(response.content[0].text);
          }
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/indirect-call-and-apply-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r) { return r.content[0].text; }
          read.call(null, raw);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/indirect-apply-array-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r) { return r.content[0].text; }
          read.apply(null, [raw]);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/indirect-apply-named-args-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r) { return r.content[0].text; }
          const args = [raw];
          read.apply(null, args);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/indirect-call-and-apply-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r) { return r.content[0].text; }
          const a = read.call(null, stripThinkingBlocks(raw));
          const b = read.apply(null, [stripThinkingBlocks(raw)]);
          return a + b;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/factory-return-reader-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function makeReader() { return (r) => r.content[0].text; }
          const read = makeReader();
          return read(raw);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/factory-closure-param-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function makeReader(r) { return () => r.content[0].text; }
          return makeReader(raw)();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/factory-closure-param-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function makeReader(r) { return () => r.content[0].text; }
          return makeReader(stripThinkingBlocks(raw))();
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/factory-closure-outer-mutation-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let res;
          function makeReader() { return () => res.content[0].text; }
          const read = makeReader();
          res = await client.messages.create({ model: 'x', messages: [] });
          return read();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/for-of-self-spreading-loop-converges.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let list = [];
          for (let i = 0; i < 3; i++) {
            list = [...list, raw];
          }
          for (const r of list) console.log(r.content[0].text);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-assign-element-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let response;
          [response] = [raw];
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-assign-element-sanitized.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let response = raw;
          [response] = [stripThinkingBlocks(raw)];
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-assign-swap-preserves-origin.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let a = raw;
          let b = await createDeepMessage(client, {});
          [a, b] = [b, a];
          return b.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/switch-case-test-break-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let response = await createDeepMessage({});
          switch (0) {
            case (response = raw, 0):
              break;
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/switch-case-test-subsequent-case-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let response = await createDeepMessage({});
          switch (1) {
            case (response = raw, 0):
              break;
            case 1:
              return response.content[0].text;
          }
          return '';
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/switch-case-test-sanitizes.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          switch (0) {
            case (response = stripThinkingBlocks(response), 0):
              break;
            default:
              break;
          }
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/for-of-zero-iter-preserves-pre-loop.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let response = await client.messages.create({ model: 'x', messages: [] });
          for (response of []) {}
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructure-default-object-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const { response = raw } = {};
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructure-default-array-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const [response = raw] = [];
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructure-assign-default-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let response;
          ({ response = raw } = {});
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructure-default-safe-keeps-raw-elem.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const [response = stripThinkingBlocks(raw)] = [raw];
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructure-default-safe-only.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const { response = stripThinkingBlocks(raw) } = {};
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/loop-closure-wrapper-converges.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        function wrap(fn) { return () => fn(); }
        async function run(client) {
          if (false) await client.messages.create({ model: 'x', messages: [] });
          let f = () => {};
          for (let i = 0; i < 3; i++) f = wrap(f);
          return f();
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/loop-closure-wrapper-preserves-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        function wrap(fn) { return () => fn(); }
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let f = () => raw.content[0].text;
          for (let i = 0; i < 3; i++) f = wrap(f);
          return f();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/branch-array-positional-merge-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, flag, fallback) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = flag ? [stripThinkingBlocks(raw)] : [raw];
          const first = responses[0];
          const fromOrList = fallback || [raw];
          const fromOr = fromOrList[0];
          const a = first.content[0].text;
          const b = fromOr.content[0].text;
          return a + b;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero', 'no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-tail-beyond-cap-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [null, null, null, null, null, null, null, null, raw];
          const response = responses[8];
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-tail-destructure-beyond-cap-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [null, null, null, null, null, null, null, null, raw];
          const [, , , , , , , , response] = responses;
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-exact-cap-oob-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [null, null, null, null, null, null, null, raw];
          const extra = responses[8];
          return extra?.content?.[0]?.text || '';
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/helper-param-indexed-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(responses) { return responses[0].content[0].text; }
          return read([raw]);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-param-indexed-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(responses) { return responses[0].content[0].text; }
          return read([stripThinkingBlocks(raw)]);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-element-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [await createDeepMessage(client, {})];
          responses[0] = raw;
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-element-assign-clears-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw];
          responses[0] = stripThinkingBlocks(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-element-assign-beyond-cap-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [];
          responses[8] = raw;
          return responses[8].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-returns-array-assigned-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function wrap(r) { return [r]; }
          const responses = wrap(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-returns-array-inline-index-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function wrap(r) { return [r]; }
          return wrap(raw)[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-returns-array-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function wrap(r) { return [stripThinkingBlocks(r)]; }
          const responses = wrap(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/logical-assign-array-nullish-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let responses;
          responses ??= [raw];
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/logical-assign-array-or-retains-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let responses = [raw];
          responses ||= [stripThinkingBlocks(raw)];
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/logical-assign-array-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let responses;
          responses ??= [stripThinkingBlocks(raw)];
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-element-snapshot-before-mutation-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          let raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw, raw = await createDeepMessage(client, {})];
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-element-snapshot-second-slot-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          let raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw, raw = await createDeepMessage(client, {})];
          return responses[1].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/promise-all-destructure-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const [response] = await Promise.all([client.messages.create({ model: 'x', messages: [] })]);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/promise-all-mixed-slots-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const [a, b] = await Promise.all([createDeepMessage(client, {}), client.messages.create({ model: 'x', messages: [] })]);
          return a.content[0].text + b.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/promise-all-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const [response] = await Promise.all([createDeepMessage(client, {})]);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/promise-all-then-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          return Promise.all([client.messages.create({ model: 'x', messages: [] })]).then(([r]) => r.content[0].text);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/push-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [];
          responses.push(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/push-after-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [await createDeepMessage(client, {})];
          responses.push(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/push-after-safe-read-1.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [await createDeepMessage(client, {})];
          responses.push(raw);
          return responses[1].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/push-safe-only.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [];
          responses.push(stripThinkingBlocks(raw));
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/default-param-uninit-let.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(response = raw) {
            return response.content[0].text;
          }
          let value;
          return read(value);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/default-param-safe-var.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const value = await createDeepMessage(client, {});
          function read(response = raw) {
            return response.content[0].text;
          }
          return read(value);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/default-param-nested-uninit.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function inner(response = raw) {
            return response.content[0].text;
          }
          function outer(x) {
            return inner(x);
          }
          let value;
          return outer(value);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/push-branch-length-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client, flag) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = flag ? [] : [stripThinkingBlocks(raw)];
          responses.push(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/push-if-branch-length-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client, flag) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [];
          if (flag) responses.push(stripThinkingBlocks(raw));
          responses.push(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/mixed-resp-content-var.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const content = raw.content || raw;
          return content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/mixed-resp-content-helper.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(val) {
            return val[0].text;
          }
          return read(raw.content || raw);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/mixed-resp-content-helper-prop.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(val) {
            return val.content[0].text;
          }
          return read(raw.content || raw);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/bound-local-helper-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r) {
            return r.content[0].text;
          }
          const bound = read.bind(null, raw);
          return bound();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/bound-local-helper-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r) {
            return r.content[0].text;
          }
          const bound = read.bind(null, stripThinkingBlocks(raw));
          return bound();
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/nested-array-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [[raw]];
          return responses[0][0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/nested-array-destructure-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const [[first]] = [[raw]];
          return first.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/nested-array-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [[stripThinkingBlocks(raw)]];
          return responses[0][0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/finally-override-return-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function get() {
            try {
              return raw;
            } finally {
              return stripThinkingBlocks(raw);
            }
          }
          const response = get();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/finally-conditional-override-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client, flag) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function get(f) {
            try {
              return raw;
            } finally {
              if (f) return stripThinkingBlocks(raw);
            }
          }
          const response = get(flag);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/strip-thinking-in-place-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          stripThinkingBlocks(raw);
          return raw.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/strip-thinking-array-elem-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw];
          stripThinkingBlocks(responses[0]);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/strip-thinking-stale-content-alias-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const blocks = raw.content;
          stripThinkingBlocks(raw);
          return blocks[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-map-callback-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return [raw].map((response) => response.content[0].text);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-foreach-callback-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          [raw].forEach((response) => response.content[0].text);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-map-passthrough-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const mapped = [raw].map((r) => r);
          return mapped[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-filter-find-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const found = [raw].filter(Boolean).find(Boolean);
          return found.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-map-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          return [await createDeepMessage(client, {})].map((response) => response.content[0].text);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/helper-context-isolated-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function pass(r) { return r; }
          function wrap(r) { return pass(r); }
          const first = wrap(raw);
          const safe = wrap(await createDeepMessage(client, {}));
          return [first, safe.content[0].text];
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/reduce-empty-init-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const response = [].reduce((acc) => acc, raw);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/reduce-single-elem-no-init-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const response = [raw].reduce(() => safe);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/reduce-nonempty-overrides-raw-init-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const response = [safe].reduce(() => safe, raw);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/reduce-maybe-empty-init-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, flag) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const response = (flag ? [] : [safe]).reduce(() => safe, raw);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/loop-recursive-bind-converges.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let f = () => {};
          for (let i = 0; i < 3; i += 1) f = f.bind(null, f);
          if (false) await client.messages.create({ model: 'x', messages: [] });
          return f;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/then-undef-var-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const cb = undefined;
          const response = await client.messages.create({ model: 'x', messages: [] }).then(cb);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/then-conditional-and-normalizer-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client, enabled) {
          const cb = enabled && ((r) => stripThinkingBlocks(r));
          const response = await client.messages.create({ model: 'x', messages: [] }).then(cb);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/then-definite-normalizer-var-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/call');
        async function run(client) {
          const cb = (r) => stripThinkingBlocks(r);
          const response = await client.messages.create({ model: 'x', messages: [] }).then(cb);
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/reduce-feeds-return-into-next-acc-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return [null, null].reduce((acc) => {
            if (acc) return acc.content[0].text;
            return raw;
          }, null);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/reduce-single-elem-with-init-no-second-iter-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return [raw].reduce((acc, item) => {
            if (acc) return acc.content[0].text;
            return item;
          }, null);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/then-arg-eval-order-mutation-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let cb = (r) => r;
          const response = await client.messages.create({ model: 'x', messages: [] }).then(cb, cb = () => {});
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/then-arg-eval-order-noncallable-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          let cb = null;
          const response = await client.messages.create({ model: 'x', messages: [] }).then(cb, cb = () => {});
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/dynamic-array-index-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client, index) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw];
          return responses[index].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/dynamic-array-index-write-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, idx) {
          const safe = await createDeepMessage(client, {});
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [safe];
          responses[idx] = raw;
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/dynamic-array-index-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, index) {
          const safe = await createDeepMessage(client, {});
          const responses = [safe];
          return responses[index].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-alias-push-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [];
          const alias = responses;
          alias.push(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-alias-elem-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [];
          const alias = responses;
          alias[0] = raw;
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-alias-reassigned-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const safe = await createDeepMessage(client, {});
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [safe];
          let alias = responses;
          alias = [];
          alias.push(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-spread-copy-not-alias-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const safe = await createDeepMessage(client, {});
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [safe];
          const copy = [...responses];
          copy.push(raw);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-push-arg-reassigns-receiver-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [];
          let alias = responses;
          alias.push(raw, alias = []);
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/bind-arg-reassigns-target-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let read = (r) => r.content[0].text;
          const bound = read.bind(null, raw, read = () => {});
          bound();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/bind-nested-callable-preserves-bound-args-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r) { return r.content[0].text; }
          const readRaw = read.bind(null, raw);
          function invoke(fn) { return fn(); }
          const wrapped = invoke.bind(null, readRaw);
          wrapped();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-slice-copy-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw];
          const copied = responses.slice();
          return copied[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-slice-offset-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const safe = await createDeepMessage(client, {});
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [safe, raw];
          return responses.slice(1)[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-slice-offset-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const responses = [raw, safe];
          return responses.slice(1)[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-concat-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const safe = await createDeepMessage(client, {});
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const copied = [safe].concat([raw]);
          return copied[1].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-concat-element-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const copied = [].concat(raw);
          return copied[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-from-copy-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw];
          const copied = Array.from(responses);
          return copied[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-from-mapper-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const responses = [raw];
          const copied = Array.from(responses, () => safe);
          return copied[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-from-arraylike-mapper-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return Array.from({ length: 1 }, () => raw)[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-from-arraylike-zero-len-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const arr = Array.from({ length: 0 }, () => raw);
          return arr[0]?.content?.[0]?.text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-concat-branch-len-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, flag) {
          const safe = await createDeepMessage(client, {});
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = flag ? [] : [safe];
          const copied = responses.concat([raw]);
          return copied[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-spread-branch-len-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, flag) {
          const safe = await createDeepMessage(client, {});
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = flag ? [] : [safe];
          const copied = [...responses, raw];
          return copied[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-map-unknown-array-returns-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client, items) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return items.map(() => raw)[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/iter-arg-reassigns-receiver-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          let items = [raw];
          let out = '';
          items.forEach(((items = []), (r) => { out = r.content[0].text; }));
          return out;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/strip-thinking-later-arg-reassigns-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          let resp = await client.messages.create({ model: 'x', messages: [] });
          const raw2 = await client.messages.create({ model: 'x', messages: [] });
          stripThinkingBlocks(resp, (resp = raw2));
          return resp.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/strip-thinking-control-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const resp = await client.messages.create({ model: 'x', messages: [] });
          stripThinkingBlocks(resp);
          return resp.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/object-prop-response-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = { res: raw };
          return box.res.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-prop-destructure-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = { res: raw };
          const { res } = box;
          return res.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-prop-overwrite-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const box = { res: raw };
          box.res = safe;
          return box.res.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/object-prop-helper-param-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(box) {
            return box.res.content[0].text;
          }
          return read({ res: raw });
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-nested-default-obj-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read({ r = raw }) {
            return r.content[0].text;
          }
          return read({});
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-nested-default-obj-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          function read({ r = raw }) {
            return r.content[0].text;
          }
          return read({ r: safe });
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/helper-nested-default-arr-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read([r = raw]) {
            return r.content[0].text;
          }
          return read([]);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-spread-clean-overwrite-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const clean = { response: safe };
          const merged = { ...{ response: raw }, ...clean };
          return merged.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/object-assign-clean-overwrite-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const clean = { response: safe };
          const merged = Object.assign({}, { response: raw }, clean);
          return merged.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/object-spread-conditional-clean-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, flag) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          let patch = {};
          if (flag) patch = { response: safe };
          const merged = { ...{ response: raw }, ...patch };
          return merged.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/raw-content-array-at-zero-direct.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return raw.content.at(0).text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/raw-content-array-at-zero-alias.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const content = raw.content;
          return content.at(0).text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/raw-content-array-at-zero-optional.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return raw.content?.at(0)?.text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/raw-content-array-at-zero-omitted-arg.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return raw.content.at().text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/helper-spread-clean-overwrite-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          function wrap(rawBox, patch) {
            return { ...rawBox, ...patch };
          }
          return wrap({ response: raw }, { response: safe }).response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/raw-content-array-at-safe-index1.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          return [raw.content.at(1)?.text, safe.content.at(0)?.text];
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-at-zero-element-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          return [raw].at(0).content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-alias-prop-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {};
          const alias = box;
          alias.response = raw;
          return box.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-alias-object-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {};
          const alias = box;
          Object.assign(alias, { response: raw });
          return box.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-alias-helper-prop-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {};
          function set(o) {
            o.response = raw;
          }
          set(box);
          return box.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-alias-prop-overwrite-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const box = { response: raw };
          const alias = box;
          alias.response = safe;
          return box.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/destructure-decl-default-defined-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const { r = raw } = { r: safe };
          return r.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/destructure-array-default-defined-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const [r = raw] = [safe];
          return r.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/destructure-array-hole-default-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const [r = raw] = [,];
          return r.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/destructure-assign-default-defined-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          let r;
          ({ r = raw } = { r: safe });
          return r.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/object-method-shorthand-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {
            read(r) {
              return r.content[0].text;
            },
          };
          return box.read(raw);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-method-shorthand-destructured-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {
            read(r) {
              return r.content[0].text;
            },
          };
          const { read } = box;
          return read(raw);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-method-shorthand-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {
            read(r) {
              return r.content[0].text;
            },
          };
          return box.read(stripThinkingBlocks(raw));
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/nested-object-prop-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = { inner: {} };
          box.inner.response = raw;
          return box.inner.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/nested-object-prop-assign-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = { inner: {} };
          box.inner.response = raw;
          box.inner.response = stripThinkingBlocks(raw);
          return box.inner.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-element-prop-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const boxes = [{}];
          boxes[0].response = raw;
          return boxes[0].response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/empty-arg-spread-identifier-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const args = [];
          function read(r) {
            return r.content[0].text;
          }
          return read(...args, raw);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/unknown-arg-spread-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client, args) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r) {
            return r.content[0].text;
          }
          return read(...args, raw);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/unknown-arg-spread-after-safe-param.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, unknownArgs) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(a) {
            return a.content[0].text;
          }
          return read(stripThinkingBlocks(raw), ...unknownArgs, raw);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/for-of-loop-element-rebind-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [null, null];
          for (const response of responses) {
            if (response) console.log(response.content[0].text);
            responses[1] = raw;
          }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/for-of-loop-element-rebind-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [null, null];
          for (const response of responses) {
            if (response) console.log(response.content[0].text);
            responses[1] = stripThinkingBlocks(raw);
          }
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/recursive-helper-arg-shift-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r, next) {
            if (next) return read(next, null);
            return r.content[0].text;
          }
          return read(null, raw);
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/recursive-helper-return-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function unwrap(r, next) {
            if (next) return unwrap(next, null);
            return r;
          }
          const res = unwrap(null, raw);
          return res.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/recursive-helper-normalized-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read(r, next) {
            if (next) return read(stripThinkingBlocks(next), null);
            return r.content[0].text;
          }
          return read(stripThinkingBlocks(raw), raw);
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/method-this-receiver-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {
            response: raw,
            read() {
              return this.response.content[0].text;
            },
          };
          return box.read();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/method-this-receiver-arrow-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {
            response: raw,
            read() {
              const fn = () => this.response.content[0].text;
              return fn();
            },
          };
          return box.read();
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/method-this-call-and-bind-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function read() {
            return this.response.content[0].text;
          }
          const bound = read.bind({ response: raw });
          return [read.call({ response: raw }), bound()];
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/method-this-receiver-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {
            response: stripThinkingBlocks(raw),
            read() {
              return this.response.content[0].text;
            },
          };
          return box.read();
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/method-this-mutation-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {
            set(r) {
              this.response = r;
            },
          };
          box.set(raw);
          return box.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-pop-return-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw];
          const response = responses.pop();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-shift-return-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw];
          const response = responses.shift();
          return response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-pop-shift-receiver-clean-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const poppedList = [safe, raw];
          poppedList.pop();
          const shiftedList = [raw, safe];
          shiftedList.shift();
          return [poppedList[0].content[0].text, shiftedList[0].content[0].text];
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-shift-exposes-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const responses = [safe, raw];
          responses.shift();
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-while-shift-drain-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const responses = [safe, raw];
          while (responses.length) {
            const r = responses.shift();
            if (r) console.log(r.content[0].text);
          }
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-reverse-in-place-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [null, raw];
          responses.reverse();
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-reverse-return-and-alias-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [null, raw];
          const alias = responses;
          const rev = alias.reverse();
          return [responses[0].content[0].text, rev[0].content[0].text];
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-reverse-safe-index.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const responses = [raw, safe];
          responses.reverse();
          return responses[0].content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/array-to-reversed-sort-unshift-splice-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const rev = [null, raw].toReversed();
          const sorted = [safe, raw].slice();
          sorted.sort();
          const unshifted = [safe];
          unshifted.unshift(raw);
          const spliced = [safe, raw];
          const [removed] = spliced.splice(1, 1);
          return [
            rev[0].content[0].text,
            sorted[0].content[0].text,
            unshifted[0].content[0].text,
            removed.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/array-zero-arg-splice-and-to-spliced-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const a = [raw];
          a.splice();
          const b = a.toSpliced();
          return [
            a[0].content[0].text,
            b[0].content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/array-transform-arg-reassigns-receiver-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          let a = [raw];
          const b = a.splice(0, 1, (a = []));
          let c = [safe];
          c.splice(0, 1, (c = [raw]));
          let d = [raw];
          const e = d.pop((d = []));
          return [
            b[0].content[0].text,
            c[0].content[0].text,
            e.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/nested-array-push-and-assign-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const boxPush = { responses: [] };
          boxPush.responses.push(raw);
          const boxAssign = { responses: [] };
          boxAssign.responses[0] = raw;
          return [
            boxPush.responses[0].content[0].text,
            boxAssign.responses[0].content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/array-like-numeric-key-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const obj = { 0: raw };
          return [
            Array.from({ 0: raw, length: 1 })[0].content[0].text,
            obj[0].content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/strip-thinking-named-obj-prop-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = { response: raw, inner: { response: raw } };
          stripThinkingBlocks(box.response);
          stripThinkingBlocks(box.inner.response);
          return [
            box.response.content[0].text,
            box.inner.response.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/strip-thinking-non-exact-obj-prop-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage, stripThinkingBlocks } = require('./llm/deep');
        async function run(client, cond) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const boxA = { response: raw };
          const boxB = { response: safe };
          const chosen = cond ? boxA : boxB;
          stripThinkingBlocks(chosen.response);
          return boxA.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/object-freeze-seal-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const frozenObj = Object.freeze({ response: raw });
          const sealedArr = Object.seal([raw]);
          const safeBox = Object.preventExtensions({ response: stripThinkingBlocks(await client.messages.create({ model: 'x', messages: [] })) });
          return [
            frozenObj.response.content[0].text,
            sealedArr[0].content[0].text,
            safeBox.response.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/getter-origin-raw-and-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const directGetter = { get response() { return raw; }, set response(v) {} };
          const thisGetter = { get response() { return this.inner; }, inner: raw };
          let late = null;
          const postMutate = { get response() { return late; } };
          late = raw;
          let cleared = raw;
          const clearedBox = { get response() { return cleared; } };
          cleared = safe;
          const overwritten = { get response() { return raw; }, response: safe };
          const spreaded = { ...directGetter };
          const { response: destructured } = directGetter;
          return [
            directGetter.response.content[0].text,
            thisGetter.response.content[0].text,
            postMutate.response.content[0].text,
            spreaded.response.content[0].text,
            destructured.content[0].text,
            clearedBox.response.content[0].text,
            overwritten.response.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/apply-array-like-raw-and-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          function readInline(resp) { return resp.content[0].text; }
          function readBound(resp) { return resp.content[0].text; }
          function readZero(resp) { return resp.content[0].text; }
          function readNoLen(resp) { return resp.content[0].text; }
          const boundArgs = Object.freeze({ 0: raw, length: 1 });
          readInline.apply(null, { 0: raw, length: 1 });
          readBound.apply(null, boundArgs);
          readZero.apply(null, { 0: raw, length: 0 });
          readNoLen.apply(null, { 0: raw });
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/array-length-assign-raw-and-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const a = [null];
          a.length = 0;
          a.push(raw);
          const b = [];
          b.length = 2;
          b.push(raw);
          const c = [raw];
          c.length = 0;
          const box = { items: [null] };
          box.items.length = 0;
          box.items.push(raw);
          return [
            a[0].content[0].text,
            b[2].content[0].text,
            box.items[0].content[0].text,
            b[0].content[0].text,
            c[0].content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/helper-arguments-raw-and-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          function read(r) { return arguments[0].content[0].text; }
          function readNoParam() { return arguments[0].content[0].text; }
          function outerCaptured() {
            const inner = () => arguments[0].content[0].text;
            return inner();
          }
          function outerShadowed() {
            function inner() { return arguments[0].content[0].text; }
            return inner(safe);
          }
          function explicitParam(arguments) { return arguments[0].content[0].text; }
          read(raw);
          readNoParam(raw);
          outerCaptured(raw);
          outerShadowed(raw);
          explicitParam([safe]);
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/sdk-with-response-raw-and-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage, stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const { data: raw } = await client.messages.create({ model: 'x', messages: [] }).withResponse();
          const wrapped = await client.messages.create({ model: 'x', messages: [] }).withResponse();
          const { data: { content } } = await client.messages.create({ model: 'x', messages: [] }).withResponse();
          const { response: meta, data: safeWrapped } = await client.messages.create({ model: 'x', messages: [] }).withResponse();
          const deepWrap = await createDeepMessage(client, {}).withResponse();
          return [
            raw.content[0].text,
            wrapped.data.content[0].text,
            (await client.messages.create({ model: 'x', messages: [] }).withResponse()).data.content[0].text,
            content[0].text,
            stripThinkingBlocks(safeWrapped).content[0].text,
            meta.content[0].text,
            deepWrap.data.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/large-object-registry-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = {
            m0() {}, m1() {}, m2() {}, m3() {}, m4() {}, m5() {}, m6() {}, m7() {},
            m8() {}, m9() {}, m10() {}, m11() {}, m12() {}, m13() {}, m14() {}, m15() {},
            m16() {}, m17() {},
            response: raw,
          };
          box.m0();
          return box.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/strip-thinking-alias-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const alias = raw;
          stripThinkingBlocks(alias);
          return raw.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/strip-thinking-box-raw-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = { response: raw };
          stripThinkingBlocks(raw);
          return box.response.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/strip-thinking-box-prop-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const box = { response: raw };
          stripThinkingBlocks(box.response);
          return raw.content[0].text;
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/strip-thinking-conditional-alias-still-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, cond) {
          const rawA = await client.messages.create({ model: 'x', messages: [] });
          const rawB = await client.messages.create({ model: 'x', messages: [] });
          const chosen = cond ? rawA : rawB;
          stripThinkingBlocks(chosen);
          return rawA.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/strip-thinking-conditional-raw-or-safe-still-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage, stripThinkingBlocks } = require('./llm/deep');
        async function run(client, cond) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          const chosen = cond ? raw : safe;
          stripThinkingBlocks(chosen);
          return raw.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/strip-thinking-distinct-helper-calls-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client) {
          async function getRaw() {
            return client.messages.create({ model: 'x', messages: [] });
          }
          const r1 = await getRaw();
          const r2 = await getRaw();
          stripThinkingBlocks(r1);
          return r2.content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/array-from-overflow-index-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const items = Array.from({ 8: raw, length: 9 });
          return items[8].content[0].text;
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/promise-race-any-raw-and-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client, timeoutPromise) {
          const raced = await Promise.race([client.messages.create({ model: 'x', messages: [] }), timeoutPromise]);
          const anyResp = await Promise.any([client.messages.create({ model: 'x', messages: [] })]);
          const safe = await Promise.race([createDeepMessage(client, {}), timeoutPromise]);
          return [
            raced.content[0].text,
            anyResp.content[0].text,
            safe.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/promise-all-settled-raw-and-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const [result] = await Promise.allSettled([client.messages.create({ model: 'x', messages: [] })]);
          const direct = (await Promise.allSettled([client.messages.create({ model: 'x', messages: [] })]))[0].value.content[0].text;
          const [safe] = await Promise.allSettled([createDeepMessage(client, {})]);
          return [
            result.status === 'fulfilled' ? result.value.content[0].text : '',
            direct,
            safe.value.content[0].text,
            result.reason.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/aliased-llm-helpers-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks: normalize, createDeepMessage: callDeep } = require('./llm/deep');
        async function run(client) {
          function clean(resp) { normalize(resp); }
          const safe = await callDeep(client, {});
          const raw1 = await client.messages.create({ model: 'x', messages: [] });
          const raw2 = await client.messages.create({ model: 'x', messages: [] });
          const raw3 = await client.messages.create({ model: 'x', messages: [] });
          normalize(raw1);
          clean(raw3);
          return [
            safe.content[0].text,
            raw1.content[0].text,
            normalize(raw2).content[0].text,
            raw3.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/aliased-llm-helpers-esm-safe.js', `
        import Anthropic from '@anthropic-ai/sdk';
        import { stripThinkingBlocks as normalize } from './llm/deep';
        export async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          normalize(raw);
          return raw.content[0].text;
        }
      `)).toEqual([]);

      expect(ruleIds('server/services/aliased-llm-helpers-conditional-and-shadowed-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks: normalize } = require('./llm/deep');
        async function run(client, cond) {
          let fn = (x) => x;
          if (cond) fn = normalize;
          const rawA = await client.messages.create({ model: 'x', messages: [] });
          fn(rawA);
          function bad(normalize, resp) {
            normalize(resp);
            return resp.content[0].text;
          }
          const rawB = await client.messages.create({ model: 'x', messages: [] });
          return [rawA.content[0].text, bad((x) => x, rawB)];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/bound-sdk-create-raw.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        async function run(client) {
          const createMessage = client.messages.create.bind(client.messages);
          const raw1 = await createMessage({ messages: [] });
          const raw2 = await client.messages.create.call(client.messages, { messages: [] });
          const raw3 = await client.messages.create.apply(client.messages, [{ messages: [] }]);
          const { create } = client.messages;
          const raw4 = await create.call(client.messages, { messages: [] });
          return [
            raw1.content[0].text,
            raw2.content[0].text,
            raw3.content[0].text,
            raw4.content[0].text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);

      expect(ruleIds('server/services/bound-sdk-create-safe-and-twilio.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { stripThinkingBlocks } = require('./llm/deep');
        async function run(client, twilioClient) {
          const createMessage = client.messages.create.bind(client.messages);
          const raw = await createMessage({ messages: [] });
          stripThinkingBlocks(raw);
          const send = twilioClient.messages.create.bind(twilioClient.messages);
          const sms = await send({ to: '+1', from: '+2', body: 'hi' });
          return [raw.content[0].text, sms.content[0].text];
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/fill-zero-arg-safe-and-raw-arg.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const responses = [raw];
          responses.fill();
          const safe = await createDeepMessage(client, {});
          const dirty = [safe];
          dirty.fill(raw);
          return [responses[0]?.content[0].text, dirty[0].content[0].text];
        }
        module.exports = run;
      `)).toEqual(['no-blind-anthropic-content-zero']);

      expect(ruleIds('server/services/shift-raw-content-and-safe.js', `
        const Anthropic = require('@anthropic-ai/sdk');
        const { createDeepMessage } = require('./llm/deep');
        async function run(client) {
          const raw = await client.messages.create({ model: 'x', messages: [] });
          const safe = await createDeepMessage(client, {});
          return [
            raw.content.shift().text,
            (await client.messages.create({ model: 'x', messages: [] })).content.shift().text,
            safe.content.shift().text,
          ];
        }
        module.exports = run;
      `)).toEqual([
        'no-blind-anthropic-content-zero',
        'no-blind-anthropic-content-zero',
      ]);
    });
  });

  describe('node-cron-requires-et-timezone', () => {
    test('flags missing timezone, non-ET timezone, destructured schedule, and non-literal or spread options', () => {
      expect(ruleIds('server/services/jobs.js', `
        const cron = require('../utils/scheduled-cron');
        cron.schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-utc.js', `
        const nodeCron = require('node-cron');
        nodeCron.schedule('0 8 * * *', () => {}, { timezone: 'UTC' });
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-destructured.js', `
        const { schedule } = require('node-cron');
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-spread.js', `
        const cron = require('../utils/scheduled-cron');
        const extra = { timezone: 'UTC' };
        cron.schedule('0 8 * * *', () => {}, { timezone: 'America/New_York', ...extra });
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-mutated-opts.js', `
        const cron = require('../utils/scheduled-cron');
        const opts = { timezone: 'America/New_York' };
        opts.timezone = 'UTC';
        cron.schedule('0 8 * * *', () => {}, opts);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-computed-key.js', `
        const cron = require('../utils/scheduled-cron');
        const key = 'timezone';
        cron.schedule('0 8 * * *', () => {}, { timezone: 'America/New_York', [key]: 'UTC' });
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-two-step-destructure.js', `
        const cron = require('node-cron');
        const { schedule } = cron;
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-scoped-bad.js', `
        function bad() {
          const { schedule } = require('node-cron');
          schedule('0 8 * * *', () => {});
        }
        module.exports = bad;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-unused-fn-reassign.js', `
        let schedule = require('node-cron').schedule;
        function unused() {
          schedule = () => {};
        }
        schedule('0 8 * * *', () => {});
        module.exports = unused;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-instance-field-reassign.js', `
        let schedule = require('node-cron').schedule;
        class H {
          f = (schedule = () => {});
        }
        schedule('0 8 * * *', () => {});
        module.exports = H;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-short-circuit-reassign.js', `
        let schedule = require('node-cron').schedule;
        const override = false;
        override && (schedule = () => {});
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-logical-assign-reassign.js', `
        let schedule = require('node-cron').schedule;
        schedule &&= () => {};
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-try-catch-reassign.js', `
        let schedule = require('node-cron').schedule;
        try {
          schedule = () => {};
        } catch (e) {}
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-ternary-alias.js', `
        const cron = require('node-cron');
        function run(cond) {
          const schedule = cond ? cron.schedule : () => {};
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-logical-fallback-alias.js', `
        function run(fallback) {
          const schedule = fallback || require('node-cron').schedule;
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-loop-carried-alias.js', `
        let schedule = () => {};
        for (let i = 0; i < 2; i += 1) {
          schedule('0 8 * * *', () => {});
          schedule = require('node-cron').schedule;
        }
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-loop-update-alias.js', `
        let schedule = () => {};
        for (let i = 0; i < 2; i += 1, schedule = require('node-cron').schedule) {
          schedule('0 8 * * *', () => {});
        }
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-try-intermediate-throw.js', `
        let schedule = () => {};
        function run(doSomething) {
          try {
            schedule = require('node-cron').schedule;
            doSomething();
            schedule = () => {};
          } catch (e) {}
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-loop-continue-skip.js', `
        const cron = require('node-cron');
        function run(skip) {
          let schedule = () => {};
          for (let i = 0; i < 2; i += 1) {
            schedule('0 8 * * *', () => {});
            schedule = cron.schedule;
            if (skip) continue;
            schedule = () => {};
          }
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-loop-break-skip.js', `
        const cron = require('node-cron');
        function run(stop) {
          let schedule = () => {};
          do {
            schedule = cron.schedule;
            if (stop) break;
            schedule = () => {};
          } while (false);
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-try-break-finally.js', `
        let schedule = () => {};
        do {
          try {
            break;
          } finally {
            schedule = require('node-cron').schedule;
          }
        } while (false);
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-captured-helper-post-assign.js', `
        let schedule;
        function init() {
          schedule('0 8 * * *', () => {});
        }
        schedule = require('node-cron').schedule;
        init();
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-arg-helper-cron.js', `
        const cron = require('node-cron');
        function run(sched) {
          sched('0 8 * * *', () => {});
        }
        run(cron.schedule);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/jobs-helper-effect-cron.js', `
        let schedule = () => {};
        function load() {
          schedule = require('node-cron').schedule;
        }
        load();
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);
    });

    test('allows inline { timezone: "America/New_York" } on member or destructured calls, shadowed locals, and the scheduled-cron wrapper', () => {
      expect(ruleIds('server/services/jobs-helper-effect-clear.js', `
        let schedule = require('node-cron').schedule;
        function clear() {
          schedule = () => {};
        }
        clear();
        schedule('0 8 * * *', () => {});
      `)).toEqual([]);
      expect(ruleIds('server/services/jobs-captured-shadow-safe.js', `
        function outer(flag) {
          let schedule = () => {};
          function init() {
            schedule('0 8 * * *', () => {});
          }
          if (flag) {
            const schedule = require('node-cron').schedule;
            schedule('0 9 * * *', () => {}, { timezone: 'America/New_York' });
            init();
          }
        }
        module.exports = outer;
      `)).toEqual([]);
      expect(ruleIds('server/services/jobs-try-catch-returns-clean.js', `
        let schedule = () => {};
        function run(doSomething) {
          try {
            schedule = require('node-cron').schedule;
            doSomething();
            schedule = () => {};
          } catch (e) {
            return null;
          }
          return schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual([]);
      expect(ruleIds('server/services/jobs-ok.js', `
        const cron = require('../utils/scheduled-cron');
        const { schedule } = require('node-cron');
        cron.schedule('0 8 * * *', () => {}, { timezone: 'America/New_York' });
        schedule('0 9 * * *', () => {}, { timezone: 'America/New_York', scheduled: true });
      `)).toEqual([]);

      expect(ruleIds('server/services/jobs-unrelated-fn.js', `
        function setup() {
          const { schedule } = require('node-cron');
          schedule('0 8 * * *', () => {}, { timezone: 'America/New_York' });
        }
        function render(schedule) {
          return schedule(() => {});
        }
        module.exports = { setup, render };
      `)).toEqual([]);

      expect(ruleIds('server/services/jobs-shadowed-param.js', `
        const { schedule } = require('node-cron');
        schedule('0 8 * * *', () => {}, { timezone: 'America/New_York' });
        function render(schedule) {
          return schedule(() => {});
        }
        module.exports = render;
      `)).toEqual([]);

      expect(ruleIds('server/utils/scheduled-cron.js', `
        const nodeCron = require('node-cron');
        function schedule(expr, fn, opts) { return nodeCron.schedule(expr, fn, opts); }
        module.exports = { schedule };
      `)).toEqual([]);
    });

    test('preserves cron across unawaited async helpers and propagates helper return origins', () => {
      expect(ruleIds('server/services/cron-unawaited-clear.js', `
        let { schedule } = require('node-cron');
        async function clearLater() {
          await Promise.resolve();
          schedule = () => {};
        }
        async function run() {
          clearLater();
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-awaited-clear.js', `
        let { schedule } = require('node-cron');
        async function clearLater() {
          await Promise.resolve();
          schedule = () => {};
        }
        async function run() {
          await clearLater();
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-helper-return.js', `
        function getScheduler() {
          return require('node-cron').schedule;
        }
        const sched = getScheduler();
        sched('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-helper-return-safe.js', `
        function getScheduler() {
          return require('node-cron').schedule;
        }
        getScheduler()('0 8 * * *', () => {}, { timezone: 'America/New_York' });
      `)).toEqual([]);
    });

    test('evaluates cron helper parameter defaults and preserves branch-merged cron helper bindings', () => {
      expect(ruleIds('server/services/cron-default-param-omitted.js', `
        const { schedule } = require('node-cron');
        function run(s = schedule) { s('0 8 * * *', () => {}); }
        run();
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-default-param-safe.js', `
        const { schedule } = require('node-cron');
        function run(s = schedule) { s('0 8 * * *', () => {}); }
        run(() => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-branch-merge-unsafe.js', `
        const { schedule } = require('node-cron');
        function dispatch(flag) {
          let run;
          if (flag) run = fn => fn('0 8 * * *', () => {}, { timezone: 'America/New_York' });
          else run = fn => fn('0 8 * * *', () => {});
          run(schedule);
        }
        module.exports = dispatch;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-helper-alias.js', `
        const { schedule } = require('node-cron');
        const run = fn => fn('0 8 * * *', () => {});
        const alias = run;
        alias(schedule);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-callback-arg.js', `
        const { schedule } = require('node-cron');
        function apply(run, s) { run(s); }
        apply(fn => fn('0 8 * * *', () => {}), schedule);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-generator-deferred.js', `
        let { schedule } = require('node-cron');
        function* clear() {
          schedule = () => {};
          yield 1;
        }
        clear();
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-optional-call.js', `
        const cron = require('node-cron');
        cron.schedule?.('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-switch-fallthrough.js', `
        function run(code) {
          switch (code) {
            case 0:
              const { schedule } = require('node-cron');
            case 1:
              schedule('0 8 * * *', () => {});
            default:
              break;
          }
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-chained-assignment.js', `
        let rawSched;
        const sched = (rawSched = require('node-cron').schedule);
        sched('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-alias-lexical-env.js', `
        let schedule;
        function trigger() { schedule('0 8 * * *', () => {}); }
        ({ schedule } = require('node-cron'));
        {
          const schedule = () => {};
          const alias = trigger;
          alias();
        }
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-computed-prop.js', `
        const cron = require('node-cron');
        cron['schedule']('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-object-rest.js', `
        const { validate, ...cronCopy } = require('node-cron');
        cronCopy.schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-object-rest-excluded.js', `
        const { schedule, ...other } = require('node-cron');
        other.schedule('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-awaited-then-binding.js', `
        let sched = () => {};
        async function run() {
          await Promise.resolve().then(() => {
            sched = require('node-cron').schedule;
          });
          sched('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-promise-resolve-passthrough.js', `
        const cron = require('node-cron');
        function getScheduler() { return cron.schedule; }
        async function run() {
          const s1 = await Promise.resolve(cron.schedule);
          const s2 = await getScheduler().finally(() => {});
          s1('0 8 * * *', () => {});
          s2('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone', 'node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-object-copy.js', `
        const cron = require('node-cron');
        const copy = { ...cron };
        copy.schedule('0 8 * * *', () => {});
        const safe = { ...cron, schedule: () => {} };
        safe.schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-arg-snapshot.js', `
        let { schedule } = require('node-cron');
        function register(fn, ignored) { fn('0 8 * * *', () => {}); }
        register(schedule, schedule = () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-promise-then-passthrough.js', `
        const cron = require('node-cron');
        async function run() {
          const schedule = await Promise.resolve(cron.schedule).then(s => s);
          schedule('0 8 * * *', () => {});
          await Promise.resolve(cron).then(({ schedule: s }) => s('0 8 * * *', () => {}));
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone', 'node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-promise-then-cleared.js', `
        const cron = require('node-cron');
        async function run() {
          const schedule = await Promise.resolve(cron.schedule).then(() => () => {});
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-iife-unsafe.js', `
        const cron = require('node-cron');
        (schedule => schedule('0 8 * * *', () => {}))(cron.schedule);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-iife-safe.js', `
        const cron = require('node-cron');
        (schedule => schedule('0 8 * * *', () => {}, { timezone: 'America/New_York' }))(cron.schedule);
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-bind-unsafe.js', `
        const cron = require('node-cron');
        const schedule = cron.schedule.bind(cron);
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-bind-safe.js', `
        const cron = require('node-cron');
        const schedule = cron.schedule.bind(cron);
        schedule('0 8 * * *', () => {}, { timezone: 'America/New_York' });
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-prop-assign.js', `
        const cron = require('node-cron');
        const wrapper = {};
        wrapper.schedule = cron.schedule;
        wrapper.schedule('0 8 * * *', () => {});
        wrapper.schedule = () => {};
        wrapper.schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-rest-param.js', `
        const cron = require('node-cron');
        function regDestruct(...[schedule]) { schedule('0 8 * * *', () => {}); }
        function regArgs(...args) { args[0]('0 8 * * *', () => {}); }
        regDestruct(cron.schedule);
        regArgs(cron.schedule);
      `)).toEqual(['node-cron-requires-et-timezone', 'node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-spread-args.js', `
        const cron = require('node-cron');
        function register(fn) { fn('0 8 * * *', () => {}); }
        register(...[cron.schedule]);
        register(...[() => {}]);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-object-assign-mutation.js', `
        const cron = require('node-cron');
        const wrapper = {};
        Object.assign(wrapper, cron);
        wrapper.schedule('0 8 * * *', () => {});
        Object.assign(wrapper, { schedule: () => {} });
        wrapper.schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-for-of-schedule.js', `
        const cron = require('node-cron');
        for (const schedule of [cron.schedule]) schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-call-and-apply-unsafe.js', `
        const cron = require('node-cron');
        cron.schedule.call(cron, '0 8 * * *', () => {});
        cron.schedule.apply(cron, ['0 8 * * *', () => {}]);
      `)).toEqual(['node-cron-requires-et-timezone', 'node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-call-and-apply-safe.js', `
        const cron = require('node-cron');
        cron.schedule.call(cron, '0 8 * * *', () => {}, { timezone: 'America/New_York' });
        cron.schedule.apply(cron, ['0 8 * * *', () => {}, { timezone: 'America/New_York' }]);
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-factory-return-unsafe.js', `
        const cron = require('node-cron');
        function makeRegistrar() { return (s) => s('0 8 * * *', () => {}); }
        makeRegistrar()(cron.schedule);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-assign-element-unsafe.js', `
        const cron = require('node-cron');
        let schedule;
        [schedule] = [cron.schedule];
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-assign-element-safe.js', `
        const cron = require('node-cron');
        let schedule = cron.schedule;
        [schedule] = [() => {}];
        schedule('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-switch-case-test-unsafe.js', `
        const cron = require('node-cron');
        let schedule = () => {};
        switch (0) {
          case (schedule = cron.schedule, 0):
            break;
        }
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-for-of-zero-iter-preserves.js', `
        const cron = require('node-cron');
        let schedule = cron.schedule;
        for (schedule of []) {}
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-destructure-default-unsafe.js', `
        const cron = require('node-cron');
        const { schedule = cron.schedule } = {};
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-loop-closure-wrapper-converges.js', `
        const cron = require('node-cron');
        function wrap(fn) { return () => fn(); }
        let f = () => {};
        for (let i = 0; i < 3; i++) f = wrap(f);
        f();
        if (false) cron.schedule('0 8 * * *', () => {}, { timezone: 'America/New_York' });
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-branch-array-positional-merge.js', `
        const cron = require('node-cron');
        function run(flag) {
          const schedules = flag ? [() => {}] : [cron.schedule];
          schedules[0]('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-tail-beyond-cap.js', `
        const cron = require('node-cron');
        const schedules = [null, null, null, null, null, null, null, null, cron.schedule];
        schedules[8]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-helper-param-indexed.js', `
        const cron = require('node-cron');
        function register(schedules) { schedules[0]('0 8 * * *', () => {}); }
        register([cron.schedule]);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-element-assign.js', `
        const cron = require('node-cron');
        const schedules = [() => {}];
        schedules[0] = cron.schedule;
        schedules[0]('0 8 * * *', () => {});
        schedules[0] = () => {};
        schedules[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-helper-returns-array.js', `
        const cron = require('node-cron');
        function wrap(s) { return [s]; }
        wrap(cron.schedule)[0]('0 8 * * *', () => {});
        const schedules = wrap(cron.schedule);
        schedules[0]('0 8 * * *', () => {}, { timezone: 'America/New_York' });
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-logical-assign-array.js', `
        const cron = require('node-cron');
        let schedules;
        schedules ??= [cron.schedule];
        schedules[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-element-snapshot-mutation.js', `
        const cron = require('node-cron');
        let { schedule } = require('node-cron');
        const schedules = [schedule, schedule = () => {}];
        schedules[0]('0 8 * * *', () => {});
        schedules[1]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-promise-all.js', `
        const cron = require('node-cron');
        async function run() {
          const [schedule] = await Promise.all([Promise.resolve(cron.schedule)]);
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-push.js', `
        const cron = require('node-cron');
        const schedules = [];
        schedules.push(cron.schedule);
        schedules[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-default-uninit-let.js', `
        const cron = require('node-cron');
        function register(schedule = cron.schedule) {
          schedule('0 8 * * *', () => {});
        }
        let value;
        register(value);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-default-safe-fn.js', `
        const cron = require('node-cron');
        const safe = () => {};
        function register(schedule = cron.schedule) {
          schedule('0 8 * * *', () => {});
        }
        register(safe);
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-push-branch-length.js', `
        const cron = require('node-cron');
        function run(flag) {
          const schedules = flag ? [] : [() => {}];
          schedules.push(cron.schedule);
          schedules[0]('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-bind-two-args-et-safe.js', `
        const cron = require('node-cron');
        const schedule = cron.schedule.bind(cron, '0 8 * * *', () => {});
        schedule({ timezone: 'America/New_York' });
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-bind-two-args-missing-tz.js', `
        const cron = require('node-cron');
        const schedule = cron.schedule.bind(cron, '0 8 * * *', () => {});
        schedule();
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-bind-three-args-utc-override.js', `
        const cron = require('node-cron');
        const schedule = cron.schedule.bind(cron, '0 8 * * *', () => {}, { timezone: 'UTC' });
        schedule('0 8 * * *', () => {}, { timezone: 'America/New_York' });
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-bind-three-args-et-safe.js', `
        const cron = require('node-cron');
        const schedule = cron.schedule.bind(cron, '0 8 * * *', () => {}, { timezone: 'America/New_York' });
        schedule();
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-bind-chained-safe.js', `
        const cron = require('node-cron');
        const schedule = cron.schedule.bind(cron, '0 8 * * *').bind(null, () => {});
        schedule({ timezone: 'America/New_York' });
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-bound-local-helper.js', `
        const cron = require('node-cron');
        function reg(fn) {
          fn('0 8 * * *', () => {});
        }
        const bound = reg.bind(null, cron.schedule);
        bound();
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-nested-array.js', `
        const cron = require('node-cron');
        const schedules = [[cron.schedule]];
        schedules[0][0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-finally-override-safe.js', `
        const cron = require('node-cron');
        function get() {
          try {
            return cron.schedule;
          } finally {
            return () => {};
          }
        }
        get()('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-array-foreach-callback.js', `
        const cron = require('node-cron');
        [cron.schedule].forEach((schedule) => schedule('0 8 * * *', () => {}));
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-map-passthrough.js', `
        const cron = require('node-cron');
        const mapped = [cron.schedule].map((fn) => fn);
        mapped[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-helper-context-isolated-safe.js', `
        const cron = require('node-cron');
        function pass(fn) { return fn; }
        function wrap(fn) { return pass(fn); }
        const first = wrap(cron.schedule);
        const safe = wrap(() => {});
        safe('0 8 * * *', () => {});
        return first;
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-reduce-empty-init.js', `
        const cron = require('node-cron');
        const schedule = [].reduce((acc) => acc, cron.schedule);
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-reduce-single-elem-no-init.js', `
        const cron = require('node-cron');
        const schedule = [cron.schedule].reduce(() => () => {});
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-reduce-nonempty-overrides-init-safe.js', `
        const cron = require('node-cron');
        const schedule = [() => {}].reduce(() => () => {}, cron.schedule);
        schedule('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-loop-recursive-bind-converges.js', `
        const cron = require('node-cron');
        let f = () => {};
        for (let i = 0; i < 3; i += 1) f = f.bind(null, f);
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-then-conditional-and-handler.js', `
        const cron = require('node-cron');
        async function run(enabled) {
          const cb = enabled && (() => () => {});
          const schedule = await Promise.resolve(cron.schedule).then(cb);
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-then-definite-handler-safe.js', `
        const cron = require('node-cron');
        async function run() {
          const cb = () => () => {};
          const schedule = await Promise.resolve(cron.schedule).then(cb);
          schedule('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-reduce-feeds-return-into-next-acc.js', `
        const cron = require('node-cron');
        [null, null].reduce((acc) => {
          if (acc) acc('0 8 * * *', () => {});
          return cron.schedule;
        }, null);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-then-arg-eval-order-mutation.js', `
        const cron = require('node-cron');
        async function run() {
          let cb = (s) => s;
          const sched = await Promise.resolve(cron.schedule).then(cb, cb = () => {});
          sched('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-dynamic-array-index.js', `
        const cron = require('node-cron');
        function run(index) {
          const schedules = [cron.schedule];
          schedules[index]('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-alias-push.js', `
        const cron = require('node-cron');
        const schedules = [];
        const alias = schedules;
        alias.push(cron.schedule);
        schedules[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-alias-elem-assign.js', `
        const cron = require('node-cron');
        const schedules = [];
        const alias = schedules;
        alias[0] = cron.schedule;
        schedules[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-bind-arg-reassigns-target.js', `
        const cron = require('node-cron');
        let reg = (fn) => fn('0 8 * * *', () => {});
        const bound = reg.bind(null, cron.schedule, reg = () => {});
        bound();
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-bind-arg-reassigns-schedule-target.js', `
        const cron = require('node-cron');
        let sched = cron.schedule;
        const bound = sched.bind(null, '0 8 * * *', () => {}, sched = () => {});
        bound();
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-bind-nested-callable-preserves-bound-args.js', `
        const cron = require('node-cron');
        function reg(fn) { fn('0 8 * * *', () => {}); }
        const regCron = reg.bind(null, cron.schedule);
        function invoke(f) { f(); }
        const wrapped = invoke.bind(null, regCron);
        wrapped();
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-slice-copy.js', `
        const cron = require('node-cron');
        [cron.schedule].slice()[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-concat-copy.js', `
        const cron = require('node-cron');
        [() => {}].concat([cron.schedule])[1]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-from-copy.js', `
        const cron = require('node-cron');
        const schedules = [cron.schedule];
        Array.from(schedules)[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-from-arraylike-mapper.js', `
        const cron = require('node-cron');
        const schedules = Array.from({ length: 1 }, () => cron.schedule);
        schedules[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-concat-branch-len.js', `
        const cron = require('node-cron');
        function run(flag) {
          const schedules = flag ? [] : [() => {}];
          const copied = schedules.concat([cron.schedule]);
          copied[0]('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-spread-branch-len.js', `
        const cron = require('node-cron');
        function run(flag) {
          const schedules = flag ? [] : [() => {}];
          const copied = [...schedules, cron.schedule];
          copied[0]('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-iter-arg-reassigns-receiver.js', `
        const cron = require('node-cron');
        let fns = [cron.schedule];
        fns.forEach(((fns = []), (fn) => fn('0 8 * * *', () => {})));
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-object-prop-register.js', `
        const cron = require('node-cron');
        const box = { run: cron.schedule };
        box.run('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-object-prop-destructure.js', `
        const cron = require('node-cron');
        const box = { client: cron };
        const { client } = box;
        client.schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-object-prop-overwrite-safe.js', `
        const cron = require('node-cron');
        const box = { run: cron.schedule };
        box.run = () => {};
        box.run('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-helper-nested-default-obj-unsafe.js', `
        const cron = require('node-cron');
        function register({ schedule = cron.schedule }) {
          schedule('0 8 * * *', () => {});
        }
        register({});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-helper-nested-default-obj-safe.js', `
        const cron = require('node-cron');
        function register({ schedule = cron.schedule }) {
          schedule('0 8 * * *', () => {});
        }
        register({ schedule: () => {} });
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-object-spread-clean-overwrite-safe.js', `
        const cron = require('node-cron');
        const clean = { run: () => {} };
        const merged = { ...{ run: cron.schedule }, ...clean };
        merged.run('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-array-at-zero.js', `
        const cron = require('node-cron');
        const fns = [cron.schedule];
        fns.at(0)('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-object-alias-prop-assign.js', `
        const cron = require('node-cron');
        const box = {};
        const alias = box;
        alias.register = cron.schedule;
        box.register('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-destructure-decl-default-defined-safe.js', `
        const cron = require('node-cron');
        const { register = cron.schedule } = { register: () => {} };
        register('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-object-method-shorthand.js', `
        const cron = require('node-cron');
        const box = {
          register(s) {
            s('0 8 * * *', () => {});
          },
        };
        box.register(cron.schedule);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-object-method-shorthand-safe.js', `
        const cron = require('node-cron');
        const box = {
          register(s) {
            s('0 8 * * *', () => {}, { timezone: 'America/New_York' });
          },
        };
        box.register(cron.schedule);
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-nested-object-prop-assign.js', `
        const cron = require('node-cron');
        const box = { inner: {} };
        box.inner.register = cron.schedule;
        box.inner.register('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-nested-object-prop-assign-safe.js', `
        const cron = require('node-cron');
        const box = { inner: {} };
        box.inner.register = cron.schedule;
        box.inner.register = () => {};
        box.inner.register('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-empty-arg-spread-identifier.js', `
        const cron = require('node-cron');
        const args = [];
        function register(s) {
          s('0 8 * * *', () => {});
        }
        register(...args, cron.schedule);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-empty-arg-spread-schedule-safe.js', `
        const cron = require('node-cron');
        const args = [];
        cron.schedule(...args, '0 8 * * *', () => {}, { timezone: 'America/New_York' });
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-unknown-arg-spread-schedule.js', `
        const cron = require('node-cron');
        function run(args) {
          cron.schedule(...args, '0 8 * * *', () => {}, { timezone: 'America/New_York' });
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-for-of-loop-element-rebind.js', `
        const cron = require('node-cron');
        const schedules = [null, null];
        for (const schedule of schedules) {
          if (schedule) schedule('0 8 * * *', () => {});
          schedules[1] = cron.schedule;
        }
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-for-of-loop-element-rebind-safe.js', `
        const cron = require('node-cron');
        const schedules = [null, null];
        for (const schedule of schedules) {
          if (schedule) schedule('0 8 * * *', () => {}, { timezone: 'America/New_York' });
          schedules[1] = cron.schedule;
        }
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-recursive-helper-arg-shift.js', `
        const cron = require('node-cron');
        function register(s, next) {
          if (next) return register(next, null);
          s('0 8 * * *', () => {});
        }
        register(null, cron.schedule);
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-recursive-helper-safe.js', `
        const cron = require('node-cron');
        function register(s, next) {
          if (next) return register(() => {}, null);
          s('0 8 * * *', () => {});
        }
        register(() => {}, cron.schedule);
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-method-this-receiver.js', `
        const cron = require('node-cron');
        const box = {
          schedule: cron.schedule,
          run() {
            this.schedule('0 8 * * *', () => {});
          },
        };
        box.run();
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-method-this-bind-call.js', `
        const cron = require('node-cron');
        function run() {
          this.schedule('0 8 * * *', () => {});
        }
        run.bind({ schedule: cron.schedule })();
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-method-this-receiver-safe.js', `
        const box = {
          schedule: () => {},
          run() {
            this.schedule('0 8 * * *', () => {});
          },
        };
        box.run();
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-array-shift-return.js', `
        const cron = require('node-cron');
        const schedules = [cron.schedule];
        const schedule = schedules.shift();
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-pop-return.js', `
        const cron = require('node-cron');
        const schedules = [() => {}, cron.schedule];
        const schedule = schedules.pop();
        schedule('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-pop-removes-cron-safe.js', `
        const cron = require('node-cron');
        const schedules = [() => {}, cron.schedule];
        schedules.pop();
        schedules[0]('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-array-reverse-in-place.js', `
        const cron = require('node-cron');
        const schedules = [() => {}, cron.schedule];
        schedules.reverse();
        schedules[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-reverse-alias-and-return.js', `
        const cron = require('node-cron');
        const schedules = [() => {}, cron.schedule];
        const alias = schedules;
        const rev = alias.reverse();
        schedules[0]('0 8 * * *', () => {});
        rev[0]('0 8 * * *', () => {});
      `)).toEqual([
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
      ]);

      expect(ruleIds('server/services/cron-array-reverse-safe.js', `
        const cron = require('node-cron');
        const schedules = [cron.schedule, () => {}];
        schedules.reverse();
        schedules[0]('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-array-to-reversed-sort-unshift-splice.js', `
        const cron = require('node-cron');
        const rev = [() => {}, cron.schedule].toReversed();
        rev[0]('0 8 * * *', () => {});
        const sorted = [() => {}, cron.schedule];
        sorted.sort();
        sorted[0]('0 8 * * *', () => {});
        const unshifted = [() => {}];
        unshifted.unshift(cron.schedule);
        unshifted[0]('0 8 * * *', () => {});
        const spliced = [() => {}, cron.schedule];
        const [removed] = spliced.splice(1, 1);
        removed('0 8 * * *', () => {});
      `)).toEqual([
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
      ]);

      expect(ruleIds('server/services/cron-zero-arg-splice-and-to-spliced.js', `
        const cron = require('node-cron');
        const a = [cron.schedule];
        a.splice();
        a[0]('0 8 * * *', () => {});
        const b = a.toSpliced();
        b[0]('0 8 * * *', () => {});
      `)).toEqual([
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
      ]);

      expect(ruleIds('server/services/cron-transform-arg-reassigns-receiver.js', `
        const cron = require('node-cron');
        let a = [cron.schedule];
        const b = a.splice(0, 1, (a = []));
        b[0]('0 8 * * *', () => {});
        let c = [cron.schedule];
        const d = c.pop((c = []));
        d('0 8 * * *', () => {});
      `)).toEqual([
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
      ]);

      expect(ruleIds('server/services/cron-computed-getter-timezone-override.js', `
        const cron = require('node-cron');
        const key = 'timezone';
        cron.schedule('0 8 * * *', () => {}, { timezone: 'America/New_York', get [key]() { return 'UTC'; } });
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-static-getter-timezone-override.js', `
        const cron = require('node-cron');
        cron.schedule('0 8 * * *', () => {}, { timezone: 'America/New_York', get timezone() { return 'UTC'; } });
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-unrelated-getter-safe.js', `
        const cron = require('node-cron');
        cron.schedule('0 8 * * *', () => {}, { timezone: 'America/New_York', get label() { return 'ok'; } });
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-nested-array-push-and-assign.js', `
        const cron = require('node-cron');
        const boxPush = { schedules: [] };
        boxPush.schedules.push(cron.schedule);
        boxPush.schedules[0]('0 8 * * *', () => {});
        const boxAssign = { schedules: [] };
        boxAssign.schedules[0] = cron.schedule;
        boxAssign.schedules[0]('0 8 * * *', () => {});
      `)).toEqual([
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
      ]);

      expect(ruleIds('server/services/cron-array-like-numeric-key.js', `
        const cron = require('node-cron');
        Array.from({ 0: cron.schedule, length: 1 })[0]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-freeze-getter-and-apply-array-like.js', `
        const cron = require('node-cron');
        const frozen = Object.freeze({ register: cron.schedule });
        frozen.register('0 8 * * *', () => {});
        const safeFrozen = Object.preventExtensions({ register: cron.schedule });
        safeFrozen.register('0 8 * * *', () => {}, { timezone: 'America/New_York' });

        let targetFn = null;
        const box = { get register() { return this.inner; }, inner: cron.schedule, get lazy() { return targetFn; } };
        targetFn = cron.schedule;
        box.register('0 8 * * *', () => {});
        box.lazy('0 8 * * *', () => {});
        const cleared = { get register() { return targetFn; } };
        targetFn = () => {};
        cleared.register('0 8 * * *', () => {});

        function schedInline(fn) { fn('0 8 * * *', () => {}); }
        function schedBound(fn) { fn('0 8 * * *', () => {}); }
        function schedZero(fn) { fn('0 8 * * *', () => {}); }
        const args = { 0: cron.schedule, length: 1 };
        schedInline.apply(null, { 0: cron.schedule, length: 1 });
        schedBound.apply(null, args);
        schedZero.apply(null, { 0: cron.schedule, length: 0 });
      `)).toEqual([
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
      ]);

      expect(ruleIds('server/services/cron-array-length-and-arguments.js', `
        const cron = require('node-cron');
        const a = [() => {}];
        a.length = 0;
        a.push(cron.schedule);
        a[0]('0 8 * * *', () => {});

        const b = [];
        b.length = 1;
        b.push(cron.schedule);
        b[1]('0 8 * * *', () => {});

        const c = [cron.schedule];
        c.length = 0;
        c[0]('0 8 * * *', () => {});

        function register(s) { arguments[0]('0 8 * * *', () => {}); }
        function regNoParam() { arguments[0]('0 8 * * *', () => {}); }
        function regOuterShadow() {
          function inner() { arguments[0]('0 8 * * *', () => {}); }
          inner(() => {});
        }
        register(cron.schedule);
        regNoParam(cron.schedule);
        regOuterShadow(cron.schedule);
      `)).toEqual([
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
        'node-cron-requires-et-timezone',
      ]);

      expect(ruleIds('server/services/cron-large-object-registry.js', `
        const cron = require('node-cron');
        const box = {
          m0() {}, m1() {}, m2() {}, m3() {}, m4() {}, m5() {}, m6() {}, m7() {},
          m8() {}, m9() {}, m10() {}, m11() {}, m12() {}, m13() {}, m14() {}, m15() {},
          m16() {}, m17() {},
          register: cron.schedule,
        };
        box.m0();
        box.register('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-from-overflow-raw.js', `
        const cron = require('../utils/scheduled-cron');
        const schedules = Array.from({ 8: cron.schedule, length: 9 });
        schedules[8]('0 8 * * *', () => {});
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-array-from-out-of-bounds-safe.js', `
        const cron = require('../utils/scheduled-cron');
        const schedules = Array.from({ 8: cron.schedule, length: 8 });
        schedules[8]('0 8 * * *', () => {});
      `)).toEqual([]);

      expect(ruleIds('server/services/cron-promise-race-any.js', `
        const cron = require('../utils/scheduled-cron');
        async function run(fallback) {
          const fn1 = await Promise.race([Promise.resolve(cron.schedule), fallback]);
          fn1('0 8 * * *', () => {});
          const fn2 = await Promise.any([Promise.resolve(cron.schedule)]);
          fn2('0 8 * * *', () => {}, { timezone: 'America/New_York' });
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);

      expect(ruleIds('server/services/cron-promise-all-settled.js', `
        const cron = require('../utils/scheduled-cron');
        async function run() {
          const [r] = await Promise.allSettled([Promise.resolve(cron.schedule)]);
          r.value('0 8 * * *', () => {});
        }
        module.exports = run;
      `)).toEqual(['node-cron-requires-et-timezone']);
    });
  });

  describe('no-virtual-mock-real-module', () => {
    const sampleTestPath = path.join(__dirname, 'sample-virtual.test.js');

    test('flags { virtual: true } on real installed packages, relative JS, package entry points, jest.doMock, quoted keys, and extensionless JSX modules', () => {
      const hits = checkVirtualMocksInSource(sampleTestPath, `
        jest.mock('@anthropic-ai/sdk', () => jest.fn(), { virtual: true });
        jest.mock('../utils/date-only', () => ({}), { virtual: true });
        jest.doMock('../utils/date-only', () => ({}), { virtual: true });
        jest.mock('../utils/date-only', () => ({}), { 'virtual': true });
        jest.mock('../utils/date-only', () => ({}), { "virtual": true });
        jest.mock('../utils/date-only', () => ({}), { ['virtual']: true });
        jest.mock('../../packages/blog-schema', () => ({}), { virtual: true });
        jest.mock('../utils/date-only', () => ({}), { ...{ virtual: true } });
        jest.mock('../utils/date-only', () => ({}), { virtual: false, ...{ virtual: true } });
      `);
      expect(hits.map((h) => h.spec)).toEqual([
        '@anthropic-ai/sdk',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../../packages/blog-schema',
        '../utils/date-only',
        '../utils/date-only',
      ]);

      const clientSampleTest = path.join(__dirname, '../../client/src/lib/sample.test.js');
      const jsxHits = checkVirtualMocksInSource(clientSampleTest, `
        jest.mock('../pages/admin/SchedulePage', () => ({}), { virtual: true });
      `);
      expect(jsxHits.map((h) => h.spec)).toEqual(['../pages/admin/SchedulePage']);
    });

    test('allows { virtual: true } on genuinely nonexistent relative modules even when server/ shares the basename', () => {
      const hits = checkVirtualMocksInSource(sampleTestPath, `
        jest.mock('./nonexistent-virtual-helper-xyz', () => ({}), { virtual: true });
        jest.doMock('./nonexistent-virtual-helper-xyz', () => ({}), { virtual: true });
        jest.mock('./index.js', () => ({}), { virtual: true });
        jest.mock('@anthropic-ai/sdk', () => jest.fn());
        jest.mock('../utils/date-only', () => ({}), { virtual: true, ...{ virtual: false } });
        jest.mock('../utils/date-only', () => ({}), { ...{ virtual: true }, virtual: false });
      `);
      expect(hits).toEqual([]);
    });

    test('resolves constant and lexical mock-option bindings including Object.freeze, spread, property mutation, and overrides', () => {
      const hits = checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        jest.doMock('../utils/date-only', () => ({}), options);
        jest.mock('../utils/date-only', () => ({}), Object.freeze({ virtual: true }));
        jest.mock('../utils/date-only', () => ({}), { ...options });
        const flag = true;
        jest.mock('../utils/date-only', () => ({}), { virtual: flag });
        const mutable = {};
        mutable.virtual = true;
        jest.doMock('../utils/date-only', () => ({}), mutable);
        const cfg = { nested: { virtual: true } };
        jest.doMock('../utils/date-only', () => ({}), cfg.nested);

        let cleared = { virtual: true };
        cleared = { virtual: false };
        jest.doMock('../utils/date-only', () => ({}), cleared);
        const turnedOff = { virtual: true };
        turnedOff.virtual = false;
        jest.doMock('../utils/date-only', () => ({}), turnedOff);
        {
          const options = { virtual: false };
          jest.doMock('../utils/date-only', () => ({}), options);
        }
      `);
      expect(hits.map((h) => h.spec)).toEqual([
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
      ]);
    });

    test('isolates uncalled function bodies while still propagating called function effects', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        function disable() { options.virtual = false; }
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        function enable() { options.virtual = true; }
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        function disable() { options.virtual = false; }
        disable();
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        function enable() { options.virtual = true; }
        enable();
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        (() => { options.virtual = false; })();
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);
    });

    test('tracks alias mutations, evaluates helper parameter defaults, and shadows outer params during isolated inspection', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        const alias = options;
        alias.virtual = true;
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        const alias = options;
        Object.assign(alias, { virtual: true });
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        const alias = options;
        alias.virtual = false;
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        function register(options = { virtual: true }) {
          jest.doMock('../utils/date-only', () => ({}), options);
        }
        register();
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        function register({ options = { virtual: true } } = {}) {
          jest.doMock('../utils/date-only', () => ({}), options);
        }
        register(undefined);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        function register(options = { virtual: true }) {
          jest.doMock('../utils/date-only', () => ({}), options);
        }
        register({ virtual: false });
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        function register(options) {
          jest.doMock('../utils/date-only', () => ({}), options);
        }
        register({ virtual: false });
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        function register(options) {
          jest.doMock('../utils/date-only', () => ({}), options);
        }
        register({ virtual: true });
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);
    });

    test('evaluates defaults in destructuring patterns and preserves zero-iteration loop paths', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const { options = { virtual: true } } = {};
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        let options;
        ({ options = { virtual: true } } = {});
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const { options = { virtual: true } } = { options: { virtual: false } };
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        for (const item of []) {
          options.virtual = false;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        while (cond) {
          options.virtual = false;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        do {
          options.virtual = false;
        } while (false);
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);
    });

    test('joins try/catch/finally paths and applies JavaScript truthiness to virtual option literals', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        try {} catch (err) {
          options.virtual = false;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        try { mayThrow(); } catch (err) {
          options.virtual = true;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        try {} catch (err) {} finally {
          options.virtual = false;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        try {
          options.virtual = false;
        } catch (err) {
          options.virtual = false;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        jest.doMock('../utils/date-only', () => ({}), { virtual: 'true' });
        jest.doMock('../utils/date-only', () => ({}), { virtual: 'false' });
        jest.doMock('../utils/date-only', () => ({}), { virtual: 1 });
        jest.doMock('../utils/date-only', () => ({}), { virtual: -1 });
        jest.doMock('../utils/date-only', () => ({}), { virtual: {} });
        const flag = 'yes';
        jest.doMock('../utils/date-only', () => ({}), { virtual: flag });
      `).map((h) => h.spec)).toEqual([
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
      ]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        jest.doMock('../utils/date-only', () => ({}), { virtual: '' });
        jest.doMock('../utils/date-only', () => ({}), { virtual: 0 });
        jest.doMock('../utils/date-only', () => ({}), { virtual: null });
        jest.doMock('../utils/date-only', () => ({}), { virtual: undefined });
        jest.doMock('../utils/date-only', () => ({}), { virtual: !1 });
      `)).toEqual([]);
    });

    test('preserves virtual-option state in object-rest bindings and joins switch paths', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const { ignored, ...options } = { ignored: 0, virtual: true };
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const { virtual, ...options } = { virtual: true, other: 1 };
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const base = { ignored: 0, virtual: true };
        const { ignored, ...copy } = base;
        copy.virtual = false;
        jest.doMock('../utils/date-only', () => ({}), base);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        switch (0) {
          case 1:
            options.virtual = false;
            break;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        switch (x) {
          case 1:
            options.virtual = true;
          case 2:
            jest.doMock('../utils/date-only', () => ({}), options);
            break;
        }
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        switch (x) {
          case 1:
            options.virtual = false;
            break;
          default:
            options.virtual = false;
            break;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);
    });

    test('propagates helper return options, array destructuring entries, and logical assignments', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        function options() {
          return { virtual: true };
        }
        jest.doMock('../utils/date-only', () => ({}), options());
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const makeOpts = () => ({ virtual: true });
        const opts = makeOpts();
        jest.doMock('../utils/date-only', () => ({}), opts);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        function options() {
          return { virtual: false };
        }
        jest.doMock('../utils/date-only', () => ({}), options());
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const [options] = [{ virtual: true }];
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const [, ...rest] = [{ virtual: false }, { virtual: true }];
        jest.doMock('../utils/date-only', () => ({}), rest[0]);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const [options] = [{ virtual: false }];
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        options.virtual ||= true;
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        let options;
        options ??= { virtual: true };
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        const alias = options;
        alias.virtual ||= true;
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        options.virtual &&= true;
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        options.virtual &&= false;
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);
    });

    test('preserves helper exit states on conditional returns, evaluates logical virtual expressions, and tracks property deletions', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        function disable(stop) {
          if (stop) return;
          options.virtual = false;
        }
        disable(true);
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        function disable(stop) {
          if (stop) return;
          options.virtual = false;
        }
        disable(cond);
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        function disable(stop) {
          if (stop) return;
          options.virtual = false;
        }
        disable(false);
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        jest.doMock('../utils/date-only', () => ({}), { virtual: false || true });
        jest.doMock('../utils/date-only', () => ({}), { virtual: true && 1 });
        jest.doMock('../utils/date-only', () => ({}), { virtual: null ?? 'yes' });
        jest.doMock('../utils/date-only', () => ({}), { virtual: undefined ?? true });
        jest.doMock('../utils/date-only', () => ({}), { virtual: true ? 'ok' : false });
      `).map((h) => h.spec)).toEqual([
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
        '../utils/date-only',
      ]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        jest.doMock('../utils/date-only', () => ({}), { virtual: false || false });
        jest.doMock('../utils/date-only', () => ({}), { virtual: true && false });
        jest.doMock('../utils/date-only', () => ({}), { virtual: false ?? true });
        jest.doMock('../utils/date-only', () => ({}), { virtual: 0 ?? true });
        jest.doMock('../utils/date-only', () => ({}), { virtual: !(false || true) });
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        delete options.virtual;
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        const alias = options;
        delete alias.virtual;
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const a = { virtual: true };
        const b = { virtual: true };
        const chosen = cond ? a : b;
        delete chosen.virtual;
        jest.doMock('../utils/date-only', () => ({}), a);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);
    });

    test('applies finally mutations to pending return exits in helper functions', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        function enableInFinally() {
          try {
            return;
          } finally {
            options.virtual = true;
          }
        }
        enableInFinally();
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        function disableInFinally() {
          try {
            return;
          } finally {
            options.virtual = false;
          }
        }
        disableInFinally();
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        function makeOpts() {
          try {
            return { virtual: false };
          } finally {
            return { virtual: true };
          }
        }
        jest.doMock('../utils/date-only', () => ({}), makeOpts());
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        function makeSafeOpts() {
          const opts = { virtual: true };
          try {
            return opts;
          } finally {
            opts.virtual = false;
          }
        }
        jest.doMock('../utils/date-only', () => ({}), makeSafeOpts());
      `)).toEqual([]);
    });

    test('resolves helper writes against lexical declaration scope despite inner shadowing', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        function disable() { options.virtual = false; }
        {
          const options = { virtual: false };
          disable();
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        function enable() { options.virtual = true; }
        {
          const options = { virtual: false };
          enable();
          jest.doMock('../utils/date-only', () => ({}), options);
        }
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        function enable() { options.virtual = true; }
        {
          const options = { virtual: false };
          enable();
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        function disableArg(o) { o.virtual = false; }
        {
          const inner = { virtual: true };
          disableArg(inner);
          jest.doMock('../utils/date-only', () => ({}), inner);
        }
      `)).toEqual([]);
    });

    test('defers post-await helper mutations when async helper call is unawaited', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        async function laterEnable() {
          await Promise.resolve();
          options.virtual = true;
        }
        laterEnable();
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        async function syncEnableThenLaterDisable() {
          options.virtual = true;
          await Promise.resolve();
          options.virtual = false;
        }
        syncEnableThenLaterDisable();
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: false };
        async function syncEnableThenLaterDisable() {
          options.virtual = true;
          await Promise.resolve();
          options.virtual = false;
        }
        async function run() {
          await syncEnableThenLaterDisable();
          jest.doMock('../utils/date-only', () => ({}), options);
        }
        run();
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        async function asyncDisable() {
          await Promise.resolve();
          options.virtual = false;
        }
        beforeEach(async () => {
          await asyncDisable();
        });
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);
    });

    test('binds for-of variables from iterable option entries', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        for (const options of [{ virtual: true }]) {
          jest.doMock('../utils/date-only', () => ({}), options);
        }
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        for (const [spec, options] of [
          ['../utils/date-only', { virtual: false }],
          ['../utils/nonexistent-virtual-mod', { virtual: true }],
        ]) {
          jest.doMock(spec, () => ({}), options);
        }
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        for (const [spec, options] of [
          ['../utils/nonexistent-virtual-mod', { virtual: false }],
          ['../utils/date-only', { virtual: true }],
        ]) {
          jest.doMock(spec, () => ({}), options);
        }
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        for (const options of []) {
          jest.doMock('../utils/date-only', () => ({}), options);
        }
      `)).toEqual([]);
    });

    test('preserves break and continue exits in virtual-option loops', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        const stop = true;
        do {
          if (stop) break;
          options.virtual = false;
        } while (false);
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        const stop = true;
        do {
          if (stop) continue;
          options.virtual = false;
        } while (false);
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        while (true) {
          options.virtual = false;
          break;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        do {
          try {
            break;
          } finally {
            options.virtual = false;
          }
        } while (false);
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        for (let i = 0; i < 2; i += 1) {
          if (cond) break;
          options.virtual = false;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        switch (mode) {
          case 'a':
            if (cond) break;
            options.virtual = false;
            break;
          default:
            options.virtual = false;
        }
        jest.doMock('../utils/date-only', () => ({}), options);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);
    });

    test('populates helper rest parameters and spread arguments with option entries', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        function register(...args) {
          jest.doMock('../utils/date-only', () => ({}), args[0]);
        }
        register({ virtual: true });
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        function register(spec, ...[opts]) {
          jest.doMock(spec, () => ({}), opts);
        }
        register('../utils/date-only', { virtual: true });
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        function register(...args) {
          jest.doMock('../utils/date-only', () => ({}), args[0]);
        }
        register({ virtual: false });
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const pair = ['../utils/date-only', { virtual: true }];
        function reg(s, o) {
          jest.doMock(s, () => ({}), o);
        }
        reg(...pair);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);
    });

    test('propagates virtual-option entries into array iterator callbacks', () => {
      expect(checkVirtualMocksInSource(sampleTestPath, `
        [{ virtual: true }].forEach((options) => {
          jest.doMock('../utils/date-only', () => ({}), options);
        });
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        [{ virtual: false }].forEach((options) => {
          jest.doMock('../utils/date-only', () => ({}), options);
        });
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        [
          ['../utils/date-only', { virtual: false }],
          ['../utils/nonexistent-mod', { virtual: true }],
        ].forEach(([spec, opts]) => {
          jest.doMock(spec, () => ({}), opts);
        });
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        [
          ['../utils/nonexistent-mod', { virtual: false }],
          ['../utils/date-only', { virtual: true }],
        ].forEach(([spec, opts]) => {
          jest.doMock(spec, () => ({}), opts);
        });
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        [{ virtual: true }]
          .map((o) => o)
          .forEach((opts) => {
            jest.doMock('../utils/date-only', () => ({}), opts);
          });
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const options = { virtual: true };
        [false].forEach((v) => {
          options.virtual = v;
        });
        jest.doMock('../utils/date-only', () => ({}), options);
      `)).toEqual([]);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        const reg = (o) => jest.doMock('../utils/date-only', () => ({}), o);
        [{ virtual: true }].forEach(reg);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);

      expect(checkVirtualMocksInSource(sampleTestPath, `
        [{ virtual: true }].reduce((_, o) => {
          jest.doMock('../utils/date-only', () => ({}), o);
        }, null);
      `).map((h) => h.spec)).toEqual(['../utils/date-only']);
    });
  });
});
