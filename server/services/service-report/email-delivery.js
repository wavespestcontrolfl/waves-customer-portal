const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const sendgrid = require('../sendgrid-mail');
const { wrapEmail, formatDate, plainText, followUsLine } = require('../email-template');
const EmailTemplateLibrary = require('../email-template-library');
const { buildReportV1Data } = require('./report-data');
const { reportGreetingFirstToken } = require('../../utils/greeting-first-name');
const { applyReportIdentitySnapshot } = require('./report-identity-snapshot');
const {
  enqueuePdfRenderRetry,
  getOrRenderServiceReportPdf,
} = require('./pdf-queue');
const { shouldSendServiceReportV1Delivery } = require('./delivery');
const { buildServiceReportDynamicContext } = require('./dynamic-context');
const { safePdfRenderError } = require('./pdf-events');
const { dateOnlyStamp, formatReadyTime } = require('./time-format');
const { getServiceReportEmailRecipients, withAccountPrimaryContactStrict, serviceReportEmailOptedOut, prefsUnavailable, SERVICE_CONTACT_COLUMNS, PREFS_UNAVAILABLE } = require('../customer-contact');
const { inspectionCreditReportNote } = require('../inspection-credit');
const { publicPortalUrl } = require('../../utils/portal-url');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../../constants/business');
const { legacyTemplateFallbackAllowed } = require('../email-fallback-gate');
const { isFirstServiceVisit } = require('../customer-visit-history');
const { stampedLine2Sql } = require('../stamped-address');
const { personalizePetAdvisory, loadHomePetProfile } = require('../pet-keep-off');

const SERVICE_REPORT_FROM_EMAIL = 'contact@wavespestcontrol.com';
const SERVICE_REPORT_FROM_NAME = 'Waves Pest Control';

// Mirror the service.report_ready template's suppression semantics so this
// legacy direct-send fallback honors the same email_suppressions rows the
// template path does (global bounce/spam/do_not_email + the service group).
const SERVICE_REPORT_GROUP_KEY = 'service_operational';
const SERVICE_REPORT_SUPPRESSION_TEMPLATE = {
  send_stream: 'service_operational',
  suppression_group_key: 'service_operational',
};

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function portalBaseUrl() {
  return publicPortalUrl();
}

function minutes(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n);
  return rounded > 0 ? `${rounded} min` : null;
}

function serviceDisplayName(data = {}) {
  return data.serviceDisplayName || data.serviceType || data.serviceLineDisplay || 'Waves service';
}

function firstName(value) {
  return String(value || '').trim().split(/\s+/)[0] || 'there';
}

function readyAt(dynamicContext, key) {
  const target = dynamicContext?.reentry?.targets?.find((entry) => entry.key === key);
  return target?.readyAt ? formatReadyTime(target.readyAt, dynamicContext.reentry.displayTimezone) : null;
}

// The one address the customer's email names. report-data builds
// serviceAddress from the visit's stamped-or-customer address (street, city,
// state, ZIP); cityState was the older, street-less fallback and is only
// used when no address could be composed at all.
function propertyAddressLine(data = {}) {
  return String(data?.serviceAddress || data?.cityState || '').trim();
}

const TECH_CONFIRMS_TAIL_RE = /\s*(?:—|--|-)\s*your technician confirms timing\.?$/i;

function reentryScope(reentry) {
  if (reentry?.condition) return 'outside';
  const keys = new Set((Array.isArray(reentry?.targets) ? reentry.targets : []).map((t) => t && t.key));
  if (keys.has('interior') && keys.has('exterior')) return 'both';
  return keys.has('interior') ? 'inside' : 'outside';
}

// Each re-entry fact appears once. dynamicContext.reentry.customerSummary
// already states every pending "<Area> ready at <time>" (or the lawn condition).
// On frozen lawn conditions, drop the trailing "— your technician confirms timing."
// hedge (owner 2026-12-04 & 2026-12-20).
function reentryCustomerSummary(dynamicContext = {}) {
  const reentry = dynamicContext?.reentry;
  const summary = String(reentry?.customerSummary || '').trim();
  if (reentry?.condition && TECH_CONFIRMS_TAIL_RE.test(summary)) {
    return summary.replace(TECH_CONFIRMS_TAIL_RE, '.');
  }
  return summary;
}

function reentryAlreadyReady(reentry) {
  if (!reentry || reentry.condition) return false;
  const targets = Array.isArray(reentry.targets) ? reentry.targets : [];
  if (targets.length > 0 && targets.every((t) => t && t.statusAtGeneratedAt === 'ready')) return true;
  return /ready for normal use/i.test(String(reentry.customerSummary || ''));
}

function emailPetAdvisoryLine(dynamicContext = {}, petProfile = null) {
  const reentry = dynamicContext?.reentry;
  const rawPets = String(reentry?.petAdvisory || '').trim();
  if (!rawPets || reentryAlreadyReady(reentry)) return '';
  return personalizePetAdvisory(rawPets, petProfile, { scope: reentryScope(reentry) });
}

function appendPetAdvisory(parts, petLine) {
  if (!petLine) return parts;
  const joined = parts.join(' ').toLowerCase();
  return joined.includes(petLine.toLowerCase()) ? parts : [...parts, petLine];
}

function fallbackReentryEntries(exteriorReadyAt, interiorReadyAt, advisory = {}) {
  const extMin = !exteriorReadyAt ? minutes(advisory.exterior_reentry_min) : null;
  const intMin = !interiorReadyAt ? minutes(advisory.interior_reentry_min) : null;
  return [
    exteriorReadyAt
      ? { label: 'Exterior ready at', value: exteriorReadyAt, plain: `Exterior ready at ${exteriorReadyAt}` }
      : (extMin ? { label: 'Exterior re-entry', value: extMin, plain: `Exterior re-entry: ${extMin}` } : null),
    interiorReadyAt
      ? { label: 'Interior ready at', value: interiorReadyAt, plain: `Interior ready at ${interiorReadyAt}` }
      : (intMin ? { label: 'Interior re-entry', value: intMin, plain: `Interior re-entry: ${intMin}` } : null),
  ].filter(Boolean);
}

async function loadReportEmailPetProfile(service, data) {
  if (!data?.dynamicContext?.reentry?.petAdvisory || !service?.customer_id) return null;
  const hasHomeCols = Object.prototype.hasOwnProperty.call(service, 'home_address_line1')
    || Object.prototype.hasOwnProperty.call(service, 'home_address_line2');
  const visit = {
    service_address_line1: service.service_address_line1,
    service_address_line2: service.service_address_line2,
    service_address_city: service.service_address_city,
    service_address_zip: service.service_address_zip,
    ...(hasHomeCols ? {
      address_line1: service.home_address_line1 ?? null,
      address_line2: service.home_address_line2 ?? null,
      city: service.home_city ?? null,
      zip: service.home_zip ?? null,
    } : {}),
  };
  return loadHomePetProfile(db, {
    customerId: service.customer_id,
    scheduledServiceId: service.scheduled_service_id || null,
    visit,
  });
}

