'use strict';

/**
 * Starts one of the owner's own Claude scheduled tasks through its API trigger. It asks no model and has no API cost: the run
 * uses that Claude account's plan, so there is nothing here for the call ledger. Claude has no repeat protection on this call,
 * so a caller must never send it twice for one start. Returns the HTTP status; throws when there was no answer.
 */
async function startClaudeTask({ task, key }, text) {
  const answer = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${encodeURIComponent(task)}/fire`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'experimental-cc-routine-2026-04-01' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(20000),
  });
  return answer.status;
}

module.exports = { startClaudeTask };
