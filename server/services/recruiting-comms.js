/**
 * Recruiting comms (GATE_RECRUITING_COMMS) — applicant-facing SMS/email:
 * the submit confirmation, the interview self-scheduling invite + its
 * booked/rebooked confirmation, and whatever the admin stage-change
 * "notify" modal sends. Applicants are never customers or leads (the
 * call-pipeline job_applicant rule) — every send goes through
 * sendCustomerMessage with audience:'applicant' and an explicit
 * transactional_allowed consentBasis; SMS never calls twilio.sendSMS
 * directly, and email never goes through the templated
 * email-template-library (raw sendgrid-mail.sendOne + our own
 * email_messages ledger row, mirroring the contract-signed-email /
 * service-report direct-insert pattern).
 *
 * Routes stay thin: every render/send/eligibility decision lives here so
 * admin-careers.js and public-careers.js only wire HTTP shape.
 */

const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { renderSmsTemplate } = require('./sms-template-renderer');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { loadSuppressionState } = require('./messaging/validators/suppression');
const { activeSuppressionFor } = require('./email-template-library');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { lockSmsPhone, lockCustomerEmail } = require('../utils/customer-comms-lock');
const sendgrid = require('./sendgrid-mail');
const { isEnabled } = require('../config/feature-gates');
const { portalUrl } = require('../utils/portal-url');
const { formatETTime } = require('../utils/datetime-et');
const { effectiveSendMs, newerEvidence } = require('../utils/recruiting-thread-scope');
const { WAVES_ADDRESS_LINE, WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const { redactOfferLinks, redactOfferLinksTogether, offerLinkTokens } = require('../utils/offer-link-redaction');
const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
const { wrapServiceEmail, ctaButton, colors } = require('./email-template');

const CONTACT_EMAIL = 'contact@wavespestcontrol.com';
const FROM_EMAIL = 'contact@wavespestcontrol.com';
const FROM_NAME = 'Waves Pest Control';

// stage -> sms_templates base key (see the migration's TEMPLATES table).
const STAGE_KEYS = {
  application_received: 'job_application_received',
  interview_invite: 'job_interview_invite',
  interview_confirmation: 'job_interview_confirmation',
  // Job offer link (GATE_JOB_OFFERS): owner-pressed Send, see services/job-offers.js.
  offer_sent: 'job_offer_sent',
  // The one reminder of an open offer (GATE_JOB_OFFER_REMINDER): sent by the reminder pass, never by a press.
  offer_reminder: 'job_offer_reminder',
  // owner_reply: no template — the body is the owner's own words
  // (dashboard inbox reply / composer); message_type job_owner_reply.
  owner_reply: null,
};
// Stage → sendCustomerMessage purpose (policy.js). Every stage except the
// owner-authored reply is its own purpose name.
const STAGE_PURPOSE = {
  application_received: 'application_received',
  interview_invite: 'interview_invite',
  interview_confirmation: 'interview_confirmation',
  offer_sent: 'offer_sent',
  offer_reminder: 'offer_reminder',
  owner_reply: 'applicant_reply',
};

// The two stages whose text is a job offer link: the same link rules (the link must be in the text that goes out, and
// the stored text hides it).
const OFFER_STAGES = new Set(['offer_sent', 'offer_reminder']);
const isOfferStage = (stage) => OFFER_STAGES.has(stage);
// A stage whose text is tried once, when its sender runs: a text the rail holds (the send window, a lookup to try
// again) is not queued for a later replay. The reminder pass takes an offer once and sends in its own hours; a replay
// would go out later, with no pass to check the applicant's yes to texts again or to record that it went.
const TRIED_ONCE_STAGES = new Set(['offer_reminder']);
// Nothing tries such a text again and no person presses Send again, so a text that did not go is read fail-loud. It
// is 'blocked' only when the refusal is about the applicant: the rail refused it (opted out, suppressed, not a mobile
// line, no consent on record), or Twilio refused the number itself (unsubscribed at the carrier, not mobile, not a
// valid or routable number: the provider's own list). It is 'stale' when the caller's own check stopped it. Every
// other reason is on our side (a store or a template that could not be read, a disabled or broken template, a hold
// that nothing replays): 'failed', so the caller's job shows it. Other stages keep the outcome they had.
const APPLICANT_REFUSAL_CODE = /^(SUPPRESSED_[A-Z_]+|[A-Z_]*OPTED_OUT|NON_MOBILE_SMS_RECIPIENT|NO_CONSENT_RECORD|CONTACT_DECLINED)$/;
function triedOnceTextOutcome(stage, outcome, { code, providerErrorCode } = {}) {
  if (!TRIED_ONCE_STAGES.has(stage) || ['sent', 'uncertain', 'stale'].includes(outcome)) return outcome;
  if (code === 'RECRUITING_STALE') return 'stale';
  const { RECIPIENT_TERMINAL_TWILIO_CODES } = require('./messaging/providers/twilio-sms');
  const numberRefused = providerErrorCode != null && (RECIPIENT_TERMINAL_TWILIO_CODES || []).includes(String(providerErrorCode));
  const railRefused = outcome === 'blocked' && APPLICANT_REFUSAL_CODE.test(String(code || ''));
  return numberRefused || railRefused ? 'blocked' : 'failed';
}

// The gate a stage answers to. The offer text answers to GATE_JOB_OFFERS alone (the flow's own gate); the reminder
// needs its own gate as well; every other stage answers to recruitingComms.
function stageEnabled(stage) {
  if (stage === 'offer_sent') return isEnabled('jobOffers');
  if (stage === 'offer_reminder') return isEnabled('jobOffers') && isEnabled('jobOfferReminder');
  return isEnabled('recruitingComms');
}

const INTERVIEW_LINK_PLACEHOLDER = '[interview link]';

// Mirror the service.report_ready direct-send fallback's suppression
// semantics (server/services/service-report/email-delivery.js) — this is
// the same style of direct sendgrid.sendOne + own email_messages ledger row
// that bypasses the templated send path, so it must honor the same
// email_suppressions rows the templated path checks on its own.
const RECRUITING_SUPPRESSION_GROUP_KEY = 'recruiting_operational';
const RECRUITING_SUPPRESSION_TEMPLATE = {
  send_stream: 'recruiting_operational',
  suppression_group_key: 'recruiting_operational',
};

// ---------------------------------------------------------------- masking

// Log-safe error summary: Knex query errors interpolate their bindings into
// err.message (recipient email, message body, the bearer interview URL), so
// anything that may have thrown from a query logs only its class + code.
function errorSummary(err) {
  if (!err) return 'unknown';
  const name = err.name || 'Error';
  return err.code ? `${name} ${err.code}` : name;
}

// The ONE sender number for applicant texts — resolved through the same
// derivation services/twilio.js applies to a send with no customer location
// (deriveOutboundNumber → the Bradenton outbound line), then used for the
// durable ledger entry, the immediate send (metadata.fromNumber) and any
// queued replay row (from_phone), so the number an applicant replies TO is
// by construction the number the reply classifier compares against.
async function outboundNumberForApplicants() {
  try {
    const TwilioService = require('./twilio');
    const derived = await TwilioService.deriveOutboundNumber({});
    if (derived) return derived;
  } catch { /* fall through to the config default */ }
  try {
    return require('../config/twilio-numbers').getOutboundNumber('bradenton') || null;
  } catch {
    return null;
  }
}

// The job-offer link is the applicant's signing credential: every STORED copy (comms history, email ledger subject, html
// and text, deferred queue row; the SMS log and messages rows through twilio.js) keeps the path with the token hidden
// (utils/offer-link-redaction.js). The provider still gets the full body.
const maskOfferLink = (text) => redactOfferLinks(String(text == null ? '' : text));

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '').replace(/^1(\d{10})$/, '$1');
  if (digits.length !== 10) return '***';
  return `(${digits.slice(0, 3)}) ***-${digits.slice(6)}`;
}

function maskEmail(email) {
  const text = String(email || '').trim();
  const [local, domain] = text.split('@');
  if (!local || !domain) return '***';
  return `${local.slice(0, 1)}***@${domain.toLowerCase()}`;
}

// ------------------------------------------------------------- contact/vars

function contactOf(app) {
  let snap = app && app.contact_snapshot;
  if (typeof snap === 'string') {
    try { snap = JSON.parse(snap); } catch { snap = {}; }
  }
  snap = snap || {};
  return {
    name: snap.name || '',
    phone: snap.phone || null,
    email: snap.email || null,
    city: snap.city || null,
  };
}

function firstNameOf(name) {
  return String(name || '').trim().split(/\s+/)[0] || 'there';
}

function interviewUrlFor(token) {
  if (!token) return null;
  return portalUrl(`/careers/interview/${token}`);
}

