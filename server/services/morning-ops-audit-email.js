'use strict';

/**
 * 5:30 AM ET Morning Ops & Money Audit Email (owner 2026-12-19).
 *
 * One internal email to contact@wavespestcontrol.com covering money, billing,
 * schedule hygiene, holds, ads/leads, crons/spend, and (on Fridays) supplies
 * auto-order + weekly bell/ads hygiene. Zero customer comms, $0 API spend,
 * Day-1 baseline + NEW-only delta persisted in system_settings, plus the top 3
 * old dollar items every day (STILL OPEN, owner 2026-12-19), idempotent per
 * ET day via ops_email_send_state ('morning-ops-audit-email').
 *
 * Kill switch: MORNING_OPS_AUDIT_EMAIL_DISABLED=1.
 */
const db = require('../models/db');
const logger = require('./logger');
const sendgrid = require('./sendgrid-mail');
const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
const { etDateString, formatETDayDate, formatETTime } = require('../utils/datetime-et');
const { runMorningOpsChecks } = require('./morning-ops-audit-checks');
const { alertAuditLines } = require('./morning-ops-alert-audit');
const { agentAuditLines } = require('./morning-ops-agent-audit');
const { numberSection } = require('./number-checks');
const { emailTitle: lsaTitle } = require('./ads/lsa-simulation');
const { loadNightWorkerLines } = require('./night-worker-lines');
const { loadAgentLines } = require('./agent-lines');
const { readDashboard } = require('./dashboard-reader');

const SEND_MARKER_KEY = 'morning-ops-audit-email';
const AUTO_DISPATCH_MARKER_KEY = 'auto-dispatch-audit-email';
const STATE_KEY = 'morning_ops_audit.state';
const MAX_PER_BUCKET = 5;
const TOP_STANDING = 3;

const isDisabled = () => ['1', 'true', 'on']
  .includes(String(process.env.MORNING_OPS_AUDIT_EMAIL_DISABLED || '').toLowerCase());
