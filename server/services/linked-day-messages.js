'use strict';

/**
 * What a customer gets for the linked jobs of one day (GATE_LINKED_JOBS_ONE_INVOICE): one text and one email, both to
 * the day's list of reports. The list is the page grouped visits already used, /visit/:token.
 * A home's own contacts (a tenant, a second contact) never get the list or the bill: only that home's report, as today.
 */
const crypto = require('crypto');
const db = require('../models/db');
const { portalUrl, publicPortalUrl } = require('../utils/portal-url');
const { etDateString } = require('../utils/datetime-et');
const { shortenOrPassthrough } = require('./short-url');
const { renderSmsTemplate } = require('./sms-template-renderer');
const { invoiceAmountDue, isInvoiceCollectibleStatus } = require('./invoice-helpers');
const { homeColumns, homeAddress } = require('./linked-day-jobs');

const EMAIL_TEMPLATE = 'service.same_day_reports';
const WITH_INVOICE = ['service_report_v1_with_invoice', 'service_complete_with_invoice'];
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

const longDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
/** "today", or the date when the customer gets them on a later day. */
const dayWords = (day, on = etDateString()) => (day === on ? 'today' : `on ${longDay(day)}`);

/** The link to the day's list of reports, made once per group. */
async function reportsUrl(group) {
  const key = process.env.DATA_HYGIENE_VAULT_KEY;
  if (!key) throw new Error('The reports link cannot be made: its key is not set');
  try {
    const token = await db.transaction(async (trx) => {
      const row = await trx('linked_day_groups').where({ id: group.id }).forUpdate().first('list_token_enc');
      if (row.list_token_enc) return (await trx.raw('SELECT pgp_sym_decrypt(?, ?) AS token', [row.list_token_enc, key])).rows[0].token;
      const fresh = crypto.randomBytes(32).toString('hex');
      await trx('linked_day_groups').where({ id: group.id })
        .update({ list_token_hash: sha256(fresh), list_token_enc: trx.raw('pgp_sym_encrypt(?, ?)', [fresh, key]) });
      return fresh;
    });
    return portalUrl(`/visit/${token}`);
  } catch {
    // A query error carries its bound values: never the token or the key.
    throw new Error('The reports link could not be made');
  }
}

/** Where an app notification about this visit's report opens when its text spoke for the day's linked jobs: the list. Else null. */
async function listPath(customerId, visitId) {
  const group = await db('linked_day_groups as g').join('linked_day_jobs as j', 'j.group_id', 'g.id')
    .where({ 'g.customer_id': customerId, 'j.scheduled_service_id': visitId }).whereIn('j.state', ['billed', 'sent']).first('g.id');
  return group ? new URL(await reportsUrl(group)).pathname : null;
}

/**
 * The one text, in place of the text of the job whose close-out bills for all (`type`, what that job would have sent).
 * A decline, account credit, a bank payment still clearing or a billing hold: the reports only, as that job's own text
 * would have had no pay link either. Null when this run does not bill for them all.
 */
async function combinedText({ run, svc, invoice, payUrl, reviewSuffix, type, paidNow }) {
  if (!run.bills) return null;
  const vars = {
    first_name: svc.first_name || '', job_count: String(run.count), day: dayWords(run.day),
    reports_url: await shortenOrPassthrough(run.reportsUrl, {
      kind: 'service_report', entityType: 'linked_day_groups', entityId: run.groupId, customerId: svc.customer_id, codePrefix: 'reports',
    }),
  };
  let text = { templateKey: 'linked_jobs_complete', type: 'service_complete', vars };
  if (paidNow) {
    const { amount, receiptUrl } = await require('./invoice').receiptSmsFacts(invoice);
    text = { templateKey: 'linked_jobs_complete_paid', type: 'service_complete_paid_receipt', vars: { ...vars, amount, receipt_url: receiptUrl } };
  } else if (WITH_INVOICE.includes(type) && payUrl) {
    text = { templateKey: 'linked_jobs_complete_with_invoice', type: 'service_complete_with_invoice', vars: { ...vars, pay_url: payUrl } };
  }
  const links = Object.keys(text.vars).filter((name) => name.endsWith('_url'));
  const body = await renderSmsTemplate(text.templateKey, text.vars, {
    workflow: 'linked_jobs_complete', entity_type: 'customer', entity_id: svc.customer_id,
  }, { throwOnError: true, requiredVars: links });
  if (!body) throw new Error(`SMS template ${text.templateKey} is missing, inactive or has lost a link`);
  // No picture: one home's does not speak for all of them.
  return { body: `${body}${reviewSuffix}`.trim(), truncated: false, previewAsset: null, type: text.type, templateKey: text.templateKey };
}

/** The reports the messages promise, each with its link made. One that cannot be made stops the messages: they are tried again. */
async function ensureReports(jobs) {
  const records = await db('service_records').whereIn('id', jobs.map((job) => job.service_record_id)).select('id', 'scheduled_service_id', 'structured_notes');
  const reports = [];
  for (const record of require('./visit-completion-summary').publishableSummaryItems(records)) {
    const token = await require('../routes/reports-public').ensureReportToken(record.id);
    if (!token) throw new Error(`No report link for service record ${record.id}`);
    reports.push({ recordId: record.id, visitId: record.scheduled_service_id, url: `${publicPortalUrl()}/report/${token}` });
  }
  return reports;
}