// "Tue Sep 22 at 4:30 PM ET" — the ET calendar day + wall-clock time of the
// slot instant. Kept in English abbreviated form regardless of applicant
// language (matches the single example the copy spec gives for both the
// en and es template rows, which share this same rendered value).
function formatInterviewWhen(startIso) {
  if (!startIso) return '';
  const d = startIso instanceof Date ? startIso : new Date(startIso);
  if (Number.isNaN(d.getTime())) return '';
  const weekday = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' });
  const monthDay = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
  return `${weekday} ${monthDay} at ${formatETTime(d)} ET`;
}

function interviewModeLine(mode, language) {
  if (language === 'es') {
    return mode === 'in_person'
      ? `Te esperamos en ${WAVES_ADDRESS_LINE} el`
      : 'Te llamaremos a este numero el';
  }
  return mode === 'in_person'
    ? `See you at ${WAVES_ADDRESS_LINE} on`
    : "We'll call you at this number on";
}

function languageOf(app) {
  return app && app.language === 'es' ? 'es' : 'en';
}

function buildVars(app, stage) {
  const contact = contactOf(app);
  const first = firstNameOf(contact.name);
  if (stage === 'application_received') {
    return { first_name: first };
  }
  if (stage === 'interview_invite') {
    return { first_name: first, interview_url: interviewUrlFor(app.interview_token) || '' };
  }
  if (isOfferStage(stage)) {
    // The offer's own values (link, expiry day, title, sender) come from the caller (opts.vars).
    return { first_name: first };
  }
  if (stage === 'interview_confirmation') {
    const language = languageOf(app);
    return {
      interview_mode_line: interviewModeLine(app.interview_mode, language),
      interview_when: formatInterviewWhen(app.interview_at),
      interview_url: interviewUrlFor(app.interview_token) || '',
    };
  }
  return {};
}

// ------------------------------------------------------------------- SMS

async function renderStageSmsBody(app, stage, vars) {
  const baseKey = STAGE_KEYS[stage];
  if (!baseKey) return { body: null, templateKey: null };
  const language = languageOf(app);
  const context = { workflow: baseKey, entity_type: 'job_application', entity_id: app.id };
  if (language === 'es') {
    const esBody = await renderSmsTemplate(`${baseKey}_es`, vars, context);
    if (esBody) return { body: esBody, templateKey: `${baseKey}_es` };
  }
  const body = await renderSmsTemplate(baseKey, vars, context);
  return { body: body || null, templateKey: baseKey };
}

// --------------------------------------------------------------- email copy

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapEmailHtml({ heading, paragraphs, buttonUrl, buttonLabel, signoff, lang = 'en' }) {
  const parts = [
    `<h2 style="margin:0 0 16px 0;font-family:${colors.HEADING_FONT};font-size:20px;line-height:1.25;color:${colors.NAVY};font-weight:${colors.HEADING_WEIGHT};">${escapeHtml(heading)}</h2>`,
  ];
  for (const p of paragraphs) {
    parts.push(`<p style="font-family:${colors.FONT};font-size:15px;line-height:1.58;margin:0 0 14px 0;color:${colors.BODY};">${escapeHtml(p)}</p>`);
  }
  if (buttonUrl) {
    const safeHref = escapeHtml(buttonUrl);
    parts.push(`<div style="margin:24px 0 14px 0;text-align:center;">${ctaButton(safeHref, escapeHtml(buttonLabel || buttonUrl))}</div>`);
    parts.push(`<p style="font-family:${colors.FONT};font-size:14px;line-height:1.5;color:${colors.MUTED};word-break:break-all;margin:0 0 14px 0;">${safeHref}</p>`);
  }
  if (signoff) {
    parts.push(`<p style="font-family:${colors.FONT};font-size:15px;line-height:1.58;margin:16px 0 0 0;color:${colors.BODY};">${escapeHtml(signoff)}</p>`);
  }
  return wrapServiceEmail({
    preheader: paragraphs[0] ? escapeHtml(paragraphs[0]) : escapeHtml(heading),
    body: parts.join('\n'),
    lang,
    appPromo: false,
  });
}

// The job-offer email (GATE_JOB_OFFERS) and its one reminder (GATE_JOB_OFFER_REMINDER). Owner-approved words, spec
// 2026-11-19: the two differ in the subject and the first paragraph only ("same shape"). English only. No reply-time
// promise: the expiry day is the only date. The sign-off is the sender's own name: the technicians row that pressed
// Send (the reminder takes it from the offer that was sent).
const OFFER_EMAIL_OPENERS = {
  offer_sent: { subject: 'Your job offer from Waves', opener: (first, vars) => `Hi ${first}, I'd like you to join Waves as a ${vars.job_title}.` },
  offer_reminder: { subject: 'Your job offer is still open', opener: (first, vars) => `Hi ${first}, your job offer from Waves is still open until ${vars.expires_on}.` },
};
function buildOfferEmail(stage, first, vars) {
  const { subject, opener } = OFFER_EMAIL_OPENERS[stage];
  const paragraphs = [
    opener(first, vars),
    'Your offer has your start date and pay. Please read it and the Technician Terms, then sign on your phone or computer.',
    `It stays open until ${vars.expires_on}. Please don't give notice at your current job until you have signed it with a start date and received written clearance from the owner.`,
  ];
  const buttonLabel = 'Read your offer';
  const signoff = `${vars.sender_name}, owner`;
  return {
    subject,
    html: wrapEmailHtml({ heading: 'Your job offer', paragraphs, buttonUrl: vars.offer_link, buttonLabel, signoff, lang: 'en' }),
    text: `${paragraphs.join('\n\n')}\n\n${vars.offer_link}\n\n${signoff}`,
    buttonLabel,
    lang: 'en',
  };
}

function buildEmailContent(app, stage, vars) {
  const language = languageOf(app);
  const first = firstNameOf(contactOf(app).name);
  const isEs = language === 'es';

  const lang = isEs ? 'es' : 'en';

  if (stage === 'application_received') {
    const subject = isEs ? 'Recibimos tu solicitud' : 'We received your application';
    const intro = isEs
      ? `Hola ${first}, gracias por postularte a Waves Pest Control. Adam, el dueño, lee cada solicitud personalmente y te llamará o enviará un mensaje directamente si parece una buena opción.`
      : `Hi ${first}, thanks for applying to Waves Pest Control. Adam, the owner, reads every application himself and will call or text you directly if it looks like a fit.`;
    const contactLine = isEs
      ? `Si tienes preguntas, llama o envia un mensaje de texto al ${WAVES_SUPPORT_PHONE_DISPLAY}.`
      : `If you have questions, call or text ${WAVES_SUPPORT_PHONE_DISPLAY}.`;
    return {
      subject,
      html: wrapEmailHtml({ heading: subject, paragraphs: [intro, contactLine], lang }),
      text: `${intro}\n\n${contactLine}`,
      lang,
    };
  }

  if (stage === 'interview_invite') {
    const subject = isEs ? 'Programemos tu entrevista con Waves' : "Let's set up your interview with Waves";
    const intro = isEs
      ? `Hola ${first}, Waves Pest Control quisiera entrevistarte. Elige un horario por telefono o en persona que te convenga:`
      : `Hi ${first}, Waves Pest Control would like to interview you. Pick a phone or in-person time that works for you:`;
    const explain = isEs
      ? 'El enlace te permite elegir una llamada telefonica o una visita en persona a nuestra oficina en Bradenton.'
      : 'The link lets you choose a phone call or an in-person visit at our Bradenton office.';
    const buttonLabel = isEs ? 'Elegir horario' : 'Pick a time';
    return {
      subject,
      html: wrapEmailHtml({ heading: subject, paragraphs: [intro, explain], buttonUrl: vars.interview_url, buttonLabel, lang }),
      text: `${intro}\n\n${vars.interview_url}\n\n${explain}`,
      buttonLabel,
      lang,
    };
  }

  if (isOfferStage(stage)) return buildOfferEmail(stage, first, vars);

  if (stage === 'interview_confirmation') {
    const subject = isEs
      ? `Entrevista confirmada: ${vars.interview_when}`
      : `Interview confirmed: ${vars.interview_when}`;
    const line1 = isEs
      ? `Listo. ${vars.interview_mode_line} ${vars.interview_when}.`
      : `You're set. ${vars.interview_mode_line} ${vars.interview_when}.`;
    const changeLine = isEs
      ? 'Necesitas cambiarlo? Usa el mismo enlace:'
      : 'Need to change it? Use the same link:';
    const paragraphs = [line1, changeLine];
    if (app.interview_mode === 'in_person') {
      paragraphs.push(WAVES_ADDRESS_LINE);
      paragraphs.push(isEs ? 'Trae tu licencia de conducir.' : 'Bring your driver\'s license.');
    }
    const buttonLabel = isEs ? 'Cambiar horario' : 'Change time';
    return {
      subject,
      html: wrapEmailHtml({ heading: subject, paragraphs, buttonUrl: vars.interview_url, buttonLabel, lang }),
      text: `${paragraphs.join('\n\n')}\n\n${vars.interview_url}`,
      buttonLabel,
      lang,
    };
  }

  return { subject: '', html: '', text: '', lang };
}

