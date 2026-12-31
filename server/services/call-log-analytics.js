const { etParts, parseETDateTime } = require('../utils/datetime-et');
const { isLikelyE164, isValidNanpNumber, phoneIdentityKey, toE164 } = require('../utils/phone');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const { sharedLineNumbers } = require('../config/shared-phone-lines');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { CALLER_TYPE_BY_KEY, addCallerTypeJoins, callerTypeCaseSql } = require('./call-caller-type');
const { partnerLabel, partnersOnCalls } = require('./call-referral-partner');
const { DIALED_PHONE_SQL, isPhoneOriginLead, joinFirstContactLine, sourceEvidenceForLead } = require('./lead-source-evidence');

const TIME_ZONE = 'America/New_York';

// Keep the SQL identity expression aligned with phoneIdentityKey. It is used
// in one set query for the bounded caller keys on the response page, avoiding
// one historical lookup per row.
const CALLER_DIGITS_SQL = "regexp_replace(COALESCE(h.from_phone, ''), '[^0-9]', '', 'g')";
const CALLER_KEY_SQL = `(CASE
  WHEN ${CALLER_DIGITS_SQL} = '' THEN NULL
  WHEN (${CALLER_DIGITS_SQL} ~ '^1[0-9]{10}$'
    OR (COALESCE(h.from_phone, '') NOT LIKE '+%' AND ${CALLER_DIGITS_SQL} ~ '^[0-9]{10}$'))
    THEN right(${CALLER_DIGITS_SQL}, 10)
  ELSE '+' || ${CALLER_DIGITS_SQL}
END)`;

function callableCallerKey(value) {
  const normalized = toE164(value);
  if (!isLikelyE164(normalized)) return null;
  if (String(normalized).startsWith('+1') && !isValidNanpNumber(normalized)) return null;
  return phoneIdentityKey(value);
}

function currentETMonthWindow(now = new Date()) {
  const { year, month } = etParts(now);
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const endYear = month === 12 ? year + 1 : year;
  const endMonth = month === 12 ? 1 : month + 1;
  const endExclusive = `${endYear}-${String(endMonth).padStart(2, '0')}-01`;
  return {
    timezone: TIME_ZONE,
    start,
    end_exclusive: endExclusive,
    startInstant: parseETDateTime(`${start}T00:00`),
    endInstant: parseETDateTime(`${endExclusive}T00:00`),
  };
}

function parseMetadata(row) {
  if (!row?.metadata) return {};
  if (typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(row.metadata); } catch { return {}; }
}

function registryLine(number) {
  if (!number) return null;
  return TWILIO_NUMBERS.findByNumber(number);
}

function lineName(row, registry) {
  return String(row?._source_name || registry?.label || row?.to_phone || 'Unknown line').trim();
}

function unknownEvidence(detail, basis) {
  return { kind: 'unknown', label: 'Source unknown', detail, basis };
}

function confirmedGoogleCallEvidence(row) {
  const resourceName = String(row?.google_ads_call_resource_name || '').trim();
  const aggregateConfirmed = row?._google_ads_call_confirmed === true
    || row?._google_ads_call_confirmed === 'true';
  if (resourceName || aggregateConfirmed) return {
    kind: 'google_ads',
    label: 'Google Ads',
    detail: 'Matched call report',
    basis: 'Google Ads call reporting matched this call to an ad interaction.',
  };
  // Local Services calls ring the shared Bradenton line; Google's own lead
  // list, matched to this call by phone and time, is the proof.
  if (row?._lsa_matched === true) return {
    kind: 'google_ads',
    label: 'Google LSA',
    detail: 'Matched Local Services lead',
    basis: 'Google’s Local Services lead list has this call.',
  };
  return null;
}

function secondaryDetail(kind, name, row) {
  if (kind === 'google_business') {
    return `Maps listing · ${name.replace(/^GBP\s*[—-]\s*/i, '')}`;
  }
  if (kind === 'website' && row?._source_domain) return `Website · ${row._source_domain}`;
  if (kind === 'offline') return `Offline · ${name}`;
  return name;
}