/** A home's own contacts who get report texts got the anchor job's when its text went out: now the other jobs', at the same time. */
async function textContacts(customerId, anchor, reports) {
  const { notifyContactsReportReady, MESSAGE_TYPE } = require('./contact-report-text');
  const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
  const sent = await excludeUnresolvedSendReservations(db('sms_log').where({ customer_id: customerId, message_type: MESSAGE_TYPE })
    .whereRaw("metadata->>'contact_report_source' = ?", [`record:${anchor.service_record_id}`])).first('scheduled_for');
  if (!sent) return;
  const { phone } = await db('customers').where({ id: customerId }).first('phone');
  for (const report of reports.filter((one) => one.recordId !== anchor.service_record_id)) {
    await notifyContactsReportReady({ customerId, sourceKey: `record:${report.recordId}`, reportUrl: report.url, scheduledServiceId: report.visitId, notBefore: sent.scheduled_for, excludePhone: phone });
  }
}

/** The one email. Each address once per group, however often this runs. */
async function emailReports(group, { count, url, recordId }) {
  // The switch every report email obeys, asked for the technician who closed the job that billed.
  const { technician_id: technicianId } = await db('service_records').where({ id: recordId }).first('technician_id');
  const { runtimeServiceReportFlag } = require('./complete-scheduled-service');
  if (!await runtimeServiceReportFlag({ technicianId }, 'service_report_email_delivery_enabled', 'SERVICE_REPORT_EMAIL_DELIVERY_ENABLED', false)) return;
  const customer = await require('./customer-contact').withAccountPrimaryContactStrict(await db('customers').where({ id: group.customer_id }).first());
  const prefs = await db('notification_prefs').where({ customer_id: group.customer_id }).first() || {};
  if (prefs.email_enabled === false || prefs.service_completed === false) return;
  for (const recipient of await require('./contact-notification-prefs').reportEmailRecipients(customer, prefs, 'holder')) {
    try {
      await require('./email-template-library').sendTemplate({
        templateKey: EMAIL_TEMPLATE, to: recipient.email,
        payload: { first_name: recipient.name || 'there', job_count: String(count), day: dayWords(group.day), reports_url: url },
        recipientType: 'customer', recipientId: customer.id, idempotencyKey: `linked_day:${group.id}:${sha256(recipient.email.toLowerCase())}`,
        triggerEventId: `linked_day:${group.id}`, categories: ['service_visit_summary'], suppressionGroupKey: 'service_operational',
        suppressProviderErrorLog: true,
      });
    } catch (err) {
      // The office switched the email off: a decision, not a failure.
      // A provider's own words can name the address, and this error is logged and saved.
      if (err?.code !== 'EMAIL_TEMPLATE_DISABLED') throw new Error(`The reports email was not accepted (${err?.code || err?.name || 'error'})`);
    }
  }
}

/** The list behind the link: null when the token is not a linked day's. The bill shows once it is
 * paid, or while it is owed and nothing (a dispute, a wrong number) holds its pay link back. */
async function readList(token, conn, publishable) {
  const group = await conn('linked_day_groups').where({ list_token_hash: sha256(token) }).whereIn('status', ['releasing', 'sent'])
    .first('id', 'customer_id', 'invoice_id', 'anchor_service_id', conn.raw("to_char(service_date, 'YYYY-MM-DD') as day"));
  if (!group) return null;
  const rows = await conn('linked_day_jobs as j').join('service_records as r', 'r.id', 'j.service_record_id')
    .join('scheduled_services as s', 's.id', 'j.scheduled_service_id').join('customers as c', 'c.id', 's.customer_id')
    .leftJoin('customer_properties as p', function ownProperty() { this.on('p.id', '=', 's.property_id').andOn('p.customer_id', '=', 's.customer_id'); })
    .leftJoin('estimates as e', 'e.id', 's.source_estimate_id')
    // Only what is still this customer's: a visit or record moved to another account shows nothing of it here.
    .where('j.group_id', group.id).whereIn('j.state', ['billed', 'sent']).where('s.customer_id', group.customer_id)
    .where('r.customer_id', group.customer_id).whereRaw('r.scheduled_service_id = s.id').orderBy('s.window_start').orderBy('s.id')
    .select('r.id', 'r.service_type', 'r.structured_notes', 'r.report_view_token',
      ...homeColumns(conn));
  const visible = publishable(rows);
  if (!visible.length) return null;
  const invoice = await conn('invoices').where({ customer_id: group.customer_id })
    .where(group.invoice_id ? { id: group.invoice_id } : { scheduled_service_id: group.anchor_service_id })
    .whereNull('payer_id').orderBy('created_at', 'desc').first();
  const showBill = invoice && (['paid', 'processing'].includes(invoice.status) || (isInvoiceCollectibleStatus(invoice.status)
    && !['draft', 'scheduled'].includes(invoice.status) && !await require('./collections/collection-hold').shouldWithholdPayLink(invoice.customer_id, conn)));
  return {
    serviceDate: group.day, linkedJobs: true, items: visible.map((row) => ({ ...row, address: homeAddress(row) })),
    ...(showBill ? { invoice: { total: Number(invoice.total), due: invoiceAmountDue(invoice), url: `/pay/${invoice.token}` } } : {}),
  };
}

module.exports = { combinedText, dayWords, emailReports, ensureReports, listPath, textContacts, readList, reportsUrl };