// Settle the ledger row this send attempt owns — the shared tail of every
// pre-provider gate and the provider call itself. A no-op when the insert
// never produced a row (there is nothing to settle).
async function settleEmailRow(messageRow, sendAttemptToken, patch, conn = db) {
  if (!messageRow) return;
  await conn('email_messages')
    .where({ id: messageRow.id, send_attempt_token: sendAttemptToken })
    // 'sending' = this attempt claimed the provider boundary (claimEmailAttempt)
    .whereIn('status', ['queued', 'sending'])
    .update({ updated_at: new Date(), ...patch })
    .catch(() => {});
}

async function insertEmailLedgerRow({ app, to, subject, html, text, templateKey, sendAttemptToken }) {
  // One email is one record: a token found on an offer path in any part is hidden in every part, so a copy of it in
  // the subject (the editor takes a custom subject) goes when its link is only in the body.
  const [subjectSnapshot, htmlSnapshot, textSnapshot] = redactOfferLinksTogether([subject, html, text]);
  const rows = await db('email_messages').insert({
    provider: 'sendgrid',
    send_attempt_token: sendAttemptToken,
    template_key: templateKey,
    recipient_type: 'job_application',
    recipient_id: app.id,
    recipient_email_snapshot: to,
    from_name_snapshot: FROM_NAME,
    from_email_snapshot: FROM_EMAIL,
    reply_to_snapshot: CONTACT_EMAIL,
    subject_snapshot: subjectSnapshot,
    html_snapshot: htmlSnapshot,
    text_snapshot: textSnapshot,
    categories: JSON.stringify([templateKey]),
    status: 'queued',
    queued_at: new Date(),
    updated_at: new Date(),
  }).returning('*');
  return rows && rows[0];
}

// Everything that can refuse the send BEFORE SendGrid is ever called:
// suppression, supersession by a newer concurrent attempt, and the caller's
// own eligibility recheck. Returns an { outcome, code } to return early, or
// null to proceed to the provider.
async function checkEmailPreProviderGates({ app, stage, to, templateKey, messageRow, sendAttemptToken, beforeProvider }) {
  // Honor the suppression ledger BEFORE SendGrid — this direct-insert path
  // (unlike the templated email-template-library senders) previously had no
  // suppression check at all, so a bounced/unsubscribed applicant email
  // would still be sent (codex P1).
  let suppression;
  try {
    suppression = await activeSuppressionFor(RECRUITING_SUPPRESSION_TEMPLATE, to, RECRUITING_SUPPRESSION_GROUP_KEY);
  } catch (err) {
    // Pre-provider failure: fail closed (no send) AND settle the ledger row
    // we already own so it never sits 'queued' forever (Codex r6 P2).
    await settleEmailRow(messageRow, sendAttemptToken, {
      status: 'failed',
      error_message: `suppression lookup failed: ${errorSummary(err)}`.slice(0, 500),
    });
    logger.warn(`[recruiting-comms] suppression lookup failed (application ${app.id}, stage ${stage}): ${errorSummary(err)}`);
    return { outcome: 'failed', code: 'suppression_lookup_failed' };
  }
  if (suppression) {
    await settleEmailRow(messageRow, sendAttemptToken, {
      status: 'blocked',
      error_message: `Suppressed: ${suppression.suppression_type}${suppression.group_key ? ` (${suppression.group_key})` : ''}`.slice(0, 500),
    });
    logger.info(`[recruiting-comms] email blocked by suppression (application ${app.id}, stage ${stage})`);
    return { outcome: 'blocked', code: 'email_suppressed' };
  }

  // A concurrent resend owns this delivery (Codex r14 P2 / r18 P2): settle
  // this row and send nothing.
  if (messageRow && SUPERSEDABLE_STAGES.has(stage) && await claimEmailAttempt(app.id, templateKey, messageRow, sendAttemptToken)) {
    await settleEmailRow(messageRow, sendAttemptToken, {
      status: 'failed', error_message: 'superseded: a newer attempt of this stage exists',
    });
    return { outcome: 'stale', code: 'recruiting_superseded' };
  }
  // Eligibility immediately before SendGrid (Codex r9 P2): the ledger insert
  // and suppression lookup above are awaits during which the application can
  // change; a stale one settles its ledger row and sends nothing.
  if (typeof beforeProvider === 'function' && (await beforeProvider()) === false) {
    await settleEmailRow(messageRow, sendAttemptToken, {
      status: 'failed', error_message: 'stale: application changed before the provider handoff',
    });
    return { outcome: 'stale', code: 'recruiting_stale' };
  }
  return null;
}

// The provider call itself + outcome classification. Only reached once every
// pre-provider gate has cleared.
// Holds the application row FOR UPDATE through the SendGrid request (Codex
// r20 P1) — the same posture as the SMS locked handoff: a reject / withdraw
// / rebook cannot commit between the caller's final eligibility read (made
// through this transaction) and the provider request, so a dead invite or
// an obsolete confirmation never leaves.
async function sendEmailToProvider({ app, stage, to, subject, html, text, templateKey, messageRow, sendAttemptToken, beforeProvider }) {
  // The provider's answer is captured OUTSIDE the transaction's fate (Codex
  // r21 P2): once SendGrid accepted (or answered ambiguously), a failed
  // ledger write or a rejected commit is bookkeeping — it must never turn
  // the attempt into a definite 'failed' the admin would resend over.
  let provider = null;
  try {
    const stale = await db.transaction(async (trx) => {
      await trx('job_applications').where({ id: app.id }).forUpdate().first('id');
      if (typeof beforeProvider === 'function' && (await beforeProvider(trx)) === false) {
        await settleEmailRow(messageRow, sendAttemptToken, {
          status: 'failed', error_message: 'stale: application changed before the provider handoff',
        }, trx);
        return { outcome: 'stale', code: 'recruiting_stale' };
      }
      // The address's shared suppression lock (the SendGrid webhook takes the
      // same key before writing a bounce/complaint/unsubscribe), then the
      // suppression ledger re-read through this transaction right before the
      // request (Codex r22 P1): a suppression landing after the pre-provider
      // gate can no longer be overtaken by this send. Row lock → address key
      // is the established order.
      await lockCustomerEmail(trx, to);
      const suppression = await activeSuppressionFor(RECRUITING_SUPPRESSION_TEMPLATE, to, RECRUITING_SUPPRESSION_GROUP_KEY, trx);
      if (suppression) {
        await settleEmailRow(messageRow, sendAttemptToken, {
          status: 'blocked',
          error_message: `Suppressed: ${suppression.suppression_type}${suppression.group_key ? ` (${suppression.group_key})` : ''}`.slice(0, 500),
        }, trx);
        logger.info(`[recruiting-comms] email blocked by suppression at the handoff (application ${app.id}, stage ${stage})`);
        return { outcome: 'blocked', code: 'email_suppressed' };
      }
      provider = await dispatchEmailToProvider({ app, stage, to, subject, html, text, templateKey, messageRow, sendAttemptToken });
      return null;
    });
    if (stale) return stale;
  } catch (err) {
    if (!provider) {
      logger.error(`[recruiting-comms] email handoff transaction failed before the provider (application ${app.id}, stage ${stage}): ${errorSummary(err)}`);
      // The row was claimed ('sending') by claimEmailAttempt in its own
      // committed transaction — settle it, or it reads as an in-flight rival
      // to the next resend forever (Codex r23 P2).
      await settleEmailRow(messageRow, sendAttemptToken, {
        status: 'failed', error_message: `handoff failed before the provider: ${errorSummary(err)}`.slice(0, 500),
      });
      return { outcome: 'failed', code: 'handoff_transaction_failed' };
    }
    logger.warn(`[recruiting-comms] email handoff commit failed after the provider answered (application ${app.id}, stage ${stage}, outcome ${provider.result.outcome}): ${errorSummary(err)}`);
  }
  // Settlement after the lock, best-effort: a failure here leaves the row
  // 'sending' but never changes the outcome the applicant already got.
  await settleEmailRow(messageRow, sendAttemptToken, provider.settle);
  return provider.result;
}