function recordedSourceEvidence(row) {
  const metadata = parseMetadata(row);
  const type = String(metadata.numberType || row?._recorded_number_type || '').trim().toLowerCase();
  if (!type || type === 'unknown') return null;
  const location = String(metadata.location || row?._recorded_location || '').trim().slice(0, 120);
  const domain = String(metadata.domain || row?._recorded_domain || '').trim().slice(0, 120);
  if (type === 'google_ads') return {
    kind: 'google_ads', label: 'Google Ads', detail: location || 'Google Ads call line',
    basis: 'When the call arrived, the dialed number was assigned to this Google Ads call placement.',
  };
  // The released Local Services line (941) 213-5010 (2026-11-23): a call it
  // already recorded keeps its Google paid label.
  if (type === 'google_lsa') return {
    kind: 'google_ads', label: 'Google LSA', detail: location || 'Local Services call line',
    basis: 'When the call arrived, the dialed number was assigned to the Google Local Services profile.',
  };
  if (type === 'facebook') return {
    kind: 'meta_ads', label: 'Meta Ads', detail: location || 'Meta Ads call line',
    basis: 'When the call arrived, the dialed number was assigned to this Meta Ads call placement.',
  };
  if (type === 'gbp_tracking') return {
    kind: 'google_business', label: 'Google Business Profile',
    detail: `Maps listing · ${(location || 'Google Business Profile').replace(/^GBP\s*[—-]\s*/i, '')}`,
    basis: 'When the call arrived, the dialed number was assigned to this Google Maps listing.',
  };
  if (['domain_tracking', 'pest_domain', 'lawn_domain'].includes(type)) {
    const number = toE164(row?.to_phone);
    if (sharedLineNumbers(TWILIO_NUMBERS).includes(number)) return null;
    return {
      kind: 'website', label: 'Website', detail: domain ? `Website · ${domain}` : (location || 'Website call line'),
      basis: 'When the call arrived, the dialed number was assigned only to this website placement.',
    };
  }
  if (type === 'van_tracking') return {
    kind: 'offline', label: 'Offline', detail: location || 'Vehicle tracking line',
    basis: 'When the call arrived, the dialed number was assigned to this offline placement.',
  };
  if (['location', 'tech_line', 'unassigned', 'internal_alert', 'customer_chat'].includes(type)) {
    return unknownEvidence(location || 'Shared company line', 'When the call arrived, this was not a line dedicated to one discovery source.');
  }
  return null;
}

/**
 * Attribution is allowed only when the dialed line itself proves the source.
 * Call timing, caller geography and extracted conversation fields never enter
 * this resolver. In particular, the hub/main and office NAP lines are shared
 * and therefore cannot prove that a call came from the website.
 */
