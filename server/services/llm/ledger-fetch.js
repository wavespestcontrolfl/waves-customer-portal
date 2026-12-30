'use strict';

/**
 * One raw JSON request to a provider, recorded on the call ledger. For call
 * sites that build their own request instead of going through llm/call.js.
 * Resolves the parsed body. A non-2xx answer throws with `status` and the
 * start of the provider's text in `detail`: it is kept out of `message`,
 * because that text can quote the request.
 */
const { ledgerCall } = require('../llm-dispatch-metrics');

const DETAIL_CHARS = 240;

function ledgerFetchJson(provider, model, request, { laneId }) {
  return ledgerCall(provider, model, async () => {
    const resp = await request();
    if (resp.ok) return resp.json();
    const detail = typeof resp.text === 'function' ? await resp.text().catch(() => '') : '';
    throw Object.assign(new Error(`${provider} HTTP ${resp.status}`), { status: resp.status, detail: String(detail).slice(0, DETAIL_CHARS) });
  }, { laneId });
}

module.exports = { ledgerFetchJson };