// The SendGrid request + outcome classification. Returns the leg result and
// the ledger patch that records it — no ledger write of its own.
async function dispatchEmailToProvider({ app, stage, to, subject, html, text, templateKey, messageRow, sendAttemptToken }) {
  try {
    const result = await sendgrid.sendOne({
      to,
      fromEmail: FROM_EMAIL,
      fromName: FROM_NAME,
      replyTo: CONTACT_EMAIL,
      subject,
      html,
      text,
      categories: [templateKey],
      suppressErrorLog: true,
      // The body carries the bearer interview link — never let SendGrid
      // rewrite it through its click-tracking redirect (Codex r2 P2).
      disableTracking: true,
      customArgs: messageRow
        ? { email_message_id: messageRow.id, send_attempt_token: sendAttemptToken }
        : { send_attempt_token: sendAttemptToken },
    });
    return {
      result: { outcome: 'sent', code: null },
      settle: { status: 'sent', provider_message_id: result && result.messageId ? result.messageId : null, sent_at: new Date() },
    };
  } catch (err) {
    // A definite 4xx rejection (sendgrid.isDefiniteRejection — the same
    // canonical classification the other SendGrid callers use) really was
    // never accepted: 'failed'. A network error or 5xx/timeout (no status,
    // or ambiguous) may have gone out before the response — the ledger
    // status column has no CHECK constraint, so 'uncertain' is a real value,
    // not a euphemism for 'failed' (Codex P2).
    // No key means no request was made (sendOne refuses before it calls SendGrid): definite too, as the template
    // sender reads it (email-template-library).
    const definite = (err && err.code === 'SENDGRID_NOT_CONFIGURED') || sendgrid.isDefiniteRejection(err);
    const status = definite ? 'failed' : 'uncertain';
    logger.warn(`[recruiting-comms] SendGrid send failed (application ${app.id}, stage ${stage}, status ${(err && err.status) || 'unknown'}, outcome ${status})`);
    return {
      result: { outcome: status, code: err && err.status ? `sendgrid_${err.status}` : 'send_failed' },
      settle: { status, error_message: String((err && err.message) || 'send failed').slice(0, 500) },
    };
  }
}

async function sendRawEmail({ app, stage, to, subject, html, text, beforeProvider }) {
  const templateKey = `job_${stage}`;
  // Fresh per send attempt and echoed in SendGrid custom_args, so a
  // complaint/unsubscribe/bounce webhook that lands before the post-send
  // provider_message_id update can still correlate the event to THIS row
  // (the tracked-email handoff email-template-library.js uses — Codex r2 P1).
  const sendAttemptToken = crypto.randomUUID();
  let messageRow;
  try {
    messageRow = await insertEmailLedgerRow({ app, to, subject, html, text, templateKey, sendAttemptToken });
  } catch (err) {
    // Fail closed (Codex P1): the ledger row is what a bounce/complaint/
    // unsubscribe webhook and the reply classifier correlate a later event
    // back to. A send with no row to correlate against is untracked evidence
    // — refuse the send rather than let SendGrid dispatch it blind.
    logger.error(`[recruiting-comms] email_messages insert failed (application ${app.id}, stage ${stage}): ${errorSummary(err)}`);
    return { outcome: 'failed', code: 'ledger_write_failed' };
  }

  const gated = await checkEmailPreProviderGates({ app, stage, to, templateKey, messageRow, sendAttemptToken, beforeProvider });
  if (gated) return gated;

  return sendEmailToProvider({ app, stage, to, subject, html, text, templateKey, messageRow, sendAttemptToken, beforeProvider });
}

// The application receipt ("we received your application") is only
// worth sending while the owner has not moved on (Codex r20 P2): the
// application is still new/reviewed and no later-stage or owner text is
// live in the ledger — the same rule the replay recheck applies to a queued
// receipt (deferred-replay-registry checkReceiptSupersession). Reads through
// `conn` so the locked handoffs can consult it inside their transaction.
async function receiptStillEligible(applicationId, conn = db) {
  const row = await conn('job_applications').where({ id: applicationId }).first('status', 'comms_history');
  if (!row || !['new', 'reviewed'].includes(String(row.status || ''))) return false;
  const history = Array.isArray(row.comms_history) ? row.comms_history : [];
  return !history.some((e) => e && e.channel === 'sms' && e.stage !== 'application_received' && LIVE_ATTEMPT_OUTCOMES.includes(e.outcome));
}

// The interview_confirmation SMS is applicant-triggered (fire-and-forget off
// the public book route), unlike interview_invite's owner-initiated send —
// so it stays gated on real consent: either the applicant checked the SMS
// box on their application, or the owner already texted this applicant by
// hand (a prior 'sent' sms row in comms_history — the owner-initiated leg
// is allowed regardless of sms_consent, so this is real evidence of an
// established texting relationship, not a bypass).
function confirmationSmsEligible(app, { priorSmsSent = false } = {}) {
  return app.sms_consent === true || priorSmsSent === true;
}

// ------------------------------------------------------------- eligibility

async function channelEligibility(app) {
  const contact = contactOf(app);
  let sms = { available: false, to: null, reason: 'no_phone' };
  if (contact.phone) {
    sms = { available: true, to: maskPhone(contact.phone), reason: null };
    try {
      const state = await loadSuppressionState({ to: contact.phone }, {});
      if (state && state.suppression) {
        sms = { available: false, to: maskPhone(contact.phone), reason: 'suppressed' };
      }
    } catch (err) {
      // Preview is informational only — a lookup hiccup must not crash the
      // stage-preview endpoint. The real send still runs the authoritative
      // suppression check inside sendCustomerMessage.
      logger.warn(`[recruiting-comms] suppression lookup failed for preview (application ${app.id}): ${errorSummary(err)}`);
    }
  }
  let email = { available: false, to: null, reason: 'no_email' };
  if (contact.email) {
    email = { available: true, to: maskEmail(contact.email), reason: null };
    try {
      // Same ledger the send consults (checkEmailPreProviderGates): a
      // bounced/unsubscribed address must not be advertised as a usable
      // invite channel (Codex r16 P2).
      const suppression = await activeSuppressionFor(RECRUITING_SUPPRESSION_TEMPLATE, contact.email, RECRUITING_SUPPRESSION_GROUP_KEY);
      if (suppression) email = { available: false, to: maskEmail(contact.email), reason: 'suppressed' };
    } catch (err) {
      logger.warn(`[recruiting-comms] email suppression lookup failed for preview (application ${app.id}): ${errorSummary(err)}`);
    }
  }
  return { sms, email };
}

// ------------------------------------------------------------- history log

function historyEntry({ stage, channel, to, outcome, code, body, by }) {
  return {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    stage,
    channel,
    to: channel === 'sms' ? maskPhone(to) : maskEmail(to),
    outcome,
    code: code || null,
    // Every stored entry hides a job-offer link, whatever the stage or channel: an owner reply that pastes the link
    // must not leave the applicant's signing credential readable in the application history (GATE_JOB_OFFERS).
    body: maskOfferLink(body || ''),
    by: by || 'system',
  };
}

async function appendCommsHistory(applicationId, entries, conn = db) {
  if (!entries || !entries.length) return;
  await conn('job_applications')
    .where({ id: applicationId })
    .update({
      comms_history: db.raw("COALESCE(comms_history, '[]'::jsonb) || ?::jsonb", [JSON.stringify(entries)]),
      updated_at: new Date(),
    });
}

// Patch ONE existing comms_history entry in place (by its id) — used to
// reconcile a pre-handoff 'handoff' entry with the provider outcome. Constant
// SQL, parameterized bindings only.
async function finalizeCommsHistoryEntry(applicationId, entryId, patch, conn = db) {
  await conn('job_applications')
    .where({ id: applicationId })
    .update({
      comms_history: conn.raw(
        "COALESCE((SELECT jsonb_agg(CASE WHEN e->>'id' = ? THEN e || ?::jsonb ELSE e END) FROM jsonb_array_elements(COALESCE(comms_history, '[]'::jsonb)) AS e), '[]'::jsonb)",
        [entryId, JSON.stringify(patch)],
      ),
      updated_at: new Date(),
    });
}

// Outcome-CONDITIONAL reconcile: patch the entry only when its current
// outcome is one of the listed states — evidence is only ever moved
// forward, never downgraded (a 'handoff'/'uncertain'/'sent' entry is proof
// the applicant may hold the text and stays owner-only reply context).
// `transitions` = { <currentOutcome>: patch, ... }. Constant SQL, bound
// triples (id, outcome, patch).
async function reconcileCommsHistoryEntryByOutcome(applicationId, entryId, transitions, conn = db) {
  const entries = Object.entries(transitions || {});
  if (!entries.length) return;
  const cases = entries.map(() => "WHEN e->>'id' = ? AND e->>'outcome' = ? THEN e || ?::jsonb").join(' ');
  const bindings = entries.flatMap(([outcome, patch]) => [entryId, outcome, JSON.stringify(patch)]);
  await conn('job_applications')
    .where({ id: applicationId })
    .update({
      comms_history: conn.raw(
        `COALESCE((SELECT jsonb_agg(CASE ${cases} ELSE e END) FROM jsonb_array_elements(COALESCE(comms_history, '[]'::jsonb)) AS e), '[]'::jsonb)`,
        bindings,
      ),
      updated_at: new Date(),
    });
}

