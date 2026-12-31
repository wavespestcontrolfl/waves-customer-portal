/**
 * The writer agent's FAQ rule must match the publish guard: content-guardrails blocks a post with an FAQ section on
 * an FAQ-blocked service, so a prompt that always asks for one writes posts that can never publish.
 */

jest.mock('../models/db', () => jest.fn());

const guardrails = require('../services/content/content-guardrails');
const { WRITER_AGENT_CONFIG } = require('../services/content/agents/writer-agent-config');

describe('writer-agent-config FAQ policy (autonomous supporting blogs)', () => {
  const system = WRITER_AGENT_CONFIG.system;

  test('system prompt carries a binding FAQ POLICY block', () => {
    expect(system).toContain('FAQ POLICY');
    expect(system).toContain('must contain NO FAQ section');
  });

  test('FAQ POLICY lists every blocked service id from content-guardrails (single source of truth)', () => {
    for (const id of guardrails.FAQ_BLOCKED_SERVICES) {
      expect(system).toContain(id);
    }
  });

  test('supporting-blog FAQ requirement is conditional on the policy, not unconditional', () => {
    expect(system).toMatch(/UNLESS the FAQ POLICY below blocks it[\s\S]*Frequently Asked Questions/);
  });

  test('city-service FAQ instruction is also subject to the policy', () => {
    expect(system).toMatch(/FAQ from customer_signal \(subject to the FAQ\s+POLICY below\)/);
  });
});
