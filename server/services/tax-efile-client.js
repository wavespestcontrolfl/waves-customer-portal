/**
 * The e-file service's API (TaxBandits, v1.7.3: developer.taxbandits.com), for the payroll returns the portal files itself
 * (payroll-efile.js, GATE_PAYROLL_EFILE). Four calls: create a return, check it, send it to the IRS, ask its status.
 *
 * Secrets: the keys, the signature PIN and every response body stay inside this file. Errors carry a kind, an HTTP status and
 * the service's error ids, never a body. The company's name, address and tax ID live in the service's own business record,
 * named here only by its id.
 *
 * Env, read at call time: TAXBANDITS_CLIENT_ID, TAXBANDITS_CLIENT_SECRET, TAXBANDITS_USER_TOKEN, TAXBANDITS_BUSINESS_ID,
 * TAXBANDITS_SIGNATURE_PIN (the 10 digits the IRS mails for signing 94x returns), TAXBANDITS_API_BASE (default the test site,
 * https://testapi.taxbandits.com/v1.7.3, so a missing setting can never file for real).
 */
const crypto = require('crypto');

const TEST_HOST = 'testapi.taxbandits.com';
const DEFAULT_BASE = `https://${TEST_HOST}/v1.7.3`;
const REQUEST_TIMEOUT_MS = 30000;
const SAFE_ID = /^[A-Za-z0-9_.-]{1,40}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// kind: 'not_configured'; 'auth' (the keys do not work); 'credit' (the prepaid balance is too low); 'rejected' (the service
// refused the return: codes say why); 'unknown' (no clear answer: it may or may not have been taken).
class EfileError extends Error {
  constructor(kind, { status = null, codes = [] } = {}) {
    super(`E-file ${kind}${status ? ` (HTTP ${status})` : ''}${codes.length ? ` ${codes.join(', ')}` : ''}`);
    this.name = 'EfileError';
    this.kind = kind;
    this.status = status;
    this.codes = codes;
  }
}

function readConfig(env) {
  const names = ['CLIENT_ID', 'CLIENT_SECRET', 'USER_TOKEN', 'BUSINESS_ID', 'SIGNATURE_PIN'];
  const [clientId, clientSecret, userToken, businessId, pin] = names.map((name) => String(env[`TAXBANDITS_${name}`] || '').trim());
  const base = String(env.TAXBANDITS_API_BASE || DEFAULT_BASE).trim().replace(/\/+$/, '');
  let url;
  try { url = new URL(base); } catch { return null; }
  // The keys only ever go to the service's own hosts over https.
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.taxbandits.com')) return null;
  if (!clientId || !clientSecret || !userToken || !GUID.test(businessId) || !/^\d{10}$/.test(pin)) return null;
  const test = url.hostname === TEST_HOST;
  return { clientId, clientSecret, userToken, businessId, pin, base, test, oauth: `https://${test ? 'testoauth' : 'oauth'}.expressauth.net/v2/tbsauth` };
}

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function signedRequest({ clientId, clientSecret, userToken }) {
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: clientId, sub: clientId, aud: userToken, iat: Math.floor(Date.now() / 1000) })}`;
  return `${body}.${crypto.createHmac('sha256', clientSecret).update(body).digest('base64url')}`;
}

const list = (value) => (Array.isArray(value) ? value : [value]).filter(Boolean);
const codesOf = (...groups) => [...new Set(groups.flatMap(list).map((error) => String(error.Id ?? error.ErrorCode ?? '')).filter((id) => SAFE_ID.test(id)))].slice(0, 10);

const kindOf = (status) => {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'credit';
  return status === 400 || status === 422 ? 'rejected' : 'unknown';
};

async function exchange(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...options, redirect: 'error', signal: controller.signal });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch {
    throw new EfileError('unknown');
  } finally {
    clearTimeout(timer);
  }
}

// The one record of an answer: { submissionId, recordId, status, codes }. `sent`: the return is on its way or may be, so a
// refusal says nothing about the return itself and counts as no clear answer; only the status Rejected does.
function recordOf(form, { status, body }, sent) {
  const records = body?.[`Form${form}Records`] || {};
  const failed = list(records.ErrorRecords);
  const codes = codesOf(body?.Errors, ...failed.map((record) => record.Errors));
  const refuse = (kind) => { throw new EfileError(sent && kind === 'rejected' ? 'unknown' : kind, { status, codes }); };
  if (status < 200 || status >= 300) refuse(kindOf(status));
  const ruled = sent ? failed.filter((record) => record.RecordStatus) : [];
  if (!ruled.length && (failed.length || codes.length)) refuse('rejected');
  const [record = {}] = [...list(records.SuccessRecords), ...ruled];
  const complete = GUID.test(body?.SubmissionId) && GUID.test(record.RecordId) && record.RecordStatus;
  if (!complete) refuse('unknown');
  return { submissionId: body.SubmissionId, recordId: record.RecordId, status: String(record.RecordStatus), codes: codesOf(record.Errors) };
}

function createEfileClient({ fetchImpl = globalThis.fetch, env = process.env, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const config = readConfig(env);
  let token = null;
  async function call(form, method, action, { query, json, sent = false }) {
    if (!config) throw new EfileError('not_configured');
    if (!token) {
      const { status, body } = await exchange(fetchImpl, config.oauth, { method: 'GET', headers: { Authentication: signedRequest(config) } }, timeoutMs);
      if (status !== 200 || !body?.AccessToken) throw new EfileError(status === 200 ? 'unknown' : kindOf(status), { status });
      token = body.AccessToken;
    }
    const url = `${config.base}/Form${form}/${action}${query ? `?${new URLSearchParams(query)}` : ''}`;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}) };
    return recordOf(form, await exchange(fetchImpl, url, { method, headers, ...(json ? { body: JSON.stringify(json) } : {}) }, timeoutMs), sent);
  }
  const ids = ({ submissionId, recordId }) => ({ SubmissionId: submissionId, RecordIds: recordId });
  return {
    configured: Boolean(config),
    test: Boolean(config?.test),
    // `record`: { header: { TaxYr, Qtr }, data }. The business and the signature are added here.
    create: (form, { header, data }) => call(form, 'POST', 'Create', {
      json: {
        [`Form${form}Records`]: [{
          SequenceId: '1',
          ReturnHeader: {
            ReturnType: `FORM${form}`, ...header, Business: { BusinessId: config?.businessId }, IsThirdPartyDesignee: false,
            SignatureDetails: { SignatureType: 'ONLINE_SIGN_PIN', OnlineSignaturePIN: { PIN: config?.pin } },
            BusinessStatusDetails: { IsBusinessClosed: false, IsBusinessTransferred: false, IsSeasonalEmployer: false },
          },
          ReturnData: data,
        }],
      },
    }),
    validate: (form, filing) => call(form, 'GET', 'Validate', { query: ids(filing) }),
    status: (form, filing) => call(form, 'GET', 'Status', { query: ids(filing), sent: true }),
    transmit: (form, filing) => call(form, 'POST', 'Transmit', { json: { SubmissionId: filing.submissionId, RecordIds: [filing.recordId] }, sent: true }),
  };
}

module.exports = { createEfileClient, EfileError };