// Attempts of a stage that are still live — anything not settled as a
// definite non-send. Used for supersession only.
const LIVE_ATTEMPT_OUTCOMES = ['pending', 'handoff', 'sent', 'uncertain', 'deferred'];
// Stages where a second concurrent attempt is a DUPLICATE of the first
// (same stable link) rather than a distinct message: the replay rail's
// supersession (deferred-replay-registry.js) covers the same set.
const SUPERSEDABLE_STAGES = new Set(['interview_invite']);

// Two resends whose provider handoffs fall within this window are ONE
// intent (two admins clicking, a double click): the second must not reach
// the provider after the first already crossed the boundary (Codex r18 P2).
const RESEND_OVERLAP_WINDOW_MS = 2 * 60 * 1000;
const CROSSED_OUTCOMES = ['handoff', 'sent', 'uncertain'];

function normalizeCopy(text) {
  return String(text || '').replace(/\r\n/g, '\n').trim();
}

// A live same-stage attempt appended AFTER this entry (array order = commit
// order; appendCommsHistory is one atomic jsonb append per attempt).
function newerAttemptExists(history, entryId, stage, channel) {
  const list = Array.isArray(history) ? history : [];
  const mine = list.findIndex((e) => e && e.id === entryId);
  if (mine < 0) return false;
  return list.slice(mine + 1).some((e) => e && e.channel === channel && e.stage === stage && LIVE_ATTEMPT_OUTCOMES.includes(e.outcome));
}

// A same-stage attempt appended BEFORE this entry that already crossed the
// provider boundary inside the overlap window — the interleaving where the
// earlier request stamped its handoff before this one's 'pending' append
// landed, so the newer-attempt rule alone would let both send.
function overlappingCrossedAttempt(history, entryId, stage, channel, nowMs) {
  const list = Array.isArray(history) ? history : [];
  const mine = list.findIndex((e) => e && e.id === entryId);
  if (mine < 0) return false;
  return list.slice(0, mine).some((e) => {
    if (!e || e.channel !== channel || e.stage !== stage || !CROSSED_OUTCOMES.includes(e.outcome)) return false;
    const crossedAt = Date.parse(e.handoff_at || e.replay_attempted_at || e.at || '');
    return Number.isFinite(crossedAt) && nowMs - crossedAt < RESEND_OVERLAP_WINDOW_MS;
  });
}

// The immediate path's LOCKED provider handoff (Codex r19 P1) — the same
// posture as the deferred replay's smsHandoff: the application row is held
// FOR UPDATE from the supersession + eligibility reads through the provider
// request, so a withdraw/reject/rebook cannot commit between them and
// Twilio — it waits and then re-derives from the committed row. Inside the
// lock: (1) supersession — a NEWER same-stage attempt, or an OLDER one that
// already crossed the boundary inside the overlap window (Codex r14/r18
// P2), refuses this one; (2) the caller's eligibility read, through this
// same transaction; (3) the pipeline's own fresh rechecks, then the
// pending → handoff stamp right before the SDK request (onProviderStart).
function lockedRecruitingHandoff({ app, stage, handoffEntry, legEligible, phone }) {
  return (handoff) => db.transaction(async (trx) => {
    // The shared SMS phone lock FIRST (Codex r30 P1), then the application
    // row — the order every other SMS handoff keeps (customer-comms → phone
    // → rows). applyInboundOptout takes the same phone lock to commit a
    // STOP, so a STOP that lands after the pipeline's fresh suppression
    // read either commits before this handoff's authority reads or waits
    // until after the provider request — never in between.
    await lockSmsPhone(trx, phone || contactOf(app).phone);
    const row = await trx('job_applications').where({ id: app.id }).forUpdate().first('comms_history');
    const history = row && row.comms_history;
    if (SUPERSEDABLE_STAGES.has(stage)
      && (newerAttemptExists(history, handoffEntry.id, stage, 'sms') || overlappingCrossedAttempt(history, handoffEntry.id, stage, 'sms', Date.now()))) {
      return { ok: false, code: 'RECRUITING_SUPERSEDED', reason: 'a newer attempt of this stage exists', retryable: false };
    }
    if (!(await legEligible(trx))) {
      return { ok: false, code: 'RECRUITING_STALE', reason: 'application changed before the provider handoff', retryable: false };
    }
    return handoff(trx, async () => {
      await reconcileCommsHistoryEntryByOutcome(app.id, handoffEntry.id, {
        pending: { outcome: 'handoff', handoff_at: new Date().toISOString() },
      }, trx);
    });
  });
}

// The email leg's ledger is email_messages (one row per attempt, inserted
// before the provider call). Claiming the provider boundary for THIS row
// happens under the application row lock (Codex r18 P2): the claim stamps
// the row 'sending' and refuses when another attempt either is NEWER
// (queued_at, id total order — Codex r17 P2) or is OLDER and already
// crossed the boundary within the overlap window. Exactly one of two
// overlapping resends reaches SendGrid, whichever order they interleave.
// 'uncertain' is live too: a timed-out attempt may already be in the inbox
// (Codex r15 P2). Returns true when THIS attempt must not send.
async function claimEmailAttempt(applicationId, templateKey, messageRow, sendAttemptToken) {
  return db.transaction(async (trx) => {
    await trx('job_applications').where({ id: applicationId }).forUpdate().first('id');
    const rival = await trx('email_messages')
      .where({ recipient_type: 'job_application', recipient_id: applicationId, template_key: templateKey })
      .whereNot('id', messageRow.id)
      .whereIn('status', ['queued', 'sending', 'sent', 'uncertain'])
      .whereRaw(
        "((queued_at > ? OR (queued_at = ? AND id > ?)) OR (status IN ('sending', 'sent', 'uncertain') AND queued_at >= ?))",
        [messageRow.queued_at, messageRow.queued_at, messageRow.id, new Date(new Date(messageRow.queued_at).getTime() - RESEND_OVERLAP_WINDOW_MS)],
      )
      .first('id');
    if (rival) return true;
    await trx('email_messages')
      .where({ id: messageRow.id, status: 'queued', send_attempt_token: sendAttemptToken })
      .update({ status: 'sending', updated_at: new Date() });
    return false;
  });
}

// -------------------------------------------------------- edited-body link

function bodyKeepsInterviewLink(body, interviewUrl) {
  if (typeof body !== 'string' || !body) return false;
  if (body.includes(INTERVIEW_LINK_PLACEHOLDER)) return true;
  return !!interviewUrl && body.includes(interviewUrl);
}

function substituteInterviewLinkPlaceholder(body, interviewUrl) {
  if (typeof body !== 'string') return body;
  return body.split(INTERVIEW_LINK_PLACEHOLDER).join(interviewUrl || '');
}

// ----------------------------------------------------------------- sending

// The pipeline can throw AFTER provider acceptance (e.g. audit persistence)
// and attaches err.providerOutcome — keep that evidence; a throw with no
// provider outcome is 'uncertain', never 'failed', because the applicant may
// already hold the text and a reply must stay owner-only (local audit P0). A
// definite pre-provider failure (the pipeline threw before Twilio and says
// so) is proof nothing was sent — never 'uncertain' (Codex r12 P1).
function classifySmsThrow(err) {
  const po = err && err.providerOutcome && typeof err.providerOutcome === 'object' ? err.providerOutcome : null;
  // A definite non-delivery is checked FIRST (Codex r22 P1): the provider
  // adapter can answer sent:true together with deliveryOutcome 'not_sent'
  // (a disabled template / SMS gate suppressed the send) — nothing left.
  if (po && po.deliveryOutcome === 'not_sent') {
    return { ...po, sent: false, blocked: Boolean(po.blocked || po.suppressed), deliveryOutcome: 'not_sent', code: po.code || `threw_pre_provider:${errorSummary(err)}` };
  }
  if (po && (po.sent === true || po.deliveryOutcome === 'accepted' || po.deliveryOutcome === 'sent')) {
    return { ...po, sent: true, blocked: false, code: po.code || `threw_after_accept:${errorSummary(err)}` };
  }
  return { ...(po || {}), sent: false, blocked: false, deliveryOutcome: 'uncertain', code: (po && po.code) || `threw:${errorSummary(err)}` };
}

// sendCustomerMessage's result (or classifySmsThrow's synthesized stand-in)
// into one of the leg's outcome strings. The definitive 'not_sent' outranks
// the sent flag (Codex r22 P1): a gate-suppressed send reports sent:true
// with deliveryOutcome 'not_sent', and that is not delivery evidence.
function classifySmsOutcome(sendRes) {
  if (sendRes.deliveryOutcome === 'not_sent') return (sendRes.blocked || sendRes.suppressed) ? 'blocked' : 'failed';
  if (sendRes.sent) return 'sent';
  if (sendRes.blocked) return 'blocked';
  if (sendRes.deliveryOutcome === 'uncertain') return 'uncertain';
  return 'failed';
}