const recipientEmail = () => process.env.MORNING_OPS_AUDIT_EMAIL || 'contact@wavespestcontrol.com';
const fromEmail = () => process.env.SENDGRID_FROM_EMAIL || 'contact@wavespestcontrol.com';
const FROM_NAME = process.env.SENDGRID_FROM_NAME || 'Waves Pest Control';
const portalUrl = () => (process.env.ADMIN_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtDollars = (n) => `$${Math.round(Number(n || 0)).toLocaleString('en-US')}`;

async function alreadySentToday(conn, todayEt) {
  const row = await conn('ops_email_send_state').where({ email_key: SEND_MARKER_KEY }).first('last_sent_at');
  return Boolean(row?.last_sent_at && etDateString(new Date(row.last_sent_at)) === todayEt);
}

async function stampSentToday(conn, nowDate) {
  await conn('ops_email_send_state')
    .insert({ email_key: SEND_MARKER_KEY, last_sent_at: nowDate, updated_at: nowDate })
    .onConflict('email_key')
    .merge({ last_sent_at: nowDate, updated_at: nowDate });
}

async function loadAutoDispatchCrossCheck(conn, todayEt) {
  try {
    const row = await conn('ops_email_send_state').where({ email_key: AUTO_DISPATCH_MARKER_KEY }).first('last_sent_at');
    if (!row?.last_sent_at) return 'Auto-Dispatch email: MISSING';
    const dt = new Date(row.last_sent_at);
    return etDateString(dt) === todayEt
      ? `Auto-Dispatch email sent ${formatETTime(dt)} ET`
      : 'Auto-Dispatch email: MISSING today';
  } catch {
    return 'Auto-Dispatch email: status unavailable';
  }
}

async function loadBaselineState(conn) {
  try {
    const row = await conn('system_settings').where({ key: STATE_KEY }).first('value');
    if (!row?.value) return null;
    const parsed = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    logger.warn(`[morning-ops-audit] state read failed (${err.code || err.name || 'error'})`);
    return { unreadable: true, seenKeys: [] };
  }
}

async function saveBaselineState(conn, state) {
  try {
    await conn('system_settings')
      .insert({
        key: STATE_KEY,
        value: JSON.stringify(state),
        category: 'ops',
        description: 'Morning Ops & Money Audit Day-1 baseline and seen item keys',
      })
      .onConflict('key')
      .merge({ value: JSON.stringify(state) });
  } catch (err) {
    logger.warn(`[morning-ops-audit] state save failed (${err.code || err.name || 'error'})`);
  }
}

function itemDollarValue(item) {
  const n = Number(item?.dollarImpact || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function displayRank(item) {
  const dollars = itemDollarValue(item);
  if (item?.priorityPin) return 4;
  if (item?.urgent48h && dollars > 0) return 3;
  if (dollars > 0) return 2;
  if (item?.urgent48h) return 1;
  return 0;
}

function sortDisplayPriority(a, b) {
  return (displayRank(b) - displayRank(a)) || (itemDollarValue(b) - itemDollarValue(a));
}

function backlogOf(rest) {
  return { oldBacklogCount: rest.length, oldBacklogDollars: rest.reduce((sum, i) => sum + itemDollarValue(i), 0) };
}

// What the owner has seen of an item: each bill or visit of a grouped line on its own, so one that is settled does not make the
// rest look new.
const seenKeysOf = (item) => (item.ids ? item.ids.map((id) => `${item.key.split(':')[0]}#${id}`) : [item.key]);

function selectSurfacedItems(allItems, priorState) {
  const sortStanding = (a, b) => itemDollarValue(b) - itemDollarValue(a);
  // alwaysOpen: a wait with no dollars (a review with no reply) stays in STILL OPEN until it is handled.
  const waits = allItems.filter((i) => i.alwaysOpen);
  const listed = allItems.filter((i) => !i.alwaysOpen);
  if (!priorState || !Array.isArray(priorState.seenKeys)) {
    const urgent = listed.filter((i) => i.urgent48h).sort(sortDisplayPriority);
    const standing = listed.filter((i) => !i.urgent48h).sort(sortStanding);
    const surfaced = [...urgent, ...standing.slice(0, TOP_STANDING)].sort(sortDisplayPriority);
    return { isDay1: true, surfaced, stillOpen: waits, ...backlogOf(standing.slice(TOP_STANDING)) };
  }
  const seen = new Set(priorState.seenKeys);
  const isOld = (i) => seenKeysOf(i).every((key) => seen.has(key)) && !i.urgent48h;
  const surfaced = listed.filter((i) => !isOld(i)).sort(sortDisplayPriority);
  const old = listed.filter(isOld).sort(sortStanding);
  const topOld = old.filter((i) => itemDollarValue(i) > 0).slice(0, TOP_STANDING);
  return { isDay1: false, surfaced, stillOpen: [...topOld, ...waits], ...backlogOf(old.slice(topOld.length)) };
}

function formatBacklogLine({ isDay1, oldBacklogCount, oldBacklogDollars }) {
  if (oldBacklogCount === 0) return null;
  const dollars = oldBacklogDollars > 0 ? ` · ${fmtDollars(oldBacklogDollars)}` : '';
  return `Old backlog: ${oldBacklogCount} standing (${isDay1 ? 'Day-1 baseline saved' : 'unchanged'})${dollars}`;
}

function buildSubject({ brokenCount, surfacedCount, totalDollars, missedAgents = 0, nowDate }) {
  const dayLabel = formatETDayDate(nowDate).replace(',', '');
  let raw;
  if (brokenCount > 0) raw = `CHECK BROKE · ${brokenCount} failed · ${dayLabel}`;
  else if (surfacedCount > 0 && totalDollars > 0) raw = `FIX ${surfacedCount} · ${fmtDollars(totalDollars)} open · ${dayLabel}`;
  else if (surfacedCount > 0) raw = `FIX ${surfacedCount} · ${dayLabel}`;
  else if (missedAgents > 0) raw = `DID NOT RUN · ${missedAgents} agent${missedAgents === 1 ? '' : 's'} · ${dayLabel}`;
  else raw = `OK · 0 new issues · ${dayLabel}`;
  return raw.length <= 45 ? raw : raw.slice(0, 45);
}

function formatHoldLine(oldestHold, nowDate) {
  if (!oldestHold?.created_at) return null;
  const hrs = Math.max(1, Math.round((nowDate.getTime() - new Date(oldestHold.created_at).getTime()) / 3600000));
  const age = hrs >= 48 ? `${Math.round(hrs / 24)}d` : `${hrs}h`;
  return `OLDEST UNHANDLED HOLD: ${oldestHold.category || 'hold'} open ${age}`;
}

function renderItemLineHtml(item, base) {
  const href = item.link ? `${base}${item.link}` : `${base}/admin/dispatch`;
  return `<p style="margin:0 0 10px;font-size:16px;line-height:1.45;"><strong>${esc(item.title)}</strong><br><span style="color:#475569;">${esc(item.detail || '')}</span> · <a href="${esc(href)}" style="color:#0f4c81;">Open</a></p>`;
}

function renderSection(heading, list, total, base) {
  if (list.length === 0) return { text: [], html: [] };
  const extra = total > list.length ? `+${total - list.length} more in portal` : null;
  return {
    text: ['', `${heading} (${total}):`, ...list.map((i) => `- ${i.title}: ${i.detail || ''}`), ...(extra ? [`  (${extra})`] : [])],
    html: [
      `<h3 style="margin:18px 0 8px;font-size:15px;letter-spacing:0.04em;color:#0f172a;">${esc(heading)} (${total})</h3>`,
      ...list.map((i) => renderItemLineHtml(i, base)),
      ...(extra ? [`<p style="margin:0 0 10px;font-size:14px;color:#64748b;">${esc(extra)}</p>`] : []),
    ],
  };
}

function renderLinesBlock(title, lines, color = '#0f172a') {
  if (!lines.length) return { text: [], html: [] };
  return {
    text: ['', `${title}:`, ...lines.map((l) => `- ${l}`)],
    html: [
      `<h3 style="margin:18px 0 8px;font-size:15px;color:${color};">${esc(title)}</h3>`,
      ...lines.map((l) => `<p style="margin:0 0 6px;color:${color};">${esc(l)}</p>`),
    ],
  };
}

const renderAgentLines = (sections = []) => sections.map((section) => renderLinesBlock(section.title, section.lines));

function renderQuietBody({ subject, backlogLine, footerLine, agentLines, agentAudit, alertAudit, lsaSimulation, lsaHeading }) {
  const blocks = [...renderAgentLines(agentLines), renderLinesBlock('AGENTS', agentAudit), renderLinesBlock('ALERTS AND REPLIES', alertAudit), renderLinesBlock(lsaHeading, lsaSimulation)];
  const recapBlock = { text: blocks.flatMap((b) => b.text), html: blocks.flatMap((b) => b.html) };
  const text = [subject, ...recapBlock.text, ...(backlogLine ? ['', backlogLine] : []), ...(recapBlock.text.length ? [''] : []), footerLine].join('\n');
  const html = `<div style="max-width:600px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:16px;line-height:1.5;color:#0f172a;"><p><strong>${esc(subject)}</strong></p>${recapBlock.html.join('\n')}${backlogLine ? `<p style="color:#475569;">${esc(backlogLine)}</p>` : ''}<p style="font-size:14px;color:#64748b;">${esc(footerLine)}</p></div>`;
  return { text, html };
}

function renderFullBody({ subject, nightLines, agentLines, adamAll, officeAll, stillOpen, oldestHoldLine, agentAudit, alertAudit, lsaSimulation, lsaHeading, fridaySupplies, fridayHygiene, brokenChecks, backlogLine, footerLine }) {
  const base = portalUrl();
  const blocks = [
    renderSection('ADAM DECIDES', adamAll.slice(0, MAX_PER_BUCKET), adamAll.length, base),
    renderSection('OFFICE (VIRGINIA) DOES', officeAll.slice(0, MAX_PER_BUCKET), officeAll.length, base),
    renderSection('STILL OPEN', stillOpen, stillOpen.length, base),
    renderLinesBlock(lsaHeading, lsaSimulation),
    renderLinesBlock('FRIDAY SUPPLIES', fridaySupplies),
    renderLinesBlock('WEEKLY BELL & ADS HYGIENE', fridayHygiene),
    renderLinesBlock('CHECK BROKE', brokenChecks.map((c) => `${c.label} (${c.error})`), '#b91c1c'),
  ];
  const agents = renderLinesBlock('AGENTS', agentAudit);
  const audit = renderLinesBlock('ALERTS AND REPLIES', alertAudit);
  const night = renderLinesBlock('NIGHT WORKER: READY FOR YOU (nothing was sent)', nightLines);
  const left = renderAgentLines(agentLines);
  const textParts = [
    subject, ...left.flatMap((b) => b.text), ...night.text, ...blocks[0].text, ...blocks[1].text, ...blocks[2].text,
    ...(oldestHoldLine ? ['', oldestHoldLine] : []),
    ...agents.text, ...audit.text, ...blocks[3].text, ...blocks[4].text, ...blocks[5].text, ...blocks[6].text,
    ...(backlogLine ? ['', backlogLine] : []), '', footerLine,
  ];
  const htmlParts = [
    '<div style="max-width:600px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:16px;line-height:1.5;color:#0f172a;">',
    `<p style="margin:0 0 12px;font-size:18px;"><strong>${esc(subject)}</strong></p>`,
    ...left.flatMap((b) => b.html), ...night.html, ...blocks[0].html, ...blocks[1].html, ...blocks[2].html,
    ...(oldestHoldLine ? [`<p style="margin:14px 0;padding:10px 12px;background:#fef3c7;border-left:4px solid #d97706;"><strong>${esc(oldestHoldLine)}</strong></p>`] : []),
    ...agents.html, ...audit.html, ...blocks[3].html, ...blocks[4].html, ...blocks[5].html, ...blocks[6].html,
    ...(backlogLine ? [`<p style="margin:16px 0 4px;font-size:14px;color:#475569;">${esc(backlogLine)}</p>`] : []),
    `<p style="margin:6px 0 0;font-size:14px;color:#64748b;">${esc(footerLine)}</p></div>`,
  ];
  return { text: textParts.join('\n'), html: htmlParts.join('\n') };
}

const metaOf = (checks, key) => checks.find((c) => c.key === key)?.meta || {};

// The subject and the AGENTS block must agree with the agent lines: no "OK" and no "every agent ran" over one that did not.
function agentNeeds(agentLines = []) {
  const count = (need) => agentLines.filter((section) => section.need === need).length;
  return { fix: count('fix'), missed: count('missed'), broken: count('broken') };
}

const withMissed = (checks, extra) => (extra ? checks.map((c) => (c.key === 'agents_missed' ? { ...c, meta: { ...c.meta, missed: (c.meta?.missed || 0) + extra } } : c)) : checks);

function extractMetaLines(checks, isFriday, nowDate) {
  const oldestHoldLine = formatHoldLine(metaOf(checks, 'holds_promises_comms').oldestHold, nowDate);
  const lsaSimulation = metaOf(checks, 'ads_and_leads').lsaSimulation || [];
  const fridaySupplies = isFriday ? (metaOf(checks, 'friday_supplies_audit').lines || []) : [];
  const fridayHygiene = isFriday ? (metaOf(checks, 'friday_bell_ads_hygiene').lines || []) : [];
  const missedAgents = metaOf(checks, 'agents_missed').missed || 0;
  return { oldestHoldLine, missedAgents, agentAudit: agentAuditLines(checks), alertAudit: alertAuditLines(checks), lsaSimulation, lsaHeading: lsaTitle(nowDate), fridaySupplies, fridayHygiene };
}

const SEEN_LIST_BROKE = { key: 'seen_items', label: 'What you have already seen', ok: false, error: 'not readable, so everything open is listed', items: [], meta: {} };

function composeMorningOpsAuditEmail({ checks: ran, isFriday, priorState, autoDispatchNote, nightLines = [], agentLines: fromAgents, readerLines, nowDate = new Date() }) {
  const checks = priorState?.unreadable ? [...ran, SEEN_LIST_BROKE] : ran;
  const agentLines = [fromAgents, numberSection(ran), readerLines].flat().filter(Boolean);
  const allItems = checks.flatMap((c) => c.items || []);
  const brokenChecks = checks.filter((c) => !c.ok);
  const selection = selectSurfacedItems(allItems, priorState);
  const { isDay1, surfaced, stillOpen, oldBacklogCount } = selection;
  const shownItems = [...surfaced, ...stillOpen];
  const adamAll = surfaced.filter((i) => i.bucket === 'adam');
  const officeAll = surfaced.filter((i) => i.bucket !== 'adam');
  const totalDollars = shownItems.reduce((s, i) => s + Number(i.dollarImpact || 0), 0);
  const needs = agentNeeds(agentLines);
  const { oldestHoldLine, fridaySupplies, fridayHygiene, missedAgents, ...sections } = extractMetaLines(withMissed(checks, needs.missed + needs.broken), isFriday, nowDate);
  const subject = buildSubject({ brokenCount: brokenChecks.length + needs.broken, surfacedCount: shownItems.length + needs.fix, totalDollars, missedAgents: Math.max(missedAgents, needs.missed), nowDate });
  const footerLine = `Checks run: ${checks.length - brokenChecks.length} of ${checks.length} · ${autoDispatchNote}`;
  const backlogLine = formatBacklogLine(selection);
  const isQuiet = !missedAgents && !oldestHoldLine && ![nightLines, brokenChecks, shownItems, fridaySupplies, fridayHygiene].some((list) => list.length);
  const body = isQuiet
    ? renderQuietBody({ subject, backlogLine, footerLine, agentLines, ...sections })
    : renderFullBody({ subject, nightLines, agentLines, adamAll, officeAll, stillOpen, oldestHoldLine, fridaySupplies, fridayHygiene, brokenChecks, backlogLine, footerLine, ...sections });
  const shownKeys = [...adamAll.slice(0, MAX_PER_BUCKET), ...officeAll.slice(0, MAX_PER_BUCKET)].flatMap(seenKeysOf);
  const priorSeen = Array.isArray(priorState?.seenKeys) ? priorState.seenKeys : [];
  const activeKeySet = new Set(allItems.flatMap(seenKeysOf));
  const nextSeenKeys = isDay1
    ? [...activeKeySet]
    : [...new Set([...priorSeen.filter((k) => activeKeySet.has(k)), ...shownKeys])];
  return {
    subject, ...body, isQuiet,
    brokenCount: brokenChecks.length, surfacedCount: shownItems.length,
    allKeys: nextSeenKeys, oldBacklogCount,
  };
}

async function deliverMorningOpsEmail({ composed, to, mailer }) {
  if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) {
    logger.warn('[morning-ops-audit] mailer not configured — skipping send');
    return { skipped: 'unconfigured', ...composed };
  }
  if (!isInternalEmailRecipient(to)) {
    logger.warn('[morning-ops-audit] recipient is not an internal address — skipping send');
    return { skipped: 'recipient', ...composed };
  }
  try {
    await mailer.sendOne({
      to, fromEmail: fromEmail(), fromName: FROM_NAME,
      subject: composed.subject, html: composed.html, text: composed.text,
      categories: ['ops', 'morning-ops-audit'], suppressErrorLog: true,
    });
    return { sent: true, ...composed };
  } catch (err) {
    logger.error(`[morning-ops-audit] send failed (${err?.code || err?.name || 'send_error'})`);
    return { sent: false, error: true, ...composed };
  }
}

const DEFAULT_DEPS = {
  alreadySentToday,
  runChecks: runMorningOpsChecks,
  loadState: loadBaselineState,
  loadCrossCheck: loadAutoDispatchCrossCheck,
  loadNightLines: loadNightWorkerLines,
  loadAgentLines,
  readDashboard,
  stampSentToday,
  saveState: saveBaselineState,
};

async function runMorningOpsAuditEmail(opts = {}) {
  const deps = { ...DEFAULT_DEPS, ...opts };
  const conn = deps.db || db;
  const nowDate = deps.nowDate || new Date();
  const todayEt = etDateString(nowDate);
  if (!deps.force && await deps.alreadySentToday(conn, todayEt)) return { skipped: 'already_sent', todayEt };
  const [{ checks, isFriday }, priorState, autoDispatchNote, nightLines, agentLines] = await Promise.all([
    deps.runChecks(conn, nowDate, { includeFriday: deps.includeFriday }),
    deps.loadState(conn),
    deps.loadCrossCheck(conn, todayEt),
    deps.loadNightLines(conn, nowDate),
    deps.loadAgentLines(conn, nowDate),
  ]);
  const readerLines = await deps.readDashboard(conn, nowDate, checks);
  const composed = composeMorningOpsAuditEmail({ checks, isFriday, priorState, autoDispatchNote, nightLines, agentLines, readerLines, nowDate });
  if (isDisabled()) {
    logger.info(`[morning-ops-audit] disabled — would send "${composed.subject}"`);
    return { skipped: 'disabled', ...composed };
  }
  const delivery = await deliverMorningOpsEmail({
    composed, to: deps.to || recipientEmail(), mailer: deps.sendgrid || sendgrid,
  });
  if (!delivery.sent) return delivery;
  await deps.stampSentToday(conn, nowDate);
  // The saved list could not be read: leave it as it is, or what was seen would be lost.
  if (!priorState?.unreadable) await deps.saveState(conn, {
    baselineDate: priorState?.baselineDate || todayEt,
    lastRunAt: nowDate.toISOString(),
    seenKeys: composed.allKeys,
    prevStandingCount: composed.oldBacklogCount,
  });
  logger.info(`[morning-ops-audit] sent: ${composed.subject}`);
  return delivery;
}

module.exports = {
  SEND_MARKER_KEY,
  STATE_KEY,
  runMorningOpsAuditEmail,
  composeMorningOpsAuditEmail,
  _private: {
    selectSurfacedItems,
    buildSubject,
    loadAutoDispatchCrossCheck,
    alreadySentToday,
    stampSentToday,
  },
};
