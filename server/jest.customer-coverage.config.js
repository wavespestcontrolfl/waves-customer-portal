/**
 * Customer-backend coverage gate.
 *
 * The main server suite spans staff, marketing, SEO, dispatch, and other
 * products outside this audit. This deliberately measures the customer-app
 * security and business-logic modules that have direct executable tests.
 * Route files that currently depend on broad module mocks are excluded until
 * HTTP contract tests can cover them honestly; imposing their present ~20%
 * result would create a low-value gate rather than useful protection.
 */
const { transform, transformIgnorePatterns } = require('./jest.config');

module.exports = {
  transform,
  transformIgnorePatterns,
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/tests/auth-token.test.js',
    '<rootDir>/tests/auth-logout-route.test.js',
    '<rootDir>/tests/customer-auth-resolve-bearer.test.js',
    '<rootDir>/tests/customer-refresh-session.test.js',
    '<rootDir>/tests/cancelled-portal-read-access.test.js',
    // Contact login (GATE_CONTACT_LOGIN): the contact-session allow-list,
    // admission and refresh-rotation paths in middleware/auth.js — the
    // same real-middleware harness as the cancelled read-access suite.
    '<rootDir>/tests/contact-portal-access.test.js',
    '<rootDir>/tests/autopay-eligibility.test.js',
    '<rootDir>/tests/portal-ach-add-bank.test.js',
    '<rootDir>/tests/customer-pricing-ai.test.js',
    '<rootDir>/tests/customer-pricing-ai-variants.test.js',
    '<rootDir>/tests/customer-request-photo-validation.test.js',
    '<rootDir>/tests/customer-notification-native-push.test.js',
    '<rootDir>/tests/customer-notification-push.test.js',
    // notifyAdmin's keyed dedupe (rolling window + content refresh) — the
    // admin half of notification-service.js, measured here since the
    // module is in the floor's coverage set and these are its direct tests.
    '<rootDir>/tests/notification-admin-dedupe-window.test.js',
    '<rootDir>/tests/notification-admin-dedupe-refresh.test.js',
    '<rootDir>/tests/notification-inbound-sms-read-admin.test.js',
    // Claude's-queue readers and fenced writers (Send to Claude #7498/#7546, ideas #7548).
    '<rootDir>/tests/notification-admin-claude-queue.test.js',
    // The technician copy of the bell list (techOmit, owner 2026-11-04 D1 A).
    '<rootDir>/tests/notification-admin-technician-copy.test.js',
  ],
  collectCoverage: true,
  collectCoverageFrom: [
    '<rootDir>/middleware/auth.js',
    '<rootDir>/services/autopay-eligibility.js',
    '<rootDir>/services/customer-pricing-ai.js',
    '<rootDir>/services/notification-service.js',
    '<rootDir>/utils/request-photo-validation.js',
  ],
  coverageReporters: ['text', 'json-summary'],
  // Measured 2026-07-16 baseline: 77.06 statements, 69.50 branches,
  // 84.61 functions, 81.14 lines. Rounded floors protect the baseline while
  // allowing small source-map/instrumentation differences across Node 20.
  coverageThreshold: {
    global: {
      statements: 75,
      branches: 65,
      functions: 80,
      lines: 80,
    },
  },
};
