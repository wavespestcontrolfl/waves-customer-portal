'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WCAG_TAGS, summarizeAxeResults, auditPageAccessibility } = require('../a11y');

test('summarizeAxeResults separates critical blocking violations from advisory findings', () => {
  const summary = summarizeAxeResults(
    {
      passes: [{ id: 'html-has-lang' }, { id: 'document-title' }],
      violations: [
        { id: 'label', impact: 'critical', help: 'Form elements must have labels', nodes: [{}, {}] },
        { id: 'color-contrast', impact: 'serious', help: 'Elements must meet contrast', nodes: [{}] },
      ],
    },
    '/book',
  );
  assert.equal(summary.route, '/book');
  assert.equal(summary.passes, 2);
  assert.equal(summary.totalViolations, 2);
  assert.equal(summary.blockingCount, 1);
  assert.deepEqual(summary.blocking, [
    { id: 'label', impact: 'critical', help: 'Form elements must have labels', nodes: 2 },
  ]);
  assert.deepEqual(summary.advisory, [
    { id: 'color-contrast', impact: 'serious', help: 'Elements must meet contrast', nodes: 1 },
  ]);
});

test('auditPageAccessibility passes WCAG 2.0/2.1 A/AA tags to AxeBuilder', async () => {
  let seenTags = null;
  let seenPage = null;
  class FakeBuilder {
    constructor({ page }) {
      seenPage = page;
    }

    withTags(tags) {
      seenTags = tags;
      return this;
    }

    async analyze() {
      return { passes: [{ id: 'button-name' }], violations: [] };
    }
  }
  const fakePage = { id: 'page-1' };
  const result = await auditPageAccessibility(fakePage, '/login', { Builder: FakeBuilder });
  assert.equal(seenPage, fakePage);
  assert.deepEqual(seenTags, [...WCAG_TAGS]);
  assert.equal(result.blockingCount, 0);
  assert.equal(result.passes, 1);
});