// A newer invite retires any invite still queued for this application — one
// stable token must never reach the applicant twice — but only once the
// replacement EXISTS (sent, or its queue row persisted), so a failed
// replacement never strands the applicant with no invite at all (Codex r8
// P2). The replay rail's own supersession (a newer ledger attempt) covers
// rows the worker already claimed.
// Queued invites for this application, oldest first — read through `conn`
// (the caller's transaction) so the decision and the writes are one unit.
async function queuedInterviewInvites(app, conn) {
  return excludeUnresolvedSendReservations(conn('sms_log'))
    .where({ status: 'scheduled', message_type: 'job_interview_invite' })
    .whereRaw("metadata->>'job_application_id' = ?", [app.id])
    .select('id', 'metadata', 'created_at');
}

// Cancel a queued invite row AND settle its ledger entry (deferred →
// blocked): a cancelled row is never replayed, so its entry would otherwise
// keep promising an automatic send.
async function retireQueuedInviteRow(app, row, code, conn) {
  await conn('sms_log').where({ id: row.id, status: 'scheduled' }).update({ status: 'cancelled', updated_at: new Date() });
  let meta = row.metadata;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
  if (meta && meta.ledger_entry_id) {
    await reconcileCommsHistoryEntryByOutcome(app.id, meta.ledger_entry_id, {
      deferred: { outcome: 'blocked', code, finalized_at: new Date().toISOString() },
    }, conn);
  }
}

// An invite that just went out retires every invite still queued for the
// application (one stable token must never reach the applicant twice) —
// under the application row lock so it cannot interleave with a concurrent
// queue decision (Codex r19 P2).
async function retireQueuedInterviewInvites(app, stage) {
  if (stage !== 'interview_invite') return;
  try {
    await db.transaction(async (trx) => {
      await trx('job_applications').where({ id: app.id }).forUpdate().first('id');
      for (const row of await queuedInterviewInvites(app, trx)) {
        await retireQueuedInviteRow(app, row, 'superseded_by_sent_invite', trx);
      }
    });
  } catch (err) {
    logger.warn(`[recruiting-comms] retiring queued invites failed (application ${app.id}): ${errorSummary(err)}`);
  }
}

// The queue decision for an invite held by the send window, made under the
// application row lock (Codex r19 P2): a queued invite created inside the
// overlap window is the SAME intent (two admins clicking) and this attempt
// yields to it (its ledger entry settles blocked); older queued invites are
// returned so the caller retires them AFTER its own queue row persisted
// (never strands the applicant — Codex r8 P2). Returns { superseded } or
// { rivals }.
async function queuedInviteRivals(app, stage, handoffEntry, trx) {
  if (stage !== 'interview_invite') return { rivals: [] };
  const rivals = await queuedInterviewInvites(app, trx);
  const now = Date.now();
  const overlapping = rivals.some((r) => now - Date.parse(r.created_at || '') < RESEND_OVERLAP_WINDOW_MS);
  if (!overlapping) return { rivals };
  await reconcileCommsHistoryEntryByOutcome(app.id, handoffEntry.id, {
    pending: { outcome: 'blocked', code: 'superseded_by_queued_invite', finalized_at: new Date().toISOString() },
    handoff: { outcome: 'blocked', code: 'superseded_by_queued_invite', finalized_at: new Date().toISOString() },
  }, trx);
  return { superseded: true, rivals: [] };
}

// Offer links pasted into any other held text (an owner reply), pinned in order as { job_offer_id, token_hash } so the
// replay can put each real link back (deferred-replay-registry replayBodyFor): the stored body hides them and the token
// is never stored. The replay must give back the text exactly as written, so it is checked here with the tokens the
// replay will use: in the offer text, its own offer's link (read from the offer row) in every hidden link; in any other
// text, the pasted links in order. A text it cannot give back (a link in another spelling, two links in one run of
// text, a hidden copy of a token, a link split by spaces, a hidden link pasted from the message history, another
// offer's link in the offer text) or whose link matches no offer is not queued: false, and the owner sees it did not
// go out, rather than the applicant getting other words or nothing. null = nothing to pin.
async function pinPastedOfferLinks(stage, body, trx, offerToken) {
  const offerText = stage === 'offer_sent';
  const tokens = offerText ? [] : offerLinkTokens(body);
  const { replayBodyFor } = require('./messaging/deferred-replay-registry');
  const recheck = offerText ? { offerToken } : { offerTokens: tokens };
  if (replayBodyFor('recruiting_comms_deferred', recheck, redactOfferLinks(body)) !== body) {
    logger.warn(`[recruiting-comms] held ${stage} text not queued: its replay would not give back the text as written`);
    return false;
  }
  if (!tokens.length) return null;
  const rows = await trx('job_offers').whereIn('token', [...new Set(tokens)]).select('id', 'token');
  const idOf = new Map(rows.map((r) => [r.token, r.id]));
  if (tokens.some((t) => !idOf.has(t))) {
    logger.warn(`[recruiting-comms] held ${stage} text not queued: it carries an offer link that matches no offer`);
    return false;
  }
  return tokens.map((t) => ({ job_offer_id: idOf.get(t), token_hash: crypto.createHash('sha256').update(t).digest('hex') }));
}

// Held by the send window (8am–8pm ET): queue the text on the scheduled-SMS
// rail the cron replays (services/scheduler.js) — an applicant who applies or
// books overnight still gets the text when the window opens (Codex r5 P1).
// The rail re-derives the applicant policy from the metadata stamped here.
// Returns true when the queue row + ledger transition committed (the caller
// treats the leg outcome as 'deferred' only then).
async function queueDeferredSms({ app, stage, contact, body, applicantFromNumber, handoffEntry, sendRes, opts = {} }) {
  try {
    // Queue row + the 'deferred' ledger transition commit TOGETHER (Codex
    // r12 P1): a queued text must never leave a 'handoff' entry behind that
    // the reply classifier would read as evidence.
    const queued = await db.transaction(async (trx) => {
      await trx('job_applications').where({ id: app.id }).forUpdate().first('id');
      const { superseded, rivals } = await queuedInviteRivals(app, stage, handoffEntry, trx);
      if (superseded) return 'superseded';
      const offerLinks = await pinPastedOfferLinks(stage, body, trx, opts.offerToken);
      if (offerLinks === false) return null;
      await trx('sms_log').insert({
        customer_id: null,
        direction: 'outbound',
        from_phone: applicantFromNumber,
        to_phone: contact.phone,
        message_body: redactOfferLinks(body),
        status: 'scheduled',
        scheduled_for: new Date(sendRes.nextAllowedAt),
        message_type: `job_${stage}`,
        metadata: JSON.stringify({
          entry_point: 'recruiting_comms_deferred',
          audience: 'applicant',
          purpose: stage,
          job_application_id: app.id,
          stage,
          // Replay contract (messaging/deferred-replay-registry.js
          // recruiting_comms_deferred): the ledger entry the cron reconciles
          // on send, and the application version the recheck pins so a
          // withdrawn/rebooked applicant never gets an obsolete invite or
          // confirmation.
          ledger_entry_id: handoffEntry.id,
          interview_token: app.interview_token || null,
          interview_at: app.interview_at ? new Date(app.interview_at).toISOString() : null,
          interview_mode: app.interview_mode || null,
          // A held job-offer text pins the offer it belongs to, so the replay never sends a link for an offer
          // that was withdrawn, replaced, signed or closed overnight (deferred-replay-registry recheck).
          // (the token itself is never stored here: a hash pins the link, the replay reads the real token from the offer row)
          ...(stage === 'offer_sent' ? { job_offer_id: opts.offerId || null, offer_token_hash: opts.offerToken ? crypto.createHash('sha256').update(String(opts.offerToken)).digest('hex') : null } : {}),
          ...(offerLinks ? { offer_links: offerLinks } : {}),
          original_message_type: `job_${stage}`,
          consent_basis: { status: 'transactional_allowed', source: 'job_application' },
          original_block_code: sendRes.code || null,
        }),
      }).returning('id');
      await finalizeCommsHistoryEntry(app.id, handoffEntry.id, {
        outcome: 'deferred', code: sendRes.code || null, finalized_at: new Date().toISOString(),
        scheduled_for: new Date(sendRes.nextAllowedAt).toISOString(),
      }, trx);
      // Only once the replacement EXISTS (same transaction, after the insert).
      for (const row of rivals) await retireQueuedInviteRow(app, row, 'superseded_by_newer_queue', trx);
      return 'deferred';
    });
    return queued;
  } catch (err) {
    logger.error(`[recruiting-comms] deferred queue insert failed (application ${app.id}, stage ${stage}): ${errorSummary(err)}`);
    return null;
  }
}