function hasActionRequiredFinding(findings = []) {
  return findings.some((finding) => ['critical', 'high'].includes(String(finding.severity || '').toLowerCase()));
}

function customerActionFindings(findings = []) {
  return findings.filter((finding) => String(finding?.category || '').toLowerCase() !== 'no_activity');
}

function countLabel(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

// Outcomes where the service was not (fully) performed: the visit happened, the
// work did not finish (pest-recap.js NON_PERFORMED_VISIT_OUTCOMES).
const NOT_FINISHED_OUTCOMES = new Set(['inspection_only', 'customer_declined', 'incomplete']);

// The report email's opening line (owner 2026-11-24, email wording change 1):
// who came for which visit, and when. Built here so a visit with no
// technician name or no date still reads as a whole sentence, and only a
// completed visit says "finished".
function visitDoneLine({ technicianName, serviceLabel, serviceDate, visitOutcome }) {
  const who = String(technicianName || '').trim() || 'We';
  const label = String(serviceLabel || '').trim();
  const what = label ? `your ${label}` : 'your visit';
  const when = serviceDate ? ` on ${serviceDate}` : '';
  const verb = NOT_FINISHED_OUTCOMES.has(String(visitOutcome || '').toLowerCase()) ? 'stopped by for' : 'finished';
  return `${who} ${verb} ${what}${when}.`;
}

function serviceReportTemplatePayload({ recipient, data, reportUrl, serviceLabel, pdf, inspectionCreditNote = '', firstReport = false, petProfile }) {
  const findings = customerActionFindings(Array.isArray(data?.findings) ? data.findings : []);
  const applications = Array.isArray(data?.applications) ? data.applications : [];
  const dynamicContext = data?.dynamicContext || {};
  const advisory = data?.advisory || {};
  const exteriorReadyAt = readyAt(dynamicContext, 'exterior');
  const interiorReadyAt = readyAt(dynamicContext, 'interior');
  const reentrySummary = reentryCustomerSummary(dynamicContext);
  const petLine = emailPetAdvisoryLine(dynamicContext, petProfile);
  const baseReentryParts = reentrySummary
    ? [reentrySummary]
    : fallbackReentryEntries(exteriorReadyAt, interiorReadyAt, advisory).map((entry) => entry.plain);
  const reentryParts = appendPetAdvisory(baseReentryParts, petLine);
  const serviceDate = data?.serviceDate ? formatDate(data.serviceDate) : '';
  const technicianName = data?.technicianName || '';
  const pressureMetric = (data?.metrics || []).find((metric) => /pressure/i.test(metric.label || ''));
  const pressureValue = pressureMetric?.value != null && pressureMetric.value !== ''
    ? String(pressureMetric.value)
    : (data?.pressureIndex != null ? String(data.pressureIndex) : '');

  return {
    // A recipient's own name greets by its first token; the customer's own
    // composed name greets by customerFirstName (a blank-first-name customer
    // is "there", not their surname).
    first_name: recipient.name ? firstName(recipient.name) : (reportGreetingFirstToken(data) || 'there'),
    report_url: reportUrl,
    service_label: serviceLabel,
    service_date: serviceDate,
    technician_name: technicianName,
    visit_done_line: visitDoneLine({ technicianName, serviceLabel, serviceDate, visitOutcome: data?.visitOutcome }),
    property_address: propertyAddressLine(data),
    // Nothing logged = blank, so the template's "Findings" row drops (a
    // details row with a blank value is not rendered). The row never
    // announces an empty result.
    finding_summary: findings.length
      ? `${countLabel(findings.length, 'finding')} documented for review`
      : '',
    application_summary: countLabel(applications.length, 'application'),
    reentry_summary: reentryParts.join(' '),
    pressure_summary: dynamicContext.pressureTrend?.customerSummary || (pressureValue ? `Pressure index: ${pressureValue}` : ''),
    // Empty string = the template block vanishes (renderBlocks drops
    // blocks whose rendered content is empty) — non-credit visits read
    // exactly as before.
    inspection_credit_note: inspectionCreditNote || '',
    first_report_note: firstReport
      ? `${data?.serviceLine === 'lawn'
        ? 'This is your first Waves report. Your lawn score sets a baseline; progress charts develop after at least two scored visits.'
        : 'This is your first Waves report. Start with Ready to Re-enter where shown, then the service summary and Products Applied.'} Find your reports in Visits → Completed or Documents → Service Reports. Something worries you after we leave? Reply to this email or use Request in the app.`
      : '',
    first_report_guide_url: firstReport
      ? 'https://www.wavespestcontrol.com/pest-control/waves-app-guide/?utm_source=service_report&utm_medium=email&utm_campaign=app_onboarding#read-your-service-report'
      : '',
    pdf_note: pdf
      ? 'Your PDF service report is attached.'
      : 'A downloadable PDF will be available shortly.',
    company_phone: WAVES_SUPPORT_PHONE_DISPLAY,
  };
}

function canFallbackFromTemplateEmailError(err) {
  return /relation .*email_templates.* does not exist|active template not found|template version not found|template not found/i.test(err?.message || '');
}

function pdfAttachment(filename, buffer) {
  return {
    content: buffer.toString('base64'),
    filename,
    type: 'application/pdf',
    disposition: 'attachment',
  };
}

function errorMessage(err, fallback = 'Email delivery failed') {
  return err?.message || err?.error || String(err || fallback);
}

function serviceReportEmailIdempotencyKey(recordId, recipient, suffix = '') {
  const role = String(recipient?.role || 'recipient').replace(/[^a-z0-9_-]/gi, '_') || 'recipient';
  return `service_report_ready:${recordId}:${role}${suffix ? `:${suffix}` : ''}`;
}

function emailMessageId(result) {
  return result?.message?.provider_message_id || result?.messageId || null;
}

function nonRetryableEmailStatus(status) {
  return ['sent', 'delivered', 'opened', 'clicked', 'blocked', 'dropped', 'bounced', 'bounce', 'spam_report', 'spamreport', 'unsubscribed', 'complained']
    .includes(String(status || '').toLowerCase());
}

function deliveredEmailStatus(status) {
  return ['sent', 'delivered', 'opened', 'clicked'].includes(String(status || '').toLowerCase());
}

function isEmailMessageSchemaMissing(err) {
  return err?.code === '42P01' || err?.code === '42703';
}

async function sendLegacyServiceReportEmail({
  recordId,
  customerId,
  recipient,
  email,
  attachments,
  idempotencyKeySuffix = '',
  // Re-read immediately before the provider call (codex #6363 r24 P2): a
  // contact's own report-email choice as of the handoff. False holds the
  // recipient with the queued row marked failed (never sent), the same
  // shape as the template library's onQueued abort.
  stillAllowed = null,
}) {
  const idempotencyKey = serviceReportEmailIdempotencyKey(recordId, recipient, idempotencyKeySuffix);
  let message = null;
  let ledgerAvailable = true;
  // Per-attempt token (function-scoped so it's visible in the send block below);
  // echoed in custom_args so the webhook fallback can reject a stale prior attempt.
  const sendAttemptToken = crypto.randomUUID();

  try {
    const existing = await db('email_messages').where({ idempotency_key: idempotencyKey }).first();
    if (existing && nonRetryableEmailStatus(existing.status)) {
      if (String(existing.status || '').toLowerCase() === 'blocked') {
        return { blocked: true, reason: existing.error_message || 'Email suppressed', message: existing };
      }
      if (!deliveredEmailStatus(existing.status)) {
        return { blocked: true, reason: existing.error_message || `Email already ${existing.status}`, message: existing };
      }
      return { sent: true, deduped: true, message: existing };
    }

    const baseSnapshot = {
      provider: 'sendgrid',
      template_key: 'service.report_ready.legacy',
      send_attempt_token: sendAttemptToken,
      trigger_event_id: idempotencyKey,
      recipient_type: 'customer',
      recipient_id: customerId || null,
      recipient_email_snapshot: recipient.email,
      from_name_snapshot: SERVICE_REPORT_FROM_NAME,
      from_email_snapshot: SERVICE_REPORT_FROM_EMAIL,
      reply_to_snapshot: SERVICE_REPORT_FROM_EMAIL,
      subject_snapshot: email.subject,
      html_snapshot: email.html,
      text_snapshot: email.text,
      // Direct inserter (bypasses sendTemplate) — stamp the attachment flag so
      // bounce recovery routes a bounced PDF report to manual instead of a
      // body-only replay. See server/services/email-bounce-recovery.js.
      has_attachments: Array.isArray(attachments) && attachments.length > 0,
      categories: JSON.stringify(['service_report_v1']),
      idempotency_key: idempotencyKey,
      queued_at: new Date(),
      updated_at: new Date(),
    };

    const persistSnapshot = async (overrides) => {
      const snapshot = { ...baseSnapshot, ...overrides };
      const rows = existing
        ? await db('email_messages').where({ id: existing.id }).update(snapshot).returning('*')
        : await db('email_messages').insert(snapshot).returning('*');
      return rows?.[0] || existing || snapshot;
    };

    // Honor suppressions before sending — the template path checks these but
    // this direct fallback previously skipped them, so a bounced/unsubscribed
    // address could still receive a legacy report. Record a blocked ledger row.
    const suppression = await EmailTemplateLibrary.activeSuppressionFor(
      SERVICE_REPORT_SUPPRESSION_TEMPLATE,
      recipient.email,
      SERVICE_REPORT_GROUP_KEY,
    );
    if (suppression) {
      const reason = `Suppressed: ${suppression.suppression_type}${suppression.group_key ? ` (${suppression.group_key})` : ''}`;
      const blocked = await persistSnapshot({ status: 'blocked', error_message: reason });
      return { blocked: true, reason, message: blocked };
    }

    message = await persistSnapshot({
      status: 'queued',
      provider_message_id: null,
      sent_at: null,
      error_message: null,
    });
  } catch (err) {
    if (!isEmailMessageSchemaMissing(err)) throw err;
    ledgerAvailable = false;
  }

  if (typeof stillAllowed === 'function' && !(await stillAllowed())) {
    const reason = 'Suppressed: contact declined service report email';
    if (ledgerAvailable && message?.id) {
      await db('email_messages').where({ id: message.id, status: 'queued', send_attempt_token: sendAttemptToken }).update({
        status: 'failed',
        error_message: reason,
        updated_at: new Date(),
      }).catch(() => {});
    }
    return { blocked: true, reason, message };
  }

  try {
    const result = await sendgrid.sendOne({
      to: recipient.email,
      // Service reports are transactional — name the sender explicitly
      // instead of inheriting sendgrid-mail's `newsletter@` default, which
      // was the wrong identity for billing-adjacent customer correspondence.
      fromEmail: SERVICE_REPORT_FROM_EMAIL,
      fromName: SERVICE_REPORT_FROM_NAME,
      subject: email.subject,
      html: email.html,
      text: email.text,
      categories: ['service_report_v1'],
      asmGroupId: sendgrid.serviceGroupId(),
      attachments,
      // Echoed on every webhook event so bounce recovery can resolve this row
      // even if a hard bounce races the provider_message_id write below. The
      // attempt token lets the webhook reject a stale prior-attempt event.
      ...(message?.id ? { customArgs: { email_message_id: message.id, send_attempt_token: sendAttemptToken } } : {}),
    });
    if (ledgerAvailable && message?.id) {
      // Scope writes to THIS attempt's send_attempt_token: a retried legacy send
      // reuses the row with a new token, so an older request that resolves late
      // must not overwrite the live attempt's provider id / status. Advance to
      // 'sent' only while still 'queued' so a fast webhook isn't regressed.
      await db('email_messages').where({ id: message.id, send_attempt_token: sendAttemptToken }).update({
        provider_message_id: result.messageId,
        sent_at: new Date(),
        updated_at: new Date(),
      });
      await db('email_messages').where({ id: message.id, status: 'queued', send_attempt_token: sendAttemptToken }).update({
        status: 'sent',
        updated_at: new Date(),
      });
      message = (await db('email_messages').where({ id: message.id }).first()) || message;
    }
    return { sent: true, messageId: result.messageId || null, message };
  } catch (err) {
    if (ledgerAvailable && message?.id) {
      // Only mark failed while still queued AND only for this attempt — a webhook
      // may have terminalized the row (lost-response), and a superseded older
      // attempt must not fail the live retry's row.
      await db('email_messages').where({ id: message.id, status: 'queued', send_attempt_token: sendAttemptToken }).update({
        status: 'failed',
        error_message: errorMessage(err).slice(0, 1000),
        updated_at: new Date(),
      }).catch(() => {});
      // If a fast webhook (custom_args) already terminalized the row, SendGrid
      // accepted the send despite this thrown/timed-out response — report success
      // (deduped) so delivery-queue.js doesn't requeue and re-send the same report.
      const current = await db('email_messages').where({ id: message.id }).first().catch(() => null);
      const currentStatus = String(current?.status || '').toLowerCase();
      if (current && currentStatus !== 'queued' && currentStatus !== 'failed') {
        return { sent: true, deduped: true, messageId: current.provider_message_id || null, message: current };
      }
    }
    throw err;
  }
}

// A recipient's own name (a service contact, a billing contact) greets by its
// first token, so the customer's customerFirstName must not outrank it: the
// key is dropped (not set undefined, which still counts as present).
function legacyRecipientData(data, recipient, pdfUrl) {
  const next = { ...data, pdfUrl };
  if (recipient.name) {
    next.customerName = recipient.name;
    delete next.customerFirstName;
  }
  return next;
}

function buildServiceReportV1Email({ data, reportUrl, pdfAttached = false, inspectionCreditNote = '', petProfile } = {}) {
  const serviceLine = serviceDisplayName(data);
  const serviceDate = formatDate(data?.serviceDate);
  const first = reportGreetingFirstToken(data) || 'there';
  const tech = data?.technicianName || 'your Waves technician';
  const propertyAddress = propertyAddressLine(data);
  const location = propertyAddress ? ` at ${escapeHtml(propertyAddress)}` : '';
  const findings = customerActionFindings(Array.isArray(data?.findings) ? data.findings : []);
  const applications = Array.isArray(data?.applications) ? data.applications : [];
  const advisory = data?.advisory || {};
  const dynamicContext = data?.dynamicContext || {};
  const topFindings = findings.slice(0, 3);
  const exteriorReadyAt = readyAt(dynamicContext, 'exterior');
  const interiorReadyAt = readyAt(dynamicContext, 'interior');
  const pressureMetric = (data?.metrics || []).find((metric) => /pressure/i.test(metric.label || ''));
  const pressureValue = pressureMetric?.value != null && pressureMetric.value !== ''
    ? String(pressureMetric.value)
    : (data?.pressureIndex != null ? String(data.pressureIndex) : null);

  const findingsHtml = topFindings.length
    ? `<p style="margin:16px 0 6px 0;"><strong>Top findings</strong></p><ul style="margin:0 0 0 18px;padding:0;">${topFindings.map((finding) => `<li>${escapeHtml(finding.title || 'Finding documented')}</li>`).join('')}</ul>`
    : '<p style="margin:16px 0 0 0;">No action-required findings were documented during this visit.</p>';

  const rawReentrySummary = reentryCustomerSummary(dynamicContext);
  const petLine = emailPetAdvisoryLine(dynamicContext, petProfile);
  const reentrySummary = rawReentrySummary ? appendPetAdvisory([rawReentrySummary], petLine).join(' ') : '';
  const heroSummary = hasActionRequiredFinding(findings)
    ? 'One recommendation needs attention to help reduce recurring activity.'
    : dynamicContext.pressureTrend?.direction === 'down'
      ? dynamicContext.pressureTrend.customerSummary
      : reentrySummary
        || dynamicContext.pressureTrend?.customerSummary
        || 'Your routine service is complete.';

  const intro = [
    `<p style="margin:0;">Hi ${escapeHtml(first)}, ${escapeHtml(tech)} completed ${escapeHtml(serviceLine)}${location}${serviceDate ? ` on ${escapeHtml(serviceDate)}` : ''}.</p>`,
    `<p style="margin:16px 0 0 0;"><strong>${escapeHtml(heroSummary)}</strong></p>`,
    findingsHtml,
    '<p style="margin:16px 0 0 0;">The customer advisory below is the section to read before people or pets return to treated areas.</p>',
    inspectionCreditNote ? `<p style="margin:16px 0 0 0;"><strong>${escapeHtml(inspectionCreditNote)}</strong></p>` : null,
  ].filter(Boolean).join('');

  // One statement of the re-entry timing: the hero already prints the summary
  // when it is the headline, so the detail rows only carry it when the hero
  // says something else, and fall back to per-area rows without a summary.
  const heroShowsReentry = !hasActionRequiredFinding(findings)
    && dynamicContext.pressureTrend?.direction !== 'down'
    && Boolean(reentrySummary);
  const fallbackEntries = reentrySummary ? [] : fallbackReentryEntries(exteriorReadyAt, interiorReadyAt, advisory);
  const reentryRows = reentrySummary
    ? (heroShowsReentry ? [] : [['Ready to re-enter', escapeHtml(reentrySummary), true]])
    : [...fallbackEntries.map((e) => [e.label, escapeHtml(e.value), true]), petLine ? ['Pets & people', escapeHtml(petLine), true] : null];

  const lines = [
    ['Service', escapeHtml(serviceLine)],
    serviceDate ? ['Date', escapeHtml(serviceDate)] : null,
    ['Applications', escapeHtml(countLabel(applications.length, 'application'))],
    findings.length ? ['Findings', escapeHtml(countLabel(findings.length, 'finding'))] : null,
    pressureValue ? ['Pressure index', escapeHtml(pressureValue), true] : null,
    ...reentryRows,
    dynamicContext.pressureTrend?.customerSummary ? ['Pressure trend', escapeHtml(dynamicContext.pressureTrend.customerSummary), true] : null,
  ].filter(Boolean);

  const subject = hasActionRequiredFinding(findings)
    ? 'Your Waves report is ready — one recommendation needs attention'
    : dynamicContext.pressureTrend?.direction === 'down'
      ? 'Your Waves report is ready — pest pressure is down'
      : exteriorReadyAt
        ? `Your Waves report is ready — exterior ready at ${exteriorReadyAt}`
        : `Your Waves service report — ${serviceLine}${serviceDate ? ` ${serviceDate}` : ''}`;
  const followLine = followUsLine();
  const html = wrapEmail({
    preheader: `Your Waves service report is ready${serviceDate ? ` for ${serviceDate}` : ''}.`,
    heading: 'Your Waves service report is ready',
    intro,
    lines,
    ctaHref: reportUrl,
    ctaLabel: 'View full report',
    footerNote: (pdfAttached
      ? `Your PDF service report is attached. Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY} with any questions.`
      : `Your full report is ready at the link above. A downloadable PDF will be available shortly. Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY} with any questions.`)
      + `<br/><br/>${followLine.html}`,
  });
  const text = plainText([
    `Hi ${first},`,
    '',
    `${tech} completed ${serviceLine}${propertyAddress ? ` at ${propertyAddress}` : ''}${serviceDate ? ` on ${serviceDate}` : ''}.`,
    '',
    `View full report: ${reportUrl}`,
    '',
    ...(reentrySummary
      ? [reentrySummary]
      : [...fallbackEntries.map((entry) => `${entry.label}: ${entry.value}`), petLine || null]),
    dynamicContext.pressureTrend?.customerSummary || null,
    pressureValue ? `Pressure index: ${pressureValue}` : null,
    inspectionCreditNote || null,
    findings.length ? `Findings: ${countLabel(findings.length, 'finding')}` : null,
    '',
    topFindings.length ? `Top findings: ${topFindings.map((finding) => finding.title || 'Finding documented').join('; ')}` : 'No action-required findings were documented during this visit.',
    '',
    pdfAttached ? 'The PDF service report is attached.' : 'A downloadable PDF will be available shortly.',
    '',
    `Questions? Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY}.`,
    '',
    followLine.text,
    'Waves Pest Control',
  ]);

  return { subject, html, text };
}

// Re-entry send-seal contract, shared with the correction PATCH
// (admin-dispatch.js). Both sides take the same advisory lock, so a
// correction can never commit between this sender's revision check and its
// seal becoming visible; while a fresh seal exists the PATCH refuses, so
// the immutable email body/attachment can't go stale mid-dispatch
// (codex P1 PR #3180 r3). The TTL is the crash guard: dispatch normally
// clears the seal, and a seal older than this is ignored by the PATCH.
const REENTRY_SEND_LOCK_CLASS = 'reentry-send';
const REENTRY_SEND_SEAL_KEY = 'reentrySendStartedAt';
const REENTRY_SEND_SEAL_TTL_MS = 5 * 60 * 1000;

// Re-entry correction revision of a record's structured_notes (0 = never
// corrected). Used by the pre-dispatch fence below; mirrors the parsing in
// reentryAdjustedPdfSignature (pdf-storage.js).
function reentryRevFromNotes(structuredNotes) {
  try {
    const notes = typeof structuredNotes === 'string'
      ? JSON.parse(structuredNotes)
      : (structuredNotes || {});
    const rev = Number(notes.reentryRev);
    return Number.isFinite(rev) && rev > 0 ? rev : 0;
  } catch {
    return 0;
  }
}

async function loadServiceRecord(recordId) {
  return db('service_records')
    .where({ 'service_records.id': recordId })
    .leftJoin('customers', 'service_records.customer_id', 'customers.id')
    .leftJoin('scheduled_services as ss', 'service_records.scheduled_service_id', 'ss.id')
    .leftJoin('technicians', 'service_records.technician_id', 'technicians.id')
    .select(
      'service_records.*',
      'customers.first_name',
      'customers.last_name',
      'customers.email as customer_email',
      'customers.phone as customer_phone',
      // The account's role and profile link: the report rule withholds
      // findings from occupants of a managed rental (customer-contact.js
      // slotWithheldFromReports).
      'customers.contact_role',
      'customers.account_id',
      'customers.is_primary_profile',
      ...SERVICE_CONTACT_COLUMNS.map((column) => `customers.${column}`),
      // The email's "completed ... at City, ST" line names the visit's
      // stamped city when present — a rental visit in another town must not
      // read as the primary home's city (codex round-9 P2 class).
      // Full stamped-or-customer service address (same COALESCE as the public
      // report route) so report-data's serviceAddress carries the street and
      // ZIP, not just city/state.
      db.raw('COALESCE(ss.service_address_line1, customers.address_line1) as address_line1'),
      db.raw(`${stampedLine2Sql('ss', 'customers')} as address_line2`),
      db.raw('COALESCE(ss.service_address_city, customers.city) as city'),
      db.raw('COALESCE(ss.service_address_state, customers.state) as state'),
      db.raw('COALESCE(ss.service_address_zip, customers.zip) as zip'),
      'ss.service_address_line1',
      'ss.service_address_line2',
      'ss.service_address_city',
      'ss.service_address_zip',
      'customers.address_line1 as home_address_line1',
      'customers.address_line2 as home_address_line2',
      'customers.city as home_city',
      'customers.zip as home_zip',
      'technicians.name as technician_name',
      // Feeds buildReportV1Data's applicatorFdacsId the same as every other
      // report-data caller (F.S. 482.2265(1)(b)); this email path doesn't
      // render it itself today, but the payload should stay consistent
      // wherever buildReportV1Data is called from a joined row.
      'technicians.fl_applicator_license as technician_fdacs_id',
      'technicians.license_expiry as technician_license_expiry',
    )
    .first()
    // Frozen identity overlays the join so the email's greeting, "at City,
    // ST" line, and technician name match the report it links to.
    .then((row) => (row ? applyReportIdentitySnapshot(row) : row));
}

function recipientPetProfile(recipient, petProfile) {
  return recipient?.role === 'primary' ? petProfile : null;
}

function reportRecipientBodyAppend(recipient, { pendingAgreementAppend, offerLine }) {
  const isPrimary = recipient.role === 'primary';
  return require('../doc-offer-email-line').joinBodyAppends(isPrimary ? pendingAgreementAppend : null, isPrimary ? offerLine : null, followUsLine());
}
async function postSendReportAgreementReminder(pendingAgreementAppend, templateOutcomes, service, data) {
  if (!templateOutcomes.some((o) => o.status === 'fulfilled' && o.value?.recipient?.role === 'primary' && !o.value.result?.blocked && o.value.result?.sent !== false && !o.value.result?.deduped)) return;
  await require('../closeout-pending-agreement').maybeTriggerCloseoutReminder(pendingAgreementAppend, {
    customerId: service.customer_id, serviceType: service.service_type || data?.serviceType || '',
    visitId: service.scheduled_service_id || null, visitDate: service.service_date || data?.serviceDate || null, db, logger,
  });
}

async function sendServiceReportV1Email(recordId, {
  token, reportUrl, pdfUrl, forceFreshPdf = false, verifyBeforeSend = null, verifySendSealHeld = null,
  idempotencyKeySuffix = '',
  // #3168: the assessment the caller's fence sealed. Pinning it on the render
  // is what makes the attachment's content provable — the renderer navigates
  // to the report page, which fetches its own data, so without a pin the file
  // can contain a different assessment than the one that was sealed.
  pinnedLawnAssessmentId = null,
  propertyHistoryEnabled = require('../../config/feature-gates').gateEnvValue('GATE_LAWN_PROPERTY_HISTORY'),
} = {}) {
  if (!sendgrid.isConfigured()) {
    return { ok: false, error: 'SendGrid not configured' };
  }

  const service = await loadServiceRecord(recordId);
  if (!service) return { ok: false, error: 'Service record not found' };
  if (!shouldSendServiceReportV1Delivery(service)) {
    return { ok: false, skipped: true, error: 'Not a completed service report v1 record' };
  }
  // Version boundary for the re-entry correction fence below: the body and
  // the attachment both derive from THIS row load, so the rev it carries is
  // the rev of what would be dispatched.
  const preSendReentryRev = reentryRevFromNotes(service.structured_notes);
  const prefs = await db('notification_prefs').where({ customer_id: service.customer_id }).first().catch(() => PREFS_UNAVAILABLE);
  let reportCustomer;
  try {
    const baseCustomer = {
      id: service.customer_id,
      first_name: service.first_name,
      last_name: service.last_name,
      email: service.customer_email,
      phone: service.customer_phone,
      contact_role: service.contact_role,
      account_id: service.account_id,
      is_primary_profile: service.is_primary_profile,
      ...Object.fromEntries(SERVICE_CONTACT_COLUMNS.map((column) => [column, service[column]])),
    };
    // An explicit opt-out (or unreadable prefs) already decides the send:
    // the account role is read only when someone may still get the report.
    reportCustomer = prefsUnavailable(prefs) || serviceReportEmailOptedOut(prefs)
      ? baseCustomer
      : await withAccountPrimaryContactStrict(baseCustomer);
  } catch (err) {
    // The account's role decides who may read the findings: retry, never guess.
    return { ok: false, transient: true, reason: 'account_role_unavailable', error: `Account role unavailable: ${err.message}` };
  }
  // The contact's own choices (contact login, GATE_CONTACT_LOGIN) narrow the
  // slot emails further; an unreadable choices table is the same transient
  // non-decision as an unreadable prefs row (retry, never a terminal skip).
  let recipients;
  try {
    recipients = await require('../contact-notification-prefs')
      .filterReportEmailRecipientsByContactPrefs(getServiceReportEmailRecipients(reportCustomer, prefs || {}), reportCustomer);
  } catch (err) {
    return { ok: false, transient: true, reason: 'prefs_unavailable', error: `Contact notification choices unavailable: ${err.message}` };
  }
  // The same slots and choices as of the provider handoff (codex #6363 r24 +
  // r25 P2): the report data, credit read, history read and PDF render all
  // run after the filter above — a contact who turns report email (or email
  // altogether) off in between, or whom the holder removes from the slots in
  // between, is still held at the template library's onQueued hook and before
  // the legacy renderer's own provider call. Holder and billing recipients
  // pass; an unreadable row or table holds the contact.
  const contactStillAllows = (recipient) => require('../contact-notification-prefs')
    .reportEmailRecipientStillAllowed(reportCustomer, recipient)
    .catch(() => false);
  if (!recipients.length) {
    // A transient notification_prefs lookup failure (PREFS_UNAVAILABLE) is
    // not a decision at all — it must NOT be reported the same way as a
    // genuine opt-out or missing recipient. delivery-queue.js's
    // markDeliverySkipped treats every {skipped:true} as TERMINAL (no
    // retry, ever), so a DB blip reported this way would strand the report
    // forever even after the DB recovers. Report it as a non-skipped
    // failure instead, which routes through markDeliveryFailed and re-queues
    // for the normal retry ladder.
    if (prefsUnavailable(prefs)) {
      return { ok: false, transient: true, reason: 'prefs_unavailable', error: 'Service report recipient preferences unavailable' };
    }
    // Distinguish a customer's own opt-out (a policy choice — closeout-
    // status.js classifies "suppressed"-prefixed skip text as not_required
    // and raises no alert) from a genuine missing-recipient gap (the
    // generic message below, classified as a real failure so staff still
    // see it).
    const error = serviceReportEmailOptedOut(prefs)
      ? 'Suppressed: customer opted out of service report email'
      : 'No service report recipient email';
    return { ok: false, skipped: true, error };
  }

  const reportToken = token || service.report_view_token;
  if (!reportToken) return { ok: false, error: 'Missing report token' };

  const base = portalBaseUrl();
  const fullReportUrl = reportUrl || `${base}/report/${encodeURIComponent(reportToken)}`;
  const fullPdfUrl = pdfUrl || `${base}/api/reports/${encodeURIComponent(reportToken)}`;
  // Pinned to the SAME assessment as the attachment (#3168). Left unpinned,
  // this build could resolve a different assessment than the PDF: the body
  // would describe one visit's lawn while the attachment showed another's, and
  // because data.lawnAssessment.assessmentId is what the fence receives as the
  // render's answer, a correctly-pinned attachment would be deferred as a
  // mismatch. One pin, one answer, both surfaces.
  const data = await buildReportV1Data(service, reportToken, undefined, { pinnedLawnAssessmentId, propertyHistoryEnabled });
  data.dynamicContext = await buildServiceReportDynamicContext({ recordId, mode: 'static' });
  const petProfile = await loadReportEmailPetProfile(service, data);

  // Credit terms ride the report email (owner ruling 2026-08-12): the
  // report reaches every inspection customer — including comped and
  // payer-billed visits that never see a receipt — so the written
  // deadline always lands. The persisted offer row is the authority and
  // carries the FROZEN amount + expiry; an empty note drops the template
  // block entirely. This send is idempotency-keyed — once delivered it
  // never re-renders — so a credit-marked visit whose offer cannot be
  // read DEFERS retryably (pre-push P1 2026-08-12) instead of shipping
  // the customer's only written deadline stripped; the delivery queue
  // retries and the hourly recovery sweep supplies the missing offer.
  // Placed before the PDF render so a defer costs no wasted render.
  const creditVerdict = await inspectionCreditReportNote(service);
  if (creditVerdict.retryable) {
    logger.warn(`[service-report-v1-email] deferring send for ${recordId}: ${creditVerdict.reason}`);
    return {
      ok: false,
      error: `Inspection-credit terms unavailable — deferring send: ${creditVerdict.reason}`,
      retryable: true,
    };
  }
  const inspectionCreditNote = creditVerdict.note;

  // Optional education is evaluated after the delivery decision and before
  // the expensive PDF render. History errors/timeouts return false.
  const firstReport = await isFirstServiceVisit(service.customer_id, service.service_date);

  let pdf = null;
  let renderedLawnHistoryIdentity;
  try {
    const result = await getOrRenderServiceReportPdf(recordId, {
      token: reportToken, forceFresh: forceFreshPdf, pinnedLawnAssessmentId, propertyHistoryEnabled,
    });
    pdf = result.pdf;
    renderedLawnHistoryIdentity = result.pinnedLawnHistoryIdentity;
    if (result.storageFailed) {
      await enqueuePdfRenderRetry({
        serviceRecordId: recordId,
        payload: {
          source: 'service_report_v1_email_storage_failed',
        },
      }).catch((queueErr) => {
        logger.warn(`[service-report-v1-email] PDF storage retry queue failed for ${recordId}: ${queueErr.message}`);
      });
    }
  } catch (err) {
    // A PINNED render must never degrade into an attachment-less send (#3168).
    // This catch exists so a transient render failure still gets the customer
    // their report link — reasonable when the attachment is a bonus. But a
    // pinned render is a fence: its failure means we could not prove what the
    // attachment would contain, and continuing would mark the delivery SENT
    // with no attachment, permanently, on a path whose whole contract is
    // "defer rather than send something unverified". Defer instead.
    if (pinnedLawnAssessmentId) {
      logger.warn(`[service-report-v1-email] pinned PDF render failed for ${recordId}; deferring send: ${safePdfRenderError(err)}`);
      return {
        ok: false,
        error: `Pinned report render failed — deferring send: ${safePdfRenderError(err)}`,
        retryable: true,
      };
    }
    logger.warn(`[service-report-v1-email] PDF attachment skipped for ${recordId}: ${safePdfRenderError(err)}`);
    await enqueuePdfRenderRetry({
      serviceRecordId: recordId,
      payload: {
        source: 'service_report_v1_email',
      },
    }).catch((queueErr) => {
      logger.warn(`[service-report-v1-email] PDF retry queue failed for ${recordId}: ${queueErr.message}`);
    });
  }

  const attachments = pdf ? [{
    content: pdf.toString('base64'),
    // dateOnlyStamp: serviceDate is a hydrated pg DATE — raw interpolation
    // put the entire Date.toString() into the customer's attachment name.
    filename: `waves-service-report-${dateOnlyStamp(data.serviceDate) || recordId}.pdf`,
    type: 'application/pdf',
    disposition: 'attachment',
  }] : undefined;

  // GATE_DOC_CROSS_SELL_EMAIL (owner 2026-11-21): one closing line pointing
  // at the report page's add-a-service / referral cards, on the ACCOUNT
  // HOLDER's copy only — service contacts on this send must not be invited
  // to start the homeowner's plan. Names only the cards the live report
  // shows (GATE_REPORT_CROSS_SELL, complaint visits suppressed), never a
  // price. The line is a pitch inside an operational email, so it follows
  // the account holder's marketing choices (email-division's embedded-pitch
  // rule). Best-effort: no line on any failure.
  // Composed HERE, before the two send fences below: its reads (offer
  // pricing, the referral decision) must not run inside the re-entry send
  // seal's window, where a slow read could outlive the seal.
  let offerLine = null;
  const gates = require('../../config/feature-gates');
  if (gates.isEnabled('docCrossSellEmail') && gates.isEnabled('reportCrossSell')) {
    try {
      const holder = recipients.find((r) => r.role === 'primary');
      const { reserviceReportCopyGateOn } = require('./reservice-report');
      // A complaint visit's report carries no card, so its email names none.
      const callback = reserviceReportCopyGateOn() && service.is_callback === true;
      if (holder && !callback) {
        // The card the live report shows: the report route's own composer,
        // on the row this sender loaded with the report's frozen identity
        // applied (loadServiceRecord), as the report route does. So the line
        // and the report read the same premises. Best-effort by contract:
        // null on any failure.
        const crossSell = await require('./cross-sell').buildReportCrossSell(service, db);
        // The customer's own card: with GATE_REFERRAL_STEP2 on, the report
        // page's per-customer reward decision. A card that cannot be read is
        // no card: the service offer still rides the line.
        let referralCard = null;
        try {
          referralCard = await require('../referral-share').composeReferralCard({ customerId: service.customer_id });
        } catch (err) {
          logger.warn(`[report-email] referral card skipped (code=${err?.code || 'none'})`);
        }
        if (crossSell || referralCard) {
          // The customer's choices are read ONCE, AFTER the cards are
          // composed (pricing can take seconds): a customer who turned
          // offers off or unsubscribed in the meantime gets no line. The
          // referral part is a referral ask too, so the same read gives its
          // own answer, apart from the service offer.
          const consent = await require('../email-division/eligibility')
            .embeddedLineConsent({ customerId: service.customer_id, email: holder.email });
          if (consent.pitch) {
            offerLine = require('../doc-offer-email-line').docOfferEmailLine({
              crossSell, referral: consent.referralAsk ? referralCard : null, url: fullReportUrl, place: 'report',
            });
          }
        }
      }
    } catch (err) {
      logger.warn(`[report-email] offer line skipped (code=${err?.code || 'none'})`);
    }
  }
  const pendingAgreementAppend = await require('../closeout-pending-agreement').buildReportEmailPendingAgreementAppend({ recipients, service, data, reportUrl: fullReportUrl, db, logger });
  // Post-render fence (codex P1 #3093 r36): re-verify assessment revision before dispatch.
  if (typeof verifyBeforeSend === 'function') {
    // Report WHICH assessment this render actually used (codex P1 #3135 r3).
    // The worker resolves the assessment before the render and the builder
    // resolves it again during the render; because the record backlink is
    // explicitly non-unique, a row confirmed or relinked in between can become
    // the renderer's selection while the worker sealed the previous one. The
    // fence can only be trusted if it seals the copy the customer is actually
    // about to receive, so the render's own answer is passed back to it.
    const stillSafe = await verifyBeforeSend({
      renderedAssessmentId: data?.lawnAssessment?.assessmentId || null,
      ...(propertyHistoryEnabled ? { renderedLawnHistoryIdentity } : {}),
    });
    if (!stillSafe) {
      return { ok: false, error: 'Report copy changed during render — deferring send', retryable: true };
    }
  }

  // Re-entry correction fence + send seal (codex P1 PR #3180 r2/r3): an
  // admin correction landing while this email built/rendered would dispatch
  // pre-correction guidance in the immutable body and attachment — the
  // reentryRev PDF-key component only fences the storage cache, not this
  // send. Under a short advisory-locked transaction: re-read the revision
  // (a mismatch defers retryably so the retry rebuilds from the corrected
  // row) and stamp the send-window seal. The correction PATCH takes the
  // SAME lock and refuses while a fresh seal exists, so it can commit
  // neither between this check and the seal becoming visible, nor while
  // dispatch is settling. No soft-catch anywhere in the fence: failing to
  // prove the revision must defer, never send unverified.
  const sealFresh = await db.transaction(async (trx) => {
    await trx.raw(
      'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
      [REENTRY_SEND_LOCK_CLASS, String(recordId)],
    );
    const liveNotesRow = await trx('service_records')
      .where({ id: recordId })
      .first('structured_notes');
    if (reentryRevFromNotes(liveNotesRow?.structured_notes) !== preSendReentryRev) return false;
    // Atomic key merge — a concurrent structured_notes writer's keys must
    // survive the seal stamp (same clobber-avoidance rule as every other
    // structured_notes write).
    await trx('service_records').where({ id: recordId }).update({
      structured_notes: trx.raw(
        `COALESCE(structured_notes::jsonb, '{}'::jsonb) || jsonb_build_object('${REENTRY_SEND_SEAL_KEY}', to_jsonb(?::text))`,
        [new Date().toISOString()],
      ),
    });
    return true;
  });
  if (!sealFresh) {
    return { ok: false, error: 'Re-entry guidance corrected during render — deferring send', retryable: true };
  }
  try {

  // Re-entry locking may wait past the lawn seal TTL; verify its owner again.
  if (verifySendSealHeld && !(await verifySendSealHeld())) {
    return { ok: false, error: 'Report copy seal lost — deferring send', retryable: true };
  }

  const serviceLabel = serviceDisplayName(data);
  const templateOutcomes = await Promise.allSettled(
    recipients.map((recipient) => EmailTemplateLibrary.sendTemplate({
        templateKey: 'service.report_ready',
        to: recipient.email,
        payload: serviceReportTemplatePayload({
          recipient,
          data,
          reportUrl: fullReportUrl,
          serviceLabel,
          pdf,
          inspectionCreditNote,
          firstReport, petProfile: recipientPetProfile(recipient, petProfile),
        }),
        bodyAppend: reportRecipientBodyAppend(recipient, { pendingAgreementAppend, offerLine }),
        recipientType: 'customer',
        recipientId: service.customer_id || null,
        triggerEventId: `service_report_ready:${recordId}:${recipient.role || 'recipient'}`,
        idempotencyKey: serviceReportEmailIdempotencyKey(recordId, recipient, idempotencyKeySuffix),
        categories: ['service_report_v1'],
        // dateOnlyStamp: raw pg DATE interpolation printed the entire
        // Date.toString() into the customer's attachment name.
        attachments: pdf ? [pdfAttachment(`waves-service-report-${dateOnlyStamp(data.serviceDate) || recordId}.pdf`, pdf)] : [],
        // Fires immediately before the provider call; false aborts the queued
        // row before dispatch (read as `sent: false` → blocked below).
        onQueued: () => contactStillAllows(recipient),
      }).then((result) => ({ recipient, result }))),
  );
  const sent = [];
  const blocked = [];
  const failed = [];
  for (const [index, outcome] of templateOutcomes.entries()) {
    const recipient = recipients[index];
    if (outcome.status === 'fulfilled') {
      if (outcome.value.result?.blocked) {
        blocked.push({ recipient: outcome.value.recipient, reason: outcome.value.result.reason });
      } else if (outcome.value.result?.sent === false) {
        blocked.push({
          recipient: outcome.value.recipient,
          reason: outcome.value.result.reason || outcome.value.result.message?.error_message || 'Email not retryable',
        });
      } else {
        sent.push(outcome.value.result);
      }
    } else {
      failed.push({ recipient, error: outcome.reason });
    }
  }
  await postSendReportAgreementReminder(pendingAgreementAppend, templateOutcomes, service, data);
  let legacyRecipients = recipients;
  if (!sent.length && failed.length && failed.every(({ error }) => canFallbackFromTemplateEmailError(error))) {
    if (!legacyTemplateFallbackAllowed()) {
      const err = failed[0]?.error || new Error('Email template unavailable');
      logger.error(`[service-report-v1-email] Legacy fallback disabled in production for ${recordId} — service.report_ready template send required: ${errorMessage(err)}`);
      return {
        ok: false,
        error: 'Email send unavailable: service.report_ready template path failed and legacy fallback is disabled in production',
        failedCount: failed.length,
        blockedCount: blocked.length,
        attachedPdf: !!pdf,
      };
    }
    legacyRecipients = failed.map(({ recipient }) => recipient).filter(Boolean);
    logger.warn(`[service-report-v1-email] Template unavailable for ${recordId}; falling back to legacy renderer for ${legacyRecipients.length} recipient(s): ${errorMessage(failed[0]?.error)}`);
  } else if (failed.length) {
    const err = failed[0]?.error || new Error('Email delivery failed');
    logger.warn(`[service-report-v1-email] Template service report ${recordId} delivered to ${sent.length} recipient(s), ${blocked.length} blocked, ${failed.length} failed; queue will retry failed recipient(s): ${errorMessage(err)}`);
    return {
      ok: false,
      error: errorMessage(err),
      messageId: emailMessageId(sent[0]) || null,
      messageIds: sent.map(emailMessageId).filter(Boolean),
      recipientCount: sent.length,
      failedCount: failed.length,
      blockedCount: blocked.length,
      attachedPdf: !!pdf,
    };
  } else if (sent.length) {
    logger.info(`[service-report-v1-email] Sent template service report ${recordId} to ${sent.length} recipient(s) for customer ${service.customer_id || 'unknown'}${blocked.length ? `; ${blocked.length} blocked` : ''}`);
    return {
      ok: true,
      messageId: emailMessageId(sent[0]) || null,
      messageIds: sent.map(emailMessageId).filter(Boolean),
      recipientCount: sent.length,
      failedCount: 0,
      blockedCount: blocked.length,
      attachedPdf: !!pdf,
    };
  } else if (blocked.length === recipients.length) {
    const reason = blocked[0]?.reason || 'Email suppressed';
    logger.warn(`[service-report-v1-email] Template service report ${recordId} blocked for all recipients: ${reason}`);
    return { ok: false, skipped: true, error: reason, attachedPdf: !!pdf };
  } else {
    const err = failed[0]?.error || new Error(blocked[0]?.reason || 'Email suppressed');
    logger.error(`[service-report-v1-email] Template send failed for ${recordId}: ${errorMessage(err)}`);
    return {
      ok: false,
      error: errorMessage(err),
      failedCount: failed.length,
      blockedCount: blocked.length,
      attachedPdf: !!pdf,
    };
  }

  const legacyOutcomes = await Promise.allSettled(legacyRecipients.map((recipient) => {
    const email = buildServiceReportV1Email({
      data: legacyRecipientData(data, recipient, fullPdfUrl),
      reportUrl: fullReportUrl,
      pdfAttached: !!pdf,
      inspectionCreditNote, petProfile: recipientPetProfile(recipient, petProfile),
    });
    return sendLegacyServiceReportEmail({
      recordId,
      customerId: service.customer_id || null,
      recipient,
      email,
      attachments,
      idempotencyKeySuffix,
      stillAllowed: () => contactStillAllows(recipient),
    });
  }));

  const legacySent = [];
  const legacyBlocked = [];
  const legacyFailed = [];
  for (const outcome of legacyOutcomes) {
    if (outcome.status === 'fulfilled') {
      if (outcome.value?.blocked) {
        legacyBlocked.push(outcome.value);
      } else {
        legacySent.push(outcome.value);
      }
    } else {
      legacyFailed.push(outcome.reason);
    }
  }

  if (!legacySent.length && legacyBlocked.length === legacyRecipients.length) {
    const reason = legacyBlocked[0]?.reason || 'Email suppressed';
    logger.warn(`[service-report-v1-email] Legacy service report ${recordId} blocked for all recipients: ${reason}`);
    return { ok: false, skipped: true, error: reason, blockedCount: blocked.length + legacyBlocked.length, attachedPdf: !!pdf };
  }

  if (!legacySent.length) {
    const err = legacyFailed[0] || new Error('Email delivery failed');
    logger.error(`[service-report-v1-email] Legacy send failed for ${recordId}: ${errorMessage(err)}`);
    return {
      ok: false,
      error: errorMessage(err),
      failedCount: legacyFailed.length || legacyRecipients.length,
      blockedCount: blocked.length + legacyBlocked.length,
      attachedPdf: !!pdf,
    };
  }

  if (legacyFailed.length) {
    const err = legacyFailed[0] || new Error('Email delivery failed');
    logger.warn(`[service-report-v1-email] Legacy service report ${recordId} delivered to ${legacySent.length} recipient(s), ${legacyBlocked.length} blocked, ${legacyFailed.length} failed; queue will retry failed recipient(s): ${errorMessage(err)}`);
    return {
      ok: false,
      error: errorMessage(err),
      messageId: emailMessageId(legacySent[0]) || null,
      messageIds: legacySent.map(emailMessageId).filter(Boolean),
      recipientCount: legacySent.length,
      failedCount: legacyFailed.length,
      blockedCount: blocked.length + legacyBlocked.length,
      attachedPdf: !!pdf,
    };
  }

  const totalBlocked = blocked.length + legacyBlocked.length;
  const partial = totalBlocked ? `; ${totalBlocked} blocked` : '';
  logger.info(`[service-report-v1-email] Sent service report ${recordId} to ${legacySent.length} recipient(s) for customer ${service.customer_id || 'unknown'}${partial}`);
  return {
    ok: true,
    messageId: emailMessageId(legacySent[0]) || null,
    messageIds: legacySent.map(emailMessageId).filter(Boolean),
    recipientCount: legacySent.length,
    failedCount: legacyFailed.length,
    blockedCount: totalBlocked,
    attachedPdf: !!pdf,
  };

  } finally {
    // Release the send seal however dispatch ended — every return above
    // passes through here. Best-effort: a failed release leaves the seal
    // to expire via the PATCH-side TTL rather than failing the send.
    await db('service_records').where({ id: recordId }).update({
      structured_notes: db.raw(`(COALESCE(structured_notes::jsonb, '{}'::jsonb) - '${REENTRY_SEND_SEAL_KEY}')`),
    }).catch((sealErr) => {
      logger.warn(`[service-report-v1-email] send-seal release failed for ${recordId}: ${sealErr.message}`);
    });
  }
}

module.exports = {
  buildServiceReportV1Email,
  legacyRecipientData,
  serviceReportTemplatePayload,
  visitDoneLine,
  sendServiceReportV1Email,
  REENTRY_SEND_LOCK_CLASS,
  REENTRY_SEND_SEAL_KEY,
  REENTRY_SEND_SEAL_TTL_MS,
};