function sourceEvidence(row) {
  // This column is written only after google-call-bridge accepts and commits
  // one real call-report match. Bridge proposals and ambiguous candidates
  // live outside this column and therefore remain unknown. A confirmed match
  // outranks the dialed line because Google call assets can use a shared
  // office number that cannot prove paid source on its own.
  const confirmedGoogle = confirmedGoogleCallEvidence(row);
  if (confirmedGoogle) return confirmedGoogle;
  const recorded = recordedSourceEvidence(row);
  if (recorded) return recorded;
  const number = toE164(row?.to_phone);
  const registry = registryLine(number);
  const sourceType = String(row?._source_type || '').toLowerCase();
  const name = lineName(row, registry);
  const sharedNumber = sharedLineNumbers(TWILIO_NUMBERS).includes(number);

  if (sourceType === 'google_ads' || registry?.type === 'google_ads') {
    return {
      kind: 'google_ads',
      label: 'Google Ads',
      detail: secondaryDetail('google_ads', name, row),
      basis: 'The dialed number is currently assigned to this Google Ads call placement.',
    };
  }
  // Only an active row proves the placement: the 2026-11-23 line was released
  // and its row turned off (20261124000000).
  if (sourceType === 'google_lsa' && row?._source_is_active === true) {
    return {
      kind: 'google_ads',
      label: 'Google LSA',
      detail: secondaryDetail('google_ads', name, row),
      basis: 'The dialed number is currently assigned to the Google Local Services profile.',
    };
  }
  if (sourceType === 'facebook' || registry?.type === 'facebook') {
    return {
      kind: 'meta_ads',
      label: 'Meta Ads',
      detail: secondaryDetail('meta_ads', name, row),
      basis: 'The dialed number is currently assigned to this Meta Ads call placement.',
    };
  }
  if (sourceType === 'gbp' || registry?.type === 'gbp_tracking') {
    return {
      kind: 'google_business',
      label: 'Google Business Profile',
      detail: secondaryDetail('google_business', name, row),
      basis: 'The dialed number is currently assigned to this Google Maps listing.',
    };
  }
  if (sourceType === 'vehicle' || registry?.type === 'van_tracking') {
    return {
      kind: 'offline',
      label: 'Offline',
      detail: secondaryDetail('offline', name, row),
      basis: 'The dialed number is currently assigned to this offline placement.',
    };
  }
  if (sharedNumber) {
    return unknownEvidence(name, 'This number is shared by the office and website, so the call’s discovery source is unknown.');
  }
  if (sourceType === 'spoke_site'
    || sourceType === 'website_organic'
    || ['domain_tracking', 'pest_domain', 'lawn_domain'].includes(registry?.type)
    || (sourceType === 'main_site' && row?._source_domain)) {
    return {
      kind: 'website',
      label: 'Website',
      detail: secondaryDetail('website', name, row),
      basis: 'The dialed number is currently assigned only to this website placement.',
    };
  }
  if (sourceType || registry) {
    return unknownEvidence(name, 'This line is registered, but it is not dedicated to one discovery source.');
  }
  return unknownEvidence('Unmapped line', 'The dialed number has no registered source assignment.');
}

/**
 * What the Calls list shows. A proven source stands as it is. An unproven call
 * says who called; why its source is unproven stays in the basis.
 */
function displayEvidence(row) {
  const evidence = sourceEvidence(row);
  const caller = evidence.kind === 'unknown' ? CALLER_TYPE_BY_KEY.get(row?._caller_type) : null;
  if (!caller) return evidence;
  return {
    ...evidence,
    caller_type: caller.key,
    label: caller.label,
    detail: null,
    basis: `${caller.basis} ${evidence.basis}`,
  };
}

// One deterministic source row per phone. Historical seed reruns did not put a
// UNIQUE constraint on lead_sources.twilio_phone_number, so joining the table
// directly could duplicate calls and inflate both the list and monthly totals.
function sourceRegistryQuery(conn) {
  return conn('lead_sources')
    .distinctOn('twilio_phone_number')
    .whereNotNull('twilio_phone_number')
    .select('twilio_phone_number', 'name', 'source_type', 'domain', 'landing_page_url', 'is_active')
    .orderBy('twilio_phone_number', 'asc')
    .orderByRaw('is_active DESC NULLS LAST, updated_at DESC NULLS LAST, id ASC');
}

// Everything the source columns and the source sort read. Each join adds at
// most one row per call (lsa_leads.call_log_id is unique).
function addSourceRegistryJoin(query, conn) {
  const joined = query
    .leftJoin(sourceRegistryQuery(conn).as('call_source'), 'cl.to_phone', 'call_source.twilio_phone_number')
    .leftJoin('lsa_leads as lsa_call', 'lsa_call.call_log_id', 'cl.id');
  return addCallerTypeJoins(joined, conn);
}

function sourceSelectColumns(conn) {
  return [
    'call_source.name as _source_name',
    'call_source.source_type as _source_type',
    'call_source.domain as _source_domain',
    'call_source.landing_page_url as _source_landing_page_url',
    conn.raw('call_source.is_active as _source_is_active'),
    conn.raw('(lsa_call.call_log_id IS NOT NULL) as _lsa_matched'),
    conn.raw(`${callerTypeCaseSql('key')} as _caller_type`),
  ];
}

function stripPrivateSourceColumns(row) {
  const clean = { ...row };
  delete clean._source_name;
  delete clean._source_type;
  delete clean._source_domain;
  delete clean._source_landing_page_url;
  delete clean._source_is_active;
  delete clean._google_ads_call_confirmed;
  delete clean._lsa_matched;
  delete clean._caller_type;
  return clean;
}