// The provider call + outcome classification + downstream ledger effects,
// once the pre-handoff evidence row already exists. Returns the sms leg's
// final outcome string.
// The canonical pipeline input for one recruiting SMS leg: applicant
// audience + transactional consent basis, the locked provider handoff, and
// operator provenance (admin attribution always; the send-window operator
// exemption ONLY for the conversational owner reply — Codex r24 P2 — so a
// stage-change invite clicked at 9 PM is held for the 8 AM–8 PM ET window
// and queued on the deferred rail, never sent into the night).
function buildSmsSendInput({ app, stage, opts, contact, applicantFromNumber, body, handoffEntry, legEligible }) {
  const byOperator = Boolean(opts.by && opts.by !== 'system' && opts.by !== 'applicant');
  return {
      to: contact.phone,
    body,
    channel: 'sms',
    audience: 'applicant',
    purpose: STAGE_PURPOSE[stage] || stage,
    entryPoint: opts.entryPoint || 'recruiting_comms',
    identityTrustLevel: 'phone_provided_unverified',
    consentBasis: { status: 'transactional_allowed', source: 'job_application' },
    // Locked provider handoff (Codex r19 P1): supersession + the caller's
    // authoritative eligibility read, the pipeline's fresh rechecks and
    // the pending → handoff stamp all run with the application row held
    // through the Twilio request — see lockedRecruitingHandoff.
    withSmsHandoff: lockedRecruitingHandoff({ app, stage, handoffEntry, legEligible, phone: contact.phone }),
    ...(stage === 'owner_reply' && byOperator ? { operatorInitiated: true } : {}),
    metadata: { original_message_type: `job_${stage}`, job_application_id: app.id, ...(byOperator ? { adminUserId: opts.by } : {}), ...(applicantFromNumber ? { fromNumber: applicantFromNumber } : {}) },
  };
}

async function runSmsDelivery({ app, stage, opts, contact, applicantFromNumber, body, handoffEntry, legEligible }) {
  let sendRes;
  try {
    sendRes = await sendCustomerMessage(buildSmsSendInput({ app, stage, opts, contact, applicantFromNumber, body, handoffEntry, legEligible }));
  } catch (err) {
    // Channel isolation: a throw here must not lose the email leg's outcome
    // (or vice versa) — record it as a failed attempt.
    logger.error(`[recruiting-comms] sms leg threw (application ${app.id}, stage ${stage}): ${errorSummary(err)}`);
    sendRes = classifySmsThrow(err);
  }

  let outcome = triedOnceTextOutcome(stage, classifySmsOutcome(sendRes), sendRes);
  if (outcome === 'sent') await retireQueuedInterviewInvites(app, stage);

  let deferredLedgerDone = false;
  // Queue ONLY a text proven not sent (a validator hold such as the send
  // window). A provider timeout / 5xx after the boundary is 'uncertain' even
  // when the pipeline marks it retryable: the applicant may already hold it,
  // so it keeps its handoff evidence and is never replayed (Codex r15 P1).
  if (!TRIED_ONCE_STAGES.has(stage) && outcome !== 'sent' && sendRes.deliveryOutcome === 'not_sent' && sendRes.retryable && sendRes.nextAllowedAt) {
    const queued = await queueDeferredSms({ app, stage, contact, body, applicantFromNumber, handoffEntry, sendRes, opts });
    // 'deferred' = queued (ledger settled in the same transaction);
    // 'superseded' = an overlapping queued invite already owns the send
    // (ledger settled as blocked in that transaction); null = queue failed.
    if (queued) deferredLedgerDone = true;
    if (queued === 'deferred') outcome = 'deferred';
    if (queued === 'superseded') outcome = 'blocked';
  }

  // Reconcile the handoff entry in place; if this fails the entry stays
  // 'handoff', which the reply classifier still treats as a sent text.
  try {
    if (!deferredLedgerDone) {
      await finalizeCommsHistoryEntry(app.id, handoffEntry.id, {
        outcome, code: sendRes.code || null, finalized_at: new Date().toISOString(),
      });
    }
  } catch (err) {
    logger.error(`[recruiting-comms] handoff reconcile failed (application ${app.id}, stage ${stage}): ${errorSummary(err)}`);
  }
  return outcome;
}

// The full SMS lifecycle for one stage: eligibility, template render, the
// pre-handoff evidence write (fail-closed — recruiting-inbound.js ties an
// applicant's reply to the application through this ledger, so the entry
// must exist durably before the text can possibly be answered), then the
// provider delivery. Returns the leg's final outcome string; any ledger
// entries it can't write inline (the no-body skip, the evidence-write
// failure) are pushed onto ctx.entries for the caller's batch append.
async function runSmsLeg(ctx) {
  const { app, stage, opts, by, contact, vars, entries, legEligible } = ctx;
  if (!(await legEligible())) return 'stale';
  if (!contact.phone) return 'skipped';

  let body = opts.smsBody;
  if (!body) {
    const rendered = await renderStageSmsBody(app, stage, vars);
    body = rendered.body;
  }
  // No body: the template is off, or it could not be read (the renderer answers empty for both).
  if (!body) {
    const outcome = triedOnceTextOutcome(stage, 'skipped', { code: 'template_disabled' });
    entries.push(historyEntry({ stage, channel: 'sms', to: contact.phone, outcome, code: 'template_disabled', body: '', by }));
    return outcome;
  }
  // An edited or variant offer text that dropped {offer_link} would report "sent" while the applicant has nothing to open.
  // The template renderer strips https:// from every link (sms-link-policy), so the rendered body carries the bare form.
  const offerLinkForms = vars.offer_link ? [vars.offer_link, stripSmsUrlScheme(vars.offer_link)] : [];
  if (isOfferStage(stage) && !offerLinkForms.some((link) => body.includes(link))) {
    const outcome = triedOnceTextOutcome(stage, 'skipped', { code: 'offer_link_missing' });
    entries.push(historyEntry({ stage, channel: 'sms', to: contact.phone, outcome, code: 'offer_link_missing', body: '', by }));
    return outcome;
  }

  // Written as 'pending' (NOT delivery evidence) before the pipeline; moved
  // to 'handoff' inside the pipeline's preSendCheck — right before Twilio,
  // after suppression/consent/line-type — so a customer reply arriving
  // during those validators is never diverted by a send that then gets
  // blocked (Codex r13 P2).
  const handoffEntry = historyEntry({ stage, channel: 'sms', to: contact.phone, outcome: 'pending', code: null, body, by });
  // The number the text goes out from — durable routing evidence the reply
  // classifier compares the inbound `To` against, so it never depends on the
  // post-acceptance (best-effort) sms_log row. A reply goes back out on the
  // line the applicant texted (opts.fromNumber); automated stages use the
  // resolved applicant line.
  const applicantFromNumber = opts.fromNumber || await outboundNumberForApplicants();
  handoffEntry.from_number = applicantFromNumber;
  try {
    await appendCommsHistory(app.id, [handoffEntry]);
  } catch (err) {
    logger.error(`[recruiting-comms] pre-handoff evidence write failed (application ${app.id}, stage ${stage}): ${errorSummary(err)}`);
    entries.push(historyEntry({ stage, channel: 'sms', to: contact.phone, outcome: 'failed', code: 'evidence_write_failed', body, by }));
    return 'failed';
  }

  return runSmsDelivery({ app, stage, opts, contact, applicantFromNumber, body, handoffEntry, legEligible });
}

// The full email lifecycle for one stage: eligibility, admin-override copy
// (re-wrapped into html when either half was edited), then sendRawEmail.
// Returns the leg's final outcome string and pushes its history entry onto
// ctx.entries for the caller's batch append.
async function runEmailLeg(ctx) {
  const { app, stage, opts, by, contact, vars, entries, legEligible } = ctx;
  if (!(await legEligible())) return 'stale';
  if (!contact.email) return 'skipped';

  const built = buildEmailContent(app, stage, vars);
  const subject = opts.emailSubject || built.subject;
  const text = opts.emailBody || built.text;
  // The default html is only valid for the default copy. The admin UI
  // submits the previewed copy even when nothing was edited, so compare
  // against the defaults rather than trusting presence (Codex r18 P2); once
  // the owner really edited either half, re-wrap the plain text so html and
  // text legs carry the same message — keeping the scheduling link as a
  // real button, never only as escaped paragraph text.
  const edited = normalizeCopy(subject) !== normalizeCopy(built.subject) || normalizeCopy(text) !== normalizeCopy(built.text);
  const html = edited
    ? wrapEmailHtml({
      heading: subject,
      paragraphs: String(text).split(/\n{2,}/),
      lang: built.lang,
      ...(vars.interview_url ? { buttonUrl: vars.interview_url, buttonLabel: built.buttonLabel || 'Pick a time' } : {}),
    })
    : built.html;
  let sendRes;
  try {
    sendRes = await sendRawEmail({ app, stage, to: contact.email, subject, html, text, beforeProvider: legEligible });
  } catch (err) {
    logger.error(`[recruiting-comms] email leg threw (application ${app.id}, stage ${stage}): ${errorSummary(err)}`);
    sendRes = { outcome: 'failed', code: `threw:${errorSummary(err)}` };
  }
  // The history keeps the subject and the text; the html is part of the same email, so its findings count too.
  const [body] = redactOfferLinksTogether([`${subject}\n\n${text}`, html]);
  entries.push(historyEntry({
    stage, channel: 'email', to: contact.email, outcome: sendRes.outcome, code: sendRes.code,
    body, by,
  }));
  return sendRes.outcome;
}

