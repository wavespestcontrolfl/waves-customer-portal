'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  PAID_SDK_BASELINE_REL,
  checkPaidSdkInSource,
  reportPaidSdkViolations,
  reportStalePaidSdkBaseline,
  checkPaidSdkBaselineGrowth,
} = require('../../scripts/lib/paid-sdk-guards');
const { runAiFenceChecks } = require('../../scripts/check-ai-fences');

const kinds = (src, rel = 'server/services/example.js') => checkPaidSdkInSource(rel, src).map((h) => h.kind);

describe('scripts/lib/paid-sdk-guards (Rule 20: no-unwrapped-paid-sdk)', () => {
  test.each([
    ['require @anthropic-ai/sdk', `const A = require('@anthropic-ai/sdk');`, ['paid-sdk-import']],
    ['require subpath @anthropic-ai/sdk/resources', `const R = require('@anthropic-ai/sdk/resources');`, ['paid-sdk-import']],
    ['require openai', `const OpenAI = require('openai');`, ['paid-sdk-import']],
    ['require @google/genai', `const G = require('@google/genai');`, ['paid-sdk-import']],
    ['require @google/generative-ai', `const G = require('@google/generative-ai');`, ['paid-sdk-import']],
    ['ESM import', `import Anthropic from '@anthropic-ai/sdk';`, ['paid-sdk-import']],
    ['dynamic import()', `async function f() { return import('openai'); }`, ['paid-sdk-import']],
    ['const-aliased require', `const PKG = '@anthropic-ai/sdk'; const A = require(PKG);`, ['paid-sdk-import']],
    ['concatenated require', `const A = require('@anthropic-ai/' + 'sdk');`, ['paid-sdk-import']],
    ['split-token concatenated require', `const A = require('open' + 'ai');`, ['paid-sdk-import']],
    ['named export function declaration with import', `export function getSdk() { return import('openai'); }`, ['paid-sdk-import']],
    ['named export const declaration with raw URL', `export const endpoint = 'https://api.openai.com/v1/responses';`, ['raw-provider-url']],
    ['two distinct SDK imports on same line counted separately', `const A = require('openai'); const B = require('@anthropic-ai/sdk');`, ['paid-sdk-import', 'paid-sdk-import']],
    ['raw Anthropic URL string', `const U = 'https://api.anthropic.com/v1/messages';`, ['raw-provider-url']],
    ['raw OpenAI URL string', `const U = 'https://api.openai.com/v1/responses';`, ['raw-provider-url']],
    ['raw OpenAI WS URL', `const U = 'wss://api.openai.com/v1/realtime';`, ['raw-provider-url']],
    ['raw Gemini template URL', 'const U = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`;', ['raw-provider-url']],
    ['concatenated raw URL', `const U = 'https://' + 'api.openai.com/v1/models';`, ['raw-provider-url']],
    ['unparseable syntax fails closed', `const A = require('@anthropic-ai/sdk' ;`, ['parse-error']],
  ])('flags %s', (_name, src, expected) => {
    expect(kinds(src)).toEqual(expected);
  });

  test.each([
    ['canonical wrapper dir server/services/llm/call.js', `const A = require('@anthropic-ai/sdk'); const U = 'https://api.openai.com/v1/responses';`, 'server/services/llm/call.js'],
    ['tests dir exempt', `const A = require('@anthropic-ai/sdk');`, 'server/tests/foo.test.js'],
    ['scripts dir exempt', `const A = require('@anthropic-ai/sdk');`, 'server/scripts/eval.js'],
    ['comment mentioning provider URL ignored', `// Do not call https://api.openai.com/v1/responses directly\nconst ok = 1;`, 'server/services/example.js'],
    ['non-provider URL allowed', `const U = 'https://api.stripe.com/v1/charges';`, 'server/services/example.js'],
    ['unrelated package with openai substring allowed', `const x = require('./openai-helpers');`, 'server/services/example.js'],
  ])('allows %s', (_name, src, rel) => {
    expect(kinds(src, rel)).toEqual([]);
  });

  test('enforces shrink-only baseline, rejects stale/invalid caps, and blocks git diff growth', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const baseline = {
        files: {
          'server/services/a.js': { 'paid-sdk-import': 1 },
          'server/services/bad.js': { 'raw-provider-url': 0 },
        },
      };
      const scanned = {};
      expect(reportPaidSdkViolations('server/services/a.js', `const A = require('@anthropic-ai/sdk');`, baseline, scanned)).toBe(0);
      expect(reportPaidSdkViolations('server/services/a.js', `const A = require('@anthropic-ai/sdk');\nconst B = require('openai');`, baseline)).toBe(1);
      expect(reportPaidSdkViolations('server/services/a.js', `const A = require('@anthropic-ai/sdk' ;`, baseline)).toBe(1);
      expect(reportStalePaidSdkBaseline(baseline, {})).toBe(2);
    } finally {
      spy.mockRestore();
    }

    const growth = checkPaidSdkBaselineGrowth(
      { files: { 'server/services/a.js': { 'paid-sdk-import': 1 } } },
      { files: { 'server/services/a.js': { 'paid-sdk-import': 2 }, 'server/services/b.js': { 'raw-provider-url': 1 } } },
    );
    expect(growth).toHaveLength(2);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'paid-sdk-fence-'));
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    const git = (...args) => execFileSync('git', args, { cwd: tmp, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      git('init', '-b', 'main');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      const basePath = path.join(tmp, PAID_SDK_BASELINE_REL);
      fs.mkdirSync(path.dirname(basePath), { recursive: true });
      fs.writeFileSync(basePath, JSON.stringify({ files: { 'server/services/a.js': { 'paid-sdk-import': 1 } } }) + '\n');
      git('add', '.');
      git('commit', '-m', 'base');
      git('checkout', '-b', 'feat/bump-paid-sdk');
      fs.writeFileSync(basePath, JSON.stringify({ files: { 'server/services/a.js': { 'paid-sdk-import': 2 } } }) + '\n');
      git('add', '.');
      git('commit', '-m', 'bump');

      const res = runAiFenceChecks({ cwd: tmp, baseRef: 'main', headRef: 'HEAD', env: cleanEnv });
      expect(res.ok).toBe(false);
      expect(res.baselineErrors.some((e) => e.includes('paidSdk[server/services/a.js.paid-sdk-import]'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