function sourceSortExpression(conn) {
  const shared = sharedLineNumbers(TWILIO_NUMBERS);
  const google = Object.values(TWILIO_NUMBERS.paidTracking).filter((line) => line.source === 'google_ads').map((line) => line.number);
  const meta = Object.values(TWILIO_NUMBERS.paidTracking).filter((line) => line.source === 'facebook').map((line) => line.number);
  const gbp = Object.values(TWILIO_NUMBERS.gbpTracking).map((line) => line.number);
  const websites = [
    ...TWILIO_NUMBERS.domainTracking,
    ...TWILIO_NUMBERS.lawnDomainTracking,
  ].map((line) => line.number).filter((number) => !shared.includes(number));
  const offline = [TWILIO_NUMBERS.tracking.vanWrap.number];
  const marks = (values) => values.map(() => '?').join(', ');
  const callerLabel = callerTypeCaseSql('label');
  return conn.raw(`CASE
    WHEN cl.direction = 'outbound' THEN 'Outbound call'
    WHEN NULLIF(BTRIM(cl.google_ads_call_resource_name), '') IS NOT NULL THEN 'Google Ads'
    WHEN lsa_call.call_log_id IS NOT NULL THEN 'Google LSA'
    WHEN cl.metadata->>'numberType' = 'google_ads' THEN 'Google Ads'
    WHEN cl.metadata->>'numberType' = 'google_lsa' THEN 'Google LSA'
    WHEN cl.metadata->>'numberType' = 'facebook' THEN 'Meta Ads'
    WHEN cl.metadata->>'numberType' = 'gbp_tracking' THEN 'Google Business Profile'
    WHEN cl.metadata->>'numberType' = 'van_tracking' THEN 'Offline'
    WHEN cl.metadata->>'numberType' IN ('location', 'tech_line', 'unassigned', 'internal_alert', 'customer_chat') THEN ${callerLabel}
    WHEN cl.metadata->>'numberType' IN ('domain_tracking', 'pest_domain', 'lawn_domain')
      AND cl.to_phone NOT IN (${marks(shared)}) THEN 'Website'
    WHEN cl.to_phone IN (${marks(google)}) OR call_source.source_type = 'google_ads' THEN 'Google Ads'
    WHEN call_source.source_type = 'google_lsa' AND call_source.is_active IS TRUE THEN 'Google LSA'
    WHEN cl.to_phone IN (${marks(meta)}) OR call_source.source_type = 'facebook' THEN 'Meta Ads'
    WHEN cl.to_phone IN (${marks(gbp)}) OR call_source.source_type = 'gbp' THEN 'Google Business Profile'
    WHEN cl.to_phone IN (${marks(offline)}) OR call_source.source_type = 'vehicle' THEN 'Offline'
    WHEN cl.to_phone IN (${marks(shared)}) THEN ${callerLabel}
    WHEN cl.to_phone IN (${marks(websites)})
      OR call_source.source_type IN ('spoke_site', 'website_organic')
      OR (call_source.source_type = 'main_site' AND call_source.domain IS NOT NULL)
      THEN 'Website'
    ELSE ${callerLabel}
  END`, [...shared, ...google, ...meta, ...gbp, ...offline, ...shared, ...websites]);
}

function applyCallListOrder(query, conn, { sort, order } = {}) {
  const direction = String(order || '').toLowerCase() === 'asc' ? 'asc' : 'desc';
  if (sort === 'source') {
    query.orderBy(sourceSortExpression(conn), direction)
      .orderByRaw(`COALESCE(call_source.name, cl.to_phone) ${direction}`)
      .orderBy('cl.created_at', 'desc')
      .orderBy('cl.id', 'desc');
    return query;
  }
  return query.orderBy('cl.created_at', direction).orderBy('cl.id', direction);
}