/**
 * @param {object} app - job_applications row (fresh: must already carry
 *   any interview_token/mode/at the stage needs).
 * @param {'application_received'|'interview_invite'|'interview_confirmation'|'offer_sent'|'offer_reminder'} stage
 * @param {object} opts
 * @param {boolean} opts.sms - attempt the SMS leg
 * @param {boolean} opts.email - attempt the email leg
 * @param {string} [opts.by] - technicianId | 'system' | 'applicant'
 * @param {object} [opts.vars] - extra template values (the offer stages: offer_link, expires_on, job_title, sender_name)
 * @param {string} [opts.offerId] - offer_sent: the job_offers row a held text pins (replay recheck)
 * @param {string} [opts.offerToken] - offer_sent: that offer's token
 * @param {(conn?: object, channel?: 'sms'|'email') => Promise<boolean>} [opts.stillEligible] - read again before each
 *   provider (the locked transaction is `conn` at the handoff); false stops that channel as 'stale'
 * @param {string} [opts.smsBody] - admin-edited override (already
 *   link-guard-validated and placeholder-substituted by the caller)
 * @param {string} [opts.emailSubject] - admin-edited override
 * @param {string} [opts.emailBody] - admin-edited override (plain text;
 *   rendered into the same wrapper as the default copy)
 * @returns {Promise<{ sms: string, email: string }>}
 */
async function sendStageComms(app, stage, opts = {}) {
  const by = opts.by || 'system';
  const wantSms = opts.sms === true;
  const wantEmail = opts.email === true;
  const result = { sms: 'not_requested', email: 'not_requested' };

  if (!wantSms && !wantEmail) return result;

  if (!stageEnabled(stage)) {
    if (wantSms) result.sms = 'disabled';
    if (wantEmail) result.email = 'disabled';
    return result;
  }

  const contact = contactOf(app);
  const vars = { ...buildVars(app, stage), ...(opts.vars || {}) };
  const entries = [];
  // Authoritative eligibility immediately before EACH provider leg
  // (Codex r8 P2): the caller's check re-reads the application so a stage
  // change during the (long) SMS leg can never let the email leg deliver an
  // invite whose link already 404s.
  // `conn` — the locked transaction at the provider boundary, so the
  // eligibility read never needs a second pool connection while the first
  // is held (DB_POOL_MAX=2 is a supported production config).
  // The caller's check gets the channel ('sms' | 'email') as its second argument: a rule of one channel (the reminder
  // text needs the applicant's yes to texts) never stops the other.
  const legEligibleFor = (channel) => async (conn) => {
    if (typeof opts.stillEligible !== 'function') return true;
    try { return (await opts.stillEligible(conn, channel)) !== false; } catch { return false; }
  };

  const ctx = { app, stage, opts, by, contact, vars, entries };

  if (wantSms) result.sms = await runSmsLeg({ ...ctx, legEligible: legEligibleFor('sms') });
  if (wantEmail) result.email = await runEmailLeg({ ...ctx, legEligible: legEligibleFor('email') });

  // Always persist whatever completed — a history write failure is logged,
  // never allowed to mask an outcome the caller already has.
  if (entries.length) {
    try {
      await appendCommsHistory(app.id, entries);
    } catch (err) {
      logger.error(`[recruiting-comms] comms_history append failed (application ${app.id}, stage ${stage}): ${errorSummary(err)}`);
    }
  }
  return result;
}

/**
 * Owner-authored reply to an applicant from a shared surface (dashboard
 * inbox / composer): rides the recruiting rail — job_owner_reply message
 * type (hidden from non-admin readers), handoff evidence with the reply
 * line's number, so the applicant's NEXT reply still classifies owner-only.
 * @returns {Promise<{ outcome: string, applicationId: string|null }>}
 */
async function sendOwnerReply({ applicationId, body, by, fromNumber }) {
  const text = String(body || '').trim();
  if (!applicationId || !text) return { outcome: 'skipped', applicationId: applicationId || null };
  const app = await db('job_applications').where({ id: applicationId }).first();
  if (!app) return { outcome: 'skipped', applicationId };
  // Same eligibility the reply classifier applies (recruiting-inbound.js
  // OPEN_STATUSES): a text to a rejected/withdrawn/hired applicant would
  // invite a reply the classifier no longer protects (local audit P0).
  if (!['new', 'reviewed', 'interview', 'offer'].includes(String(app.status || ''))) {
    return { outcome: 'closed', applicationId };
  }
  // Provider-boundary guard, same as every other recruiting send (Codex r10
  // P1): the application must still be open when Twilio is actually called.
  const stillEligible = async (conn = db) => {
    const now = await conn('job_applications').where({ id: applicationId }).first('status');
    return Boolean(now && ['new', 'reviewed', 'interview', 'offer'].includes(String(now.status || '')));
  };
  const result = await sendStageComms(app, 'owner_reply', {
    sms: true, email: false, by: by || 'system', smsBody: text, fromNumber: fromNumber || undefined, entryPoint: 'recruiting_owner_reply',
    stillEligible,
  });
  return { outcome: result.sms, applicationId };
}

// The open application a shared-surface text to this phone belongs to
// (most recently updated open one). Applicants are never customers, so
// this is the only linkage a composer has.
async function openApplicationIdForPhone(phone, { fromNumber = null } = {}) {
  const { phoneMatchDigits } = require('../utils/phone');
  const variants = phoneMatchDigits(String(phone || ''));
  if (!variants.length) return null;
  // The application that OWNS the recruiting evidence (Codex r10 P2): among
  // the open applications on this phone, the one with the newest SMS
  // attempt in its ledger — the same selection the reply classifier makes —
  // never merely the most recently updated row. Scoped to the line the reply
  // will go out from (Codex r23 P2), exactly like matchApplicantReply scopes
  // evidence to the line a reply arrived on: two applications texted from
  // two Waves numbers are two threads.
  const lineDigits = fromNumber ? phoneMatchDigits(String(fromNumber)) : [];
  const onLine = (e) => {
    if (!lineDigits.length || !e.from_number) return true; // unknown line: keep
    const d = phoneMatchDigits(String(e.from_number));
    return !d.length || lineDigits.some((x) => d.includes(x));
  };
  const rows = await db('job_applications')
    .whereRaw("regexp_replace(COALESCE(contact_snapshot->>'phone', ''), '[^0-9]', '', 'g') = ANY (?::text[])", [variants])
    .whereIn('status', ['new', 'reviewed', 'interview', 'offer'])
    .select('id', 'comms_history', 'updated_at');
  let best = null;
  for (const r of rows) {
    const history = Array.isArray(r.comms_history) ? r.comms_history : [];
    for (const e of history) {
      // Same effective send time the reply classifier ranks by (a deferred
      // text that replayed LATER than a newer application's immediate text
      // is the newer evidence — Codex r14 P2).
      const at = effectiveSendMs(e);
      if (!Number.isFinite(at) || !onLine(e)) continue;
      // Same tie-break as the reply classifier (Codex r25 P2).
      const candidate = { at, applicationId: r.id, entryId: e.id || null };
      if (newerEvidence(candidate, best)) best = candidate;
    }
  }
  if (best) return best.applicationId;
  // No delivery evidence on any open application for this line (Codex r27
  // P1): the applicant has never been texted — email-only form, consent box
  // unticked, or the first text still queued. There is no thread for the
  // reply classifier to disagree with, and the owner's text is about to
  // create the evidence, so the most recently updated open application is
  // the one it belongs to. Never a substitute for evidence when any exists.
  const newest = rows
    .slice()
    .sort((a, b) => (Date.parse(b.updated_at || '') || 0) - (Date.parse(a.updated_at || '') || 0) || String(b.id).localeCompare(String(a.id)))[0];
  return newest ? newest.id : null;
}

module.exports = {
  receiptStillEligible,
  openApplicationIdForPhone,
  sendOwnerReply,
  STAGE_PURPOSE,
  reconcileCommsHistoryEntryByOutcome,
  outboundNumberForApplicants,
  finalizeCommsHistoryEntry,
  errorSummary,
  STAGE_KEYS,
  INTERVIEW_LINK_PLACEHOLDER,
  maskPhone,
  maskEmail,
  contactOf,
  firstNameOf,
  interviewUrlFor,
  formatInterviewWhen,
  interviewModeLine,
  buildVars,
  buildEmailContent,
  renderStageSmsBody,
  channelEligibility,
  confirmationSmsEligible,
  bodyKeepsInterviewLink,
  substituteInterviewLinkPlaceholder,
  appendCommsHistory,
  historyEntry,
  sendStageComms,
  stageEnabled,
  maskOfferLink,
  // exposed for tests
  _internals: { renderStageSmsBody, sendRawEmail },
};