async function loadCallerHistory(conn, calls) {
  const keys = [...new Set(calls
    .filter((call) => call.direction === 'inbound')
    .map((call) => callableCallerKey(call.from_phone))
    .filter(Boolean))];
  if (!keys.length) return new Map();

  const rows = await conn('call_log as h')
    .where('h.direction', 'inbound')
    .modify((qb) => whereNotSandboxCall(qb, 'h.source'))
    .whereRaw(`${CALLER_KEY_SQL} = ANY(?::text[])`, [keys])
    .select(
      conn.raw(`${CALLER_KEY_SQL} as caller_key`),
      conn.raw('(array_agg(h.id ORDER BY h.created_at ASC, h.id ASC))[1] as first_call_id'),
    )
    .groupByRaw(CALLER_KEY_SQL);
  return new Map(rows.map((row) => [row.caller_key, String(row.first_call_id)]));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Stamps are provisional while a processor owns the call. Match the settled
// predicate used by admin-leads and call attribution: token NULL plus status
// processed (or legacy NULL). An operator unlink and conflicting origin/relay
// stamps fail closed instead of falling through to a possibly repointed SID.
function leadLinkage(row) {
  const metadata = parseMetadata(row);
  // A durable non-lead verdict can retain a CallSid (and, transiently, a
  // retired stamp), but it must not present that CRM row as this call's
  // confirmed acquisition. google-call-bridge applies the same veto before
  // attributing a settled report match.
  if (metadata.no_attribution === true) return { kind: 'blocked', reason: 'no_attribution' };
  const hasOverride = Object.prototype.hasOwnProperty.call(metadata, 'customer_link_override');
  const override = hasOverride && metadata.customer_link_override && typeof metadata.customer_link_override === 'object'
    ? metadata.customer_link_override : null;
  if (hasOverride && !String(override?.customer_id || '').trim()) return { kind: 'blocked', reason: 'operator_unlinked' };

  const status = row?.processing_status == null ? null : String(row.processing_status).toLowerCase();
  if (row?.processing_token != null || (status !== null && status !== 'processed')) {
    return { kind: 'blocked', reason: 'call_unsettled' };
  }

  const rawIds = [metadata.lead_id, metadata.relay_lead_id]
    .filter((value) => value !== null && value !== undefined && String(value).trim() !== '')
    .map(String);
  if (rawIds.some((id) => !UUID_RE.test(id))) return { kind: 'blocked', reason: 'invalid_stamp' };
  const ids = [...new Set(rawIds)];
  if (ids.length > 1) return { kind: 'blocked', reason: 'conflicting_stamps' };
  const ownerId = hasOverride ? String(override.customer_id) : (row?.customer_id ? String(row.customer_id) : null);
  if (ids.length === 1) return { kind: 'stamped', leadId: ids[0], ownerId };
  return row?.twilio_call_sid ? { kind: 'sid', sid: row.twilio_call_sid, ownerId } : { kind: 'none', ownerId };
}

function relatedLeadId(row) {
  const linkage = leadLinkage(row);
  return linkage.kind === 'stamped' ? linkage.leadId : null;
}

function leadMatchesOwner(lead, linkage) {
  return !!lead && !(linkage.ownerId && lead.customer_id && String(linkage.ownerId) !== String(lead.customer_id));
}

// The linked lead with what sourceEvidenceForLead reads, joined as on the
// Leads screen.
function relatedLeadQuery(conn) {
  return joinFirstContactLine(conn('leads').leftJoin('lead_sources', 'leads.lead_source_id', 'lead_sources.id'))
    .whereNull('leads.deleted_at')
    .select(
      'leads.*',
      'lead_sources.name as source_name',
      'lead_sources.source_type',
      'lead_sources.channel as source_channel',
      conn.raw(`${DIALED_PHONE_SQL} as dialed_phone`),
    );
}

async function loadRelatedLeads(conn, calls) {
  const linkageByCall = new Map(calls.map((call) => [call.id, leadLinkage(call)]));
  const stampedIds = [...new Set([...linkageByCall.values()]
    .filter((linkage) => linkage.kind === 'stamped')
    .map((linkage) => linkage.leadId))];
  const stampedRows = stampedIds.length
    ? await relatedLeadQuery(conn).whereIn('leads.id', stampedIds)
    : [];
  const stampedById = new Map(stampedRows.map((row) => [String(row.id), row]));

  const unstampedSids = [...new Set([...linkageByCall.values()]
    .filter((linkage) => linkage.kind === 'sid')
    .map((linkage) => linkage.sid))];
  const sidRows = unstampedSids.length
    ? await relatedLeadQuery(conn).whereIn('leads.twilio_call_sid', unstampedSids)
    : [];
  const bySid = new Map();
  for (const lead of sidRows) {
    const list = bySid.get(lead.twilio_call_sid) || [];
    list.push(lead);
    bySid.set(lead.twilio_call_sid, list);
  }

  const result = new Map();
  for (const call of calls) {
    const linkage = linkageByCall.get(call.id);
    let lead = null;
    if (linkage.kind === 'stamped') lead = stampedById.get(String(linkage.leadId));
    if (linkage.kind === 'sid') {
      const candidates = bySid.get(linkage.sid) || [];
      if (candidates.length === 1) [lead] = candidates;
    }
    if (!leadMatchesOwner(lead, linkage)) lead = null;
    result.set(call.id, lead || null);
  }
  return result;
}

const isUnproven = (row) => row.direction === 'inbound' && sourceEvidence(row).kind === 'unknown';

function firstCallId(call, firstCallByKey) {
  const callerKey = call.direction === 'inbound' ? callableCallerKey(call.from_phone) : null;
  return callerKey ? firstCallByKey.get(callerKey) || null : null;
}

// The caller's first call on file, when it is an earlier one.
async function loadEarlierFirstCalls(conn, calls, firstCallByKey) {
  const ids = [...new Set(calls
    .map((call) => [String(call.id), firstCallId(call, firstCallByKey)])
    .filter(([id, firstId]) => firstId && firstId !== id)
    .map(([, firstId]) => firstId))];
  if (!ids.length) return new Map();
  const rows = await addSourceRegistryJoin(conn('call_log as cl'), conn)
    .whereIn('cl.id', ids)
    .select('cl.id', 'cl.to_phone', 'cl.metadata', 'cl.google_ads_call_resource_name', 'cl.created_at', ...sourceSelectColumns(conn));
  return new Map(rows.map((row) => [String(row.id), row]));
}

// A linked lead's own proof. A lead that began with a call or text can carry the
// evidence of a later website visit, which says nothing about how the caller
// first came; a lead that began online counts only if it began before the call.
function leadOrigin(lead, call) {
  if (!lead) return null;
  const at = new Date(lead.first_contact_at || lead.created_at);
  const phoneOrigin = isPhoneOriginLead(lead);
  if (!phoneOrigin && !(at < new Date(call.created_at))) return null;
  return { at, evidence: sourceEvidenceForLead(phoneOrigin ? { ...lead, extracted_data: null } : lead) };
}

/**
 * How the caller first came to Waves, for calls that prove no source
 * themselves: the earlier of their first call to a dedicated line and the
 * linked lead's verified evidence. It is shown beside the call and never as
 * proof for it.
 */
async function loadOriginalSources(conn, calls, firstCallByKey, leadByCall) {
  const unproven = calls.filter(isUnproven);
  const firstCalls = await loadEarlierFirstCalls(conn, unproven, firstCallByKey);
  return new Map(unproven.map((call) => {
    const firstId = firstCallId(call, firstCallByKey);
    const firstCall = firstId === String(call.id) ? null : firstCalls.get(firstId);
    const [origin] = [
      firstCall && { at: new Date(firstCall.created_at), evidence: sourceEvidence(firstCall) },
      leadOrigin(leadByCall.get(call.id), call),
    ].filter((entry) => entry && entry.evidence.kind !== 'unknown')
      .sort((a, b) => a.at - b.at);
    return [call.id, origin ? origin.evidence : null];
  }));
}

async function decorateCalls(conn, calls) {
  const [firstCallByKey, leadByCall, partnerByCall] = await Promise.all([
    loadCallerHistory(conn, calls),
    loadRelatedLeads(conn, calls),
    partnersOnCalls(calls, conn),
  ]);
  const originByCall = await loadOriginalSources(conn, calls, firstCallByKey, leadByCall);
  return calls.map((raw) => {
    const firstId = firstCallId(raw, firstCallByKey);
    const lead = leadByCall.get(raw.id);
    return {
      ...stripPrivateSourceColumns(raw),
      caller_history: firstId ? (String(raw.id) === firstId ? 'first' : 'returning') : null,
      source_evidence: displayEvidence(raw),
      original_source: originByCall.get(raw.id) || null,
      related_lead: lead ? { id: lead.id, status: lead.status || null } : null,
      partner_name: partnerLabel(partnerByCall.get(raw.id)),
    };
  });
}

// One line of the month summary. New leads are counted by source, using the
// source they first came from when this call proves none; every other unproven
// call is counted by who called.
function monthGroup(row, originByCall) {
  const evidence = displayEvidence(row);
  const segment = row._caller_type === 'new_lead' ? 'new_lead' : 'other';
  if (!evidence.caller_type) return { segment, kind: evidence.kind, label: evidence.label, detail: evidence.detail };
  if (segment === 'other') return { segment, kind: 'unknown', caller_type: evidence.caller_type, label: evidence.label, detail: '' };
  const origin = originByCall.get(row.id);
  if (origin) return { segment, kind: origin.kind, label: origin.label, detail: ['Originally', origin.detail].filter(Boolean).join(' · ') };
  const { kind, label, detail } = sourceEvidence(row);
  return { segment, kind, label, detail: `Dialed line · ${detail}` };
}

function shapeCurrentMonthRows(rows, window, originByCall = new Map()) {
  const groups = new Map();
  for (const row of rows) {
    const group = monthGroup(row, originByCall);
    const key = [group.segment, group.kind, group.label, group.detail].join('\u0000');
    const existing = groups.get(key);
    if (existing) existing.count += 1;
    else groups.set(key, { ...group, count: 1 });
  }
  return {
    timezone: window.timezone,
    start: window.start,
    end_exclusive: window.end_exclusive,
    total: rows.length,
    sources: [...groups.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label) || a.detail.localeCompare(b.detail)),
  };
}

async function loadMonthOrigins(conn, rows) {
  const ids = rows.filter((row) => row._caller_type === 'new_lead' && sourceEvidence(row).kind === 'unknown').map((row) => row.id);
  if (!ids.length) return new Map();
  const calls = await conn('call_log as cl').whereIn('cl.id', ids).select(
    'cl.id', 'cl.direction', 'cl.from_phone', 'cl.to_phone', 'cl.created_at', 'cl.metadata',
    'cl.customer_id', 'cl.twilio_call_sid', 'cl.processing_status', 'cl.processing_token',
  );
  const [firstCallByKey, leadByCall] = await Promise.all([loadCallerHistory(conn, calls), loadRelatedLeads(conn, calls)]);
  return loadOriginalSources(conn, calls, firstCallByKey, leadByCall);
}

async function loadCurrentMonth(conn, now = new Date()) {
  const window = currentETMonthWindow(now);
  const query = conn('call_log as cl')
    .where('cl.direction', 'inbound')
    .where('cl.created_at', '>=', window.startInstant)
    .where('cl.created_at', '<', window.endInstant)
    .modify((qb) => whereNotSandboxCall(qb, 'cl.source'));
  const rows = await addSourceRegistryJoin(query, conn).select(
    'cl.id',
    'cl.to_phone',
    ...sourceSelectColumns(conn),
    conn.raw("(NULLIF(BTRIM(cl.google_ads_call_resource_name), '') IS NOT NULL) as _google_ads_call_confirmed"),
    conn.raw("cl.metadata->>'numberType' as _recorded_number_type"),
    conn.raw("cl.metadata->>'location' as _recorded_location"),
    conn.raw("cl.metadata->>'domain' as _recorded_domain"),
  );
  return shapeCurrentMonthRows(rows, window, await loadMonthOrigins(conn, rows));
}

module.exports = {
  addSourceRegistryJoin,
  applyCallListOrder,
  decorateCalls,
  loadCurrentMonth,
  loadRelatedLeads,
  sourceEvidence,
  sourceSelectColumns,
  _private: {
    CALLER_KEY_SQL,
    callableCallerKey,
    currentETMonthWindow,
    displayEvidence,
    leadLinkage,
    leadMatchesOwner,
    relatedLeadId,
    shapeCurrentMonthRows,
    sourceRegistryQuery,
    sourceSortExpression,
    stripPrivateSourceColumns,
  },
};
