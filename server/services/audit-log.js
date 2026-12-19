const crypto = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');

const DATA_HYGIENE_AGENT_ACTOR_ID = '0d0c4979-b8b8-5a37-a82b-5a7d8f7a7c2f';

/**
 * Writer for the generic audit_log table.
 *
 * Two modes:
 *
 *   recordAuditEvent({...})
 *     Default fire-and-forget. Insert is awaited internally but failures are
 *     logged, not thrown. Use for high-volume, low-stakes events where a
 *     lost audit row is cheaper than failing the user request. Examples:
 *     handoff mints, page views, non-financial state transitions.
 *
 *   recordAuditEvent({..., critical: true})
 *     Awaits insert and propagates errors to the caller. Use when a lost
 *     audit row is worse than a failed request. Examples: WaveGuard tier
 *     changes, discount overrides, refund approvals, agent-initiated
 *     actions on customer data. Caller must await and handle errors.
 *
 * === Metadata shape discipline ===
 * Don't call recordAuditEvent() directly from routes in the long run. Wrap
 * it in a typed helper per action so the metadata shape stays consistent
 * across callers. `auditTerminalHandoffMint` below is the template.
 * Grep `audit*` before writing a new raw recordAuditEvent().
 */
const { attachPortalActorMetadata } = require('./portal-actor-context');

async function recordAuditEvent({
  actor_type,
  actor_id = null,
  action,
  resource_type = null,
  resource_id = null,
  metadata = {},
  ip_address = null,
  user_agent = null,
  critical = false,
  trx = null,
}) {
  const row = {
    actor_type,
    actor_id,
    action,
    resource_type,
    resource_id,
    metadata: attachPortalActorMetadata(metadata),
    ip_address,
    user_agent,
  };

  const auditDb = trx || db;
  if (critical) {
    const [inserted] = await auditDb('audit_log')
      .insert(row)
      .returning(['id']);
    return inserted?.id || null;
  }

  try {
    await auditDb('audit_log').insert(row);
  } catch (err) {
    logger.error(`[audit-log] write failed for ${action}: ${err.message}`);
  }
}

// =============================================================================
// Typed helpers — one per audited action. Enforces a stable metadata shape
// so BI queries don't have to guess at field names.
// =============================================================================

/**
 * Tap to Pay handoff token mint. Called from POST /api/stripe/terminal/handoff.
 * Fire-and-forget: the terminal_handoff_tokens row + Stripe PI are the
 * primary record; audit_log is secondary forensics. This is an intentional
 * choice, not a default — if the audit row is lost we can reconstruct the
 * mint event from the jti row (durable) + the eventual PI (Stripe), so a
 * failed audit write should not fail the user-facing request.
 */
async function auditTerminalHandoffMint({
  tech_user_id, invoice_id, amount_cents, jti, ip_address, user_agent,
  kind = 'collect', card_request_id = null,
}) {
  // A save_card mint (Tap to Pay card save, no charge) is bound to the card
  // request, not an invoice; its metadata carries the kind so the funnel
  // can tell the two apart.
  const saveCard = kind === 'save_card';
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: tech_user_id,
    action: 'terminal.handoff.mint',
    resource_type: saveCard ? 'appointment_card_request' : 'invoice',
    resource_id: saveCard ? card_request_id : invoice_id,
    metadata: saveCard ? { kind, amount_cents: 0, jti } : { amount_cents, jti },
    ip_address,
    user_agent,
  });
}

/**
 * Tap to Pay handoff mint rejected by rate limit. Called from the same
 * endpoint on the 429 path. Fire-and-forget matches the mint audit. A
 * spike in these rows means either a UX problem (tech fumbling the flow
 * and re-minting repeatedly) or an incident (leaked JWT, scripted abuse)
 * — worth surfacing in the Tool Health Dashboard once it exists.
 */
async function auditTerminalHandoffRateLimited({ tech_user_id, invoice_id, recent_count, retry_after_seconds, ip_address, user_agent }) {
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: tech_user_id,
    action: 'terminal.handoff.rate_limited',
    resource_type: 'invoice',
    resource_id: invoice_id,
    metadata: { recent_count, retry_after_seconds },
    ip_address,
    user_agent,
  });
}

/**
 * Tap to Pay handoff token validation attempt. Called from POST
 * /api/stripe/terminal/validate-handoff for every outcome — success
 * and every rejection. Outcome taxonomy:
 *
 *   'success'           — jti burned, invoice + amount + tech all clean
 *   'signature_invalid' — JWT verify failed (bad sig, wrong aud/iss, or
 *                         jti never minted). For forensics, claims are
 *                         parsed via jwt.decode() without verification —
 *                         they're untrusted; record them anyway so we
 *                         can see what tech_user_id an attacker tried to
 *                         forge against.
 *   'expired'           — JWT exp has passed, OR (rare) the JWT exp
 *                         passed but the DB row's expires_at triggered
 *                         first due to clock drift.
 *   'replay'            — jti exists but used_at is already set.
 *   'invoice_changed'   — jti burned cleanly, but invoice is now paid /
 *                         voided / refunded, or the total no longer
 *                         matches claims.amount_cents.
 *   'tech_inactive'     — jti burned, but the technician has been
 *                         deactivated between mint and validate.
 *
 * Mint-to-validate-success ratio and the failure-mode distribution are
 * the signals the Tool Health Dashboard will key off once it exists.
 */
async function auditTerminalHandoffValidate({
  tech_user_id, invoice_id, jti, outcome, ip_address, user_agent,
  kind = 'collect', card_request_id = null,
}) {
  const saveCard = kind === 'save_card';
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: tech_user_id || null,
    action: 'terminal.handoff.validate',
    resource_type: saveCard ? 'appointment_card_request' : 'invoice',
    resource_id: (saveCard ? card_request_id : invoice_id) || null,
    metadata: saveCard ? { kind, jti: jti || null, outcome } : { jti: jti || null, outcome },
    ip_address,
    user_agent,
  });
}

/**
 * Manual payment reconciliation. Called from POST /api/admin/payments/reconcile
 * after the admin marks an invoice paid via Tap to Pay (Path A) or via a
 * cash/check/off-platform collection. CRITICAL audit — a missing row here
 * makes a charged-but-not-paid drift impossible to trace later. Caller awaits
 * and lets failures bubble.
 */
async function auditPaymentReconcile({
  tech_user_id, invoice_id, invoice_number, collected_via,
  stripe_charge_id, amount, ip_address, user_agent,
  trx = null,
}) {
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: tech_user_id || null,
    action: 'payment.reconcile',
    resource_type: 'invoice',
    resource_id: invoice_id,
    metadata: { invoice_number, collected_via, stripe_charge_id: stripe_charge_id || null, amount: amount ?? null },
    ip_address,
    user_agent,
    critical: true,
    trx,
  });
}

async function auditServiceCatalogChange({
  tech_user_id, service_id, change_type, changed_fields,
  before, after, references, ip_address, user_agent,
  trx = null,
}) {
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: tech_user_id || null,
    action: `service_catalog.${change_type}`,
    resource_type: 'service',
    resource_id: service_id || null,
    metadata: {
      changed_fields: changed_fields || [],
      before: before || null,
      after: after || null,
      references: references || null,
    },
    ip_address,
    user_agent,
    critical: true,
    trx,
  });
}

async function auditDiscountCatalogChange({
  tech_user_id, discount_id, change_type, changed_fields,
  before, after, ip_address, user_agent, trx = null,
}) {
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: tech_user_id || null,
    action: `discount_catalog.${change_type}`,
    resource_type: 'discount',
    resource_id: discount_id || null,
    metadata: {
      changed_fields: changed_fields || [],
      before: before || null,
      after: after || null,
    },
    ip_address,
    user_agent,
    critical: true,
    trx,
  });
}

async function auditServicePackageChange({
  tech_user_id, package_id, change_type, changed_fields,
  before, after, ip_address, user_agent, trx = null,
}) {
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: tech_user_id || null,
    action: `service_package.${change_type}`,
    resource_type: 'service_package',
    resource_id: package_id || null,
    metadata: {
      changed_fields: changed_fields || [],
      before: before || null,
      after: after || null,
    },
    ip_address,
    user_agent,
    critical: true,
    trx,
  });
}

/**
 * Pest Pressure config change. Called from PUT /api/admin/pest-pressure/config
 * after validation passes. CRITICAL audit — the config drives customer-facing
 * scores; a silent edit (e.g. weight knob swap) would otherwise be hard to
 * trace if a customer disputes the score they see on a report. Caller
 * awaits and lets failures bubble.
 *
 * `before` and `after` are the full config snapshots so the audit row alone
 * is sufficient to explain any historical recalculation.
 */
async function auditPestPressureConfigChange({
  tech_user_id, config_id, scope, changed_fields, before, after,
  ip_address, user_agent, trx = null,
}) {
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: tech_user_id || null,
    action: 'pest_pressure.config.update',
    resource_type: 'pest_pressure_config',
    resource_id: config_id || null,
    metadata: {
      scope: scope || 'global',
      changed_fields: changed_fields || [],
      before: before || null,
      after: after || null,
    },
    ip_address,
    user_agent,
    critical: true,
    trx,
  });
}

/**
 * Pest Pressure manual override on a calculated score. Called from
 * PUT /api/admin/pest-pressure/scores/:id/override (Phase 4). CRITICAL
 * audit — overrides change what a customer sees on their report and
 * must be traceable to an actor + reason.
 */
async function auditPestPressureScoreOverride({
  tech_user_id, score_id, service_record_id, customer_id,
  original_calculated_score, displayed_score, override_reason,
  action_type = 'set',
  ip_address, user_agent, trx = null,
}) {
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: tech_user_id || null,
    action: `pest_pressure.score.override.${action_type}`,
    resource_type: 'pest_pressure_score',
    resource_id: score_id || null,
    metadata: {
      service_record_id: service_record_id || null,
      customer_id: customer_id || null,
      original_calculated_score,
      displayed_score,
      override_reason: override_reason || null,
    },
    ip_address,
    user_agent,
    critical: true,
    trx,
  });
}

/**
 * Data Hygiene Agent — proposal lifecycle events.
 *
 * Four typed helpers, one per proposal-lifecycle transition. Two are CRITICAL
 * (apply / revert — they mutate live customer data; a missing audit row would
 * make a wrong write untraceable later) and two are fire-and-forget (create /
 * reject — the proposal row itself is the primary record).
 *
 * The CRITICAL helpers take a `trx` so the audit row commits in the same
 * transaction as the underlying UPDATE. If the audit insert fails, the whole
 * apply rolls back — no orphaned mutation.
 *
 * Metadata shape is consistent across all four so BI queries do not have to
 * guess at field names. Every event gets:
 * { proposal_id, rule_id, rule_version, source, field, scope_type, scope_id,
 *   is_sensitive, reviewed_via }.
 *
 * Apply/revert store `before_redacted` / `after_redacted` plus hashes and
 * `vault_id`. For non-sensitive proposals the redacted values are simply the
 * raw values and vault_id is null. Sensitive raw values never live in
 * audit_log; the apply/revert path stores them in data_hygiene_sensitive_vault.
 */
async function auditHygieneProposalCreate({
  proposal_id, rule_id, rule_version, source, tier, confidence, is_sensitive,
  resource_type, resource_id, scope_type, scope_id, field,
  reviewed_via = 'agent', evidence_summary = null,
}) {
  return recordAuditEvent({
    actor_type: 'agent',
    actor_id: DATA_HYGIENE_AGENT_ACTOR_ID,
    action: 'data_hygiene.proposal.create',
    resource_type,
    resource_id: resource_id || null,
    metadata: {
      proposal_id, rule_id, rule_version, source, tier, confidence,
      is_sensitive: !!is_sensitive,
      scope_type, scope_id, field,
      reviewed_via,
      evidence_summary,
    },
  });
}

async function auditHygieneProposalApply({
  trx, proposal_id, rule_id, rule_version, source, field,
  resource_type, resource_id, scope_type, scope_id,
  before_redacted, after_redacted, before_hash = null, after_hash = null,
  vault_id = null, reviewer_id, reviewed_via, is_sensitive, companions_before = null,
}) {
  return recordAuditEvent({
    actor_type: reviewed_via === 'auto' ? 'agent' : 'technician',
    actor_id: reviewed_via === 'auto' ? DATA_HYGIENE_AGENT_ACTOR_ID : (reviewer_id || null),
    action: 'data_hygiene.proposal.apply',
    resource_type,
    resource_id: resource_id || null,
    metadata: {
      proposal_id, rule_id, rule_version, source, field,
      scope_type, scope_id,
      is_sensitive: !!is_sensitive,
      reviewed_via,
      before_redacted,
      after_redacted,
      before_hash,
      after_hash,
      // Non-sensitive flags the apply changed alongside the field (e.g. the
      // irrigation-system companion), with their before values.
      companions_before,
      vault_id: vault_id || null,
      reviewer_id: reviewer_id || null,
    },
    critical: true,
    trx,
  });
}

async function auditHygieneProposalReject({
  proposal_id, rule_id, rule_version, source, field,
  resource_type, resource_id, scope_type, scope_id,
  reject_reason, reviewer_id, reviewed_via = 'ui', is_sensitive,
  evidence_summary = null,
}) {
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: reviewer_id || null,
    action: 'data_hygiene.proposal.reject',
    resource_type,
    resource_id: resource_id || null,
    metadata: {
      proposal_id, rule_id, rule_version, source, field,
      scope_type, scope_id,
      is_sensitive: !!is_sensitive,
      reviewed_via,
      reject_reason,
      reviewer_id: reviewer_id || null,
      evidence_summary,
    },
  });
}

async function auditHygieneProposalRevert({
  trx, proposal_id, rule_id, rule_version, source, field,
  resource_type, resource_id, scope_type, scope_id,
  before_redacted, after_redacted, before_hash = null, after_hash = null,
  vault_id = null, original_audit_id, reverted_by, is_sensitive,
  reviewed_via = 'ui', companions_reverted = null,
}) {
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: reverted_by || null,
    action: 'data_hygiene.proposal.revert',
    resource_type,
    resource_id: resource_id || null,
    metadata: {
      companions_reverted,
      proposal_id, rule_id, rule_version, source, field,
      scope_type, scope_id,
      is_sensitive: !!is_sensitive,
      reviewed_via,
      before_redacted,
      after_redacted,
      before_hash,
      after_hash,
      vault_id: vault_id || null,
      original_audit_id: original_audit_id || null,
      reverted_by: reverted_by || null,
    },
    critical: true,
    trx,
  });
}

async function auditNotificationTemplateIssue({
  channel = 'sms',
  template_key,
  event_type,
  workflow = null,
  entity_type = null,
  entity_id = null,
  reason,
  unresolved_placeholders = null,
}) {
  return recordAuditEvent({
    actor_type: 'system',
    action: `notification_template.${channel}.render_issue`,
    resource_type: 'notification_template',
    resource_id: null,
    metadata: {
      channel,
      template_key,
      event_type,
      workflow,
      entity_type,
      entity_id,
      reason,
      unresolved_placeholders,
    },
  });
}

async function auditInternalAdminAlertDeliveryIssue({
  outcome,
  message_type = null,
  to_masked = null,
  body_length = 0,
  title = null,
  link = null,
  reason = null,
  stats = null,
}) {
  return recordAuditEvent({
    actor_type: 'system',
    action: 'notification.internal_admin_alert.delivery_issue',
    resource_type: 'notification',
    resource_id: null,
    metadata: {
      outcome,
      message_type,
      to_masked,
      body_length,
      title,
      link,
      reason,
      stats,
    },
  });
}

/**
 * A customer's lawn size set from an accepted estimate's confirmed size
 * (lawn-size-sync.js; estimate acceptance and the backfill script). Written
 * critical, on the caller's transaction, so the size change and its audit
 * row commit or roll back together. before/after hold the three places the
 * size lives: turf profile, primary property_sqft, customers.property_sqft.
 */
async function auditLawnSqftFromEstimate({ customer_id, estimate_id, sqft, before, after, trigger, field = null, basis = null, source = null, reason = null, actor_id = null, trx = null }) {
  return recordAuditEvent({
    actor_type: actor_id ? 'admin' : 'system',
    actor_id,
    action: 'customer.lawn_sqft.set_from_estimate',
    resource_type: 'customer',
    resource_id: customer_id,
    metadata: { estimate_id, sqft, before, after, trigger, field, basis, source, ...(reason ? { reason } : {}) },
    critical: true,
    trx,
  });
}

/**
 * A bell-policy-muted admin alert (GATE_ALERT_CATALOG=watch, NotificationService.create).
 * The 08-28 bell policy silences an admin row before any row exists, so this is the only
 * trace. One row per Eastern day per distinct alert (category + trigger key + title stem),
 * deduped in memory: a restart may write a second row for the same alert that day. The
 * title stem has every digit run as '#', whitespace collapsed, cut at 80 characters. A
 * composer alert also leaves its declared area, severity and who, and any alert with a
 * dedupe key its kind (the key's class prefix), so a muted alert can be judged by its rule.
 * Always the module's own db, never a caller's transaction (it may roll back). Reads
 * GATE_ALERT_CATALOG itself: anything but `watch` reads and writes nothing. Both silence points
 * call it: NotificationService.create, and triggerNotification, which checks the policy itself
 * and returns before create(). Resolves to the number of rows written; a failed insert throws
 * and the caller catches.
 */
const BELL_POLICY_MUTED_ACTION = 'notification.bell_policy.muted';
const mutedSeen = new Map();
async function auditBellPolicyMuted({ category, triggerKey = null, title = '', metadata = null }) {
  if (require('../config/feature-gates').alertCatalogMode?.() !== 'watch') return 0;
  const etDay = etDateString();
  const titleStem = String(title || '').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 80);
  for (const day of mutedSeen.keys()) if (day !== etDay) mutedSeen.delete(day);
  const seen = mutedSeen.get(etDay) || mutedSeen.set(etDay, new Set()).get(etDay);
  const key = JSON.stringify([category, triggerKey, titleStem]);
  if (seen.has(key)) return 0;
  seen.add(key);
  // A composer alert's declared area, severity and who, and the alert's kind: its dedupe key's prefix (before the
  // first ':') with ids and digit runs as '#', which names the class and never a record. Absent fields stay out.
  const declared = Object.fromEntries(['area', 'severity', 'who']
    .filter((field) => typeof metadata?.[field] === 'string').map((field) => [field, metadata[field]]));
  const kind = typeof metadata?.dedupeKey === 'string'
    ? metadata.dedupeKey.split(':')[0].replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '#').replace(/\d+/g, '#').slice(0, 60)
    : '';
  try {
    await db('audit_log').insert({
      actor_type: 'system',
      action: BELL_POLICY_MUTED_ACTION,
      resource_type: 'notification',
      metadata: JSON.stringify({ category, triggerKey, titleStem, etDay, ...declared, ...(kind ? { kind } : {}) }),
    });
  } catch (err) {
    seen.delete(key);
    throw err;
  }
  return 1;
}

const ADMIN_PUSH_DELIVERY_ACTION = 'notification.admin_push.delivery';
const AUDIT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PUSH_RECEIPT_DEVICES = 16;
const KNOWN_PUSH_STATUS_CODE_RE = /^(?:apns|fcm)_status_\d{3}$/;
const TRIGGER_KEY_RE = /^[a-z][a-z0-9_:-]{0,63}$/i;
const KNOWN_PUSH_PLATFORMS = new Set(['ios', 'android', 'web']);
const KNOWN_PUSH_REASONS = new Set([
  'BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic', 'ExpiredProviderToken',
  'InvalidProviderToken', 'TopicDisallowed', 'BadCertificate', 'BadCertificateEnvironment',
  'PayloadTooLarge', 'TooManyRequests', 'TooManyProviderTokenUpdates', 'InternalServerError',
  'ServiceUnavailable', 'Shutdown', 'IdleTimeout', 'MissingDeviceToken', 'MissingTopic',
  'BadTopic', 'BadExpirationDate', 'BadMessageId', 'BadPath', 'MethodNotAllowed', 'ExpiredToken',
  'UNREGISTERED', 'INVALID_ARGUMENT', 'SENDER_ID_MISMATCH', 'QUOTA_EXCEEDED',
  'UNAVAILABLE', 'INTERNAL', 'THIRD_PARTY_AUTH_ERROR', 'NOT_FOUND', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED',
  'unregistered', 'apns_not_configured', 'missing_device_token', 'apns_timeout', 'apns_sign_failed',
  'fcm_not_configured', 'fcm_token_unavailable', 'fcm_auth_failed', 'pre_send_check_blocked',
  'android_channel_disabled', 'push_not_configured', 'subscription_expired', 'send_window_closed',
  'provider_failure', 'provider_error', 'superseded', 'superseded_before_push', 'push_in_flight',
  'preferences_unavailable', 'push_disabled', 'subscription_lookup_failed',
  'recipient_lookup', 'before_handoff', 'push_dispatch',
]);

function normalizePushReason(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (KNOWN_PUSH_REASONS.has(trimmed) || KNOWN_PUSH_STATUS_CODE_RE.test(trimmed)) return trimmed;
  if (trimmed.startsWith('apns_sign_failed:')) return 'apns_sign_failed';
  if (trimmed.startsWith('fcm_auth_failed:')) return 'fcm_auth_failed';
  return 'provider_error';
}

function hashPushKey(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 16);
}

function deviceLegOutcome(leg) {
  if (leg?.deduped) return 'deduped';
  if (leg?.sent) return 'sent';
  if (leg?.expired) return 'expired';
  if (leg?.failed) return 'failed';
  return 'skipped';
}

function summarizePushDevices(results) {
  if (!Array.isArray(results) || results.length === 0) return [];
  return results.slice(0, MAX_PUSH_RECEIPT_DEVICES).map((leg) => {
    const reason = normalizePushReason(leg?.reason);
    const platform = KNOWN_PUSH_PLATFORMS.has(leg?.platform) ? leg.platform : 'unknown';
    return {
      ...(leg?.subscriptionId ? { sub: String(leg.subscriptionId).slice(0, 8) } : {}),
      platform,
      outcome: deviceLegOutcome(leg),
      ...(reason ? { reason } : {}),
    };
  });
}

function countPushAttemptStats(stats) {
  if (Array.isArray(stats?.results)) {
    const results = stats.results;
    const subscriptions = Number(stats.subscriptions) || results.length;
    const skipped = results.length === 0 && stats.superseded && subscriptions > 0
      ? subscriptions
      : results.filter((r) => r?.skipped).length;
    return {
      subscriptions,
      sent: results.filter((r) => r?.sent && !r?.deduped).length,
      deduped: results.filter((r) => r?.deduped).length,
      failed: results.filter((r) => r?.failed).length,
      expired: results.filter((r) => r?.expired).length,
      skipped,
    };
  }
  return {
    subscriptions: Number(stats?.subscriptions) || 0,
    sent: Number(stats?.sent) || 0,
    deduped: 0,
    failed: Number(stats?.failed) || 0,
    expired: Number(stats?.expired) || 0,
    skipped: typeof stats?.skipped === 'number' ? stats.skipped : 0,
  };
}

function resolveAdminPushStatus({ stats, counts, pushFailed, inFlight, enabledCount, activeAdminCount }) {
  if (pushFailed) return 'error';
  if (enabledCount === 0) return activeAdminCount > 0 ? 'push_disabled' : 'no_devices';
  if (!stats) return 'no_devices';
  if (counts.sent > 0) return 'sent';
  if (counts.failed > 0 || counts.expired > 0) return 'failed';
  if (inFlight) return 'push_in_flight';
  if (stats.skipped === 'superseded_before_push' || stats.superseded) return 'superseded';
  if (counts.skipped > 0) return 'skipped';
  if (counts.deduped > 0) return 'deduped';
  return counts.subscriptions > 0 ? 'failed' : 'no_devices';
}

function buildAdminPushDeliveryMetadata({
  triggerKey, dedupeKey, messageSid, dispatchedAt, status, pushOnly, stats, pushFailed, inFlight, enabledCount, activeAdminCount, errorTag,
}) {
  const devices = summarizePushDevices(stats?.results);
  const safeError = normalizePushReason(errorTag || pushFailed);
  const counts = countPushAttemptStats(stats);
  const dedupeHash = hashPushKey(dedupeKey);
  const sidHash = hashPushKey(messageSid);
  const resolvedStatus = status || resolveAdminPushStatus({
    stats, counts, pushFailed, inFlight, enabledCount, activeAdminCount,
  });
  return {
    trigger_key: TRIGGER_KEY_RE.test(String(triggerKey || '')) ? String(triggerKey) : 'unknown',
    ...(dedupeHash ? { dedupe_key_hash: dedupeHash } : {}),
    ...(sidHash ? { message_sid_hash: sidHash } : {}),
    dispatched_at: dispatchedAt || new Date().toISOString(),
    status: resolvedStatus,
    push_only: Boolean(pushOnly),
    ...counts,
    ...(devices.length ? { devices } : {}),
    ...(safeError ? { error_tag: safeError } : {}),
  };
}

/**
 * Append-only delivery receipt for an admin/staff push dispatch
 * (notification-triggers.js). Stored in audit_log instead of notifications.metadata
 * so receipts survive Railway deploys, cover pushOnly reminders (null bellRowId),
 * and never disturb notification version hashes, refreshOnDedupe diffs, or sweep fences.
 */
async function auditAdminPushDelivery({
  triggerKey,
  notificationId = null,
  dedupeKey = null,
  messageSid = null,
  dispatchedAt,
  status = null,
  pushOnly = false,
  stats = null,
  pushFailed = null,
  inFlight = false,
  enabledCount = null,
  activeAdminCount = 0,
  errorTag = null,
}) {
  const safeNotificationId = AUDIT_UUID_RE.test(String(notificationId || '')) ? String(notificationId) : null;
  return recordAuditEvent({
    actor_type: 'system',
    action: ADMIN_PUSH_DELIVERY_ACTION,
    resource_type: 'notification',
    resource_id: safeNotificationId,
    metadata: buildAdminPushDeliveryMetadata({
      triggerKey, dedupeKey, messageSid, dispatchedAt, status, pushOnly, stats, pushFailed, inFlight, enabledCount, activeAdminCount, errorTag,
    }),
  });
}

function ipFromReq(req) {
  return (req.headers?.['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || null;
}

function uaFromReq(req) {
  return req.headers?.['user-agent'] || null;
}

/**
 * Automatic vendor order (procurement/order-dispatch.js). One row per ledger
 * transition that matters for money: placed, failed, needs_review, and the
 * operator revoke. critical:true on the caller's ledger transaction — a
 * placed order without its audit row must not commit.
 */
async function auditVendorOrder({ vendor_order_id, restock_request_id, vendor_id, adapter, outcome, amount_cents = null, external_order_number = null, reason = null, actor_type = 'system', actor_id = null, trx = null }) {
  return recordAuditEvent({
    actor_type,
    actor_id,
    action: `procurement.vendor_order.${outcome}`,
    resource_type: 'vendor_order',
    resource_id: vendor_order_id,
    metadata: { restock_request_id, vendor_id, adapter, amount_cents, external_order_number, reason },
    critical: true,
    trx,
  });
}

/**
 * A customer opened the link of an estimate that had expired. Called from GET
 * /api/estimates/:token/data on the eligible-expired 404 branch. Fire-and-
 * forget (never throws): it is a "customer came back" signal only. It lives in
 * audit_log on purpose — estimate_checkout_events and estimate_views are read
 * without a kind filter by customer-facing follow-up jobs, so a row there
 * would start a message.
 *
 * metadata: { expires_at, extension_offered } — extension_offered is whether
 * the page showed the reopen / ask-for-more-time button.
 */
async function auditEstimateExpiredOpen({ estimateId, expiresAt = null, extensionOffered = false, ipAddress = null, userAgent = null }) {
  return recordAuditEvent({
    actor_type: 'customer',
    action: 'estimate_expired_open',
    resource_type: 'estimate',
    resource_id: estimateId,
    metadata: { expires_at: expiresAt, extension_offered: extensionOffered === true },
    ip_address: ipAddress,
    user_agent: userAgent,
  });
}

/**
 * A booking step a customer took on an estimate page (owner 2026-11-05, "1, 2 and 3", estimate page audit fix 3),
 * written by services/estimate-stuck-alert.js. Fire-and-forget like the rest of this file. Same audit_log home as
 * estimate_expired_open, for the same reason (customer follow-up jobs read the estimate event tables unfiltered).
 *
 *   estimate_slot_search   { via: 'date' | 'ai', date, empty }   a date browse or a Waves AI search and its answer
 *   estimate_hold_started  { scheduled_service_id, date, window_start, expires_at }
 *   estimate_hold_ended    { scheduled_service_id, how: 'released' | 'expired', date, window_start }
 */
const ESTIMATE_BOOKING_STEPS = Object.freeze(['estimate_slot_search', 'estimate_hold_started', 'estimate_hold_ended']);

async function auditEstimateBookingStep({ action, estimateId, customerId = null, metadata = {} }) {
  if (!ESTIMATE_BOOKING_STEPS.includes(action)) return null;
  return recordAuditEvent({
    actor_type: 'customer',
    actor_id: customerId,
    action,
    resource_type: 'estimate',
    resource_id: estimateId,
    metadata,
  });
}

/**
 * A saved card's expiry, brand, last four or funding was refreshed from
 * Stripe (services/card-details-sync.js; Stripe's card account updater
 * renews cards without telling us). Fire-and-forget: the payment_methods row
 * is the record, this is forensics, so a lost audit row must not block the
 * refresh. Metadata names the fields that changed and the old and new expiry
 * as MM/YYYY; never a last four or a Stripe object.
 */
async function auditCardDetailsSynced({ payment_method_row_id, source, changed_fields, old_expiry, new_expiry }) {
  return recordAuditEvent({
    actor_type: 'system',
    action: 'billing.payment_method.card_details_synced',
    resource_type: 'payment_method',
    resource_id: payment_method_row_id,
    metadata: { source, changed_fields, old_expiry, new_expiry },
  });
}

/**
 * A customer changed how often we visit for pest control, in the portal
 * (services/pest-frequency-change.js). The consent record of a price change:
 * who, from where, and exactly which plan, prices and visits. Critical, and
 * written in the change's own transaction: a change with no record of the
 * customer's consent does not commit.
 */
async function auditPestFrequencyChange({ customerId, seriesRootId, metadata = {}, ip = null, userAgent = null, trx = null }) {
  return recordAuditEvent({
    actor_type: 'customer',
    actor_id: customerId,
    action: 'pest_frequency_change',
    resource_type: 'scheduled_service',
    resource_id: seriesRootId,
    metadata,
    ip_address: ip,
    user_agent: userAgent,
    critical: true,
    trx,
  });
}

/**
 * Owner changed the DB-backed auto-order policy (switch, approved items, or
 * per-order / monthly spend limits) for history-total vendors such as Sticker
 * Mule (services/procurement/history-order-policy.js). Critical: the policy
 * change and its audit record commit together or not at all.
 */
async function auditHistoryOrderPolicyChange({ actor_id = null, key, before, after, ip_address = null, user_agent = null, trx = null }) {
  return recordAuditEvent({
    actor_type: 'admin',
    actor_id,
    action: 'procurement.history_order_policy.updated',
    resource_type: 'system_settings',
    resource_id: null,
    metadata: { key, before, after },
    ip_address,
    user_agent,
    critical: true,
    trx,
  });
}

const BELL_BUTTON_TAP_ACTION = 'notification.bell_button.tapped';

/**
 * Admin tapped an action button on a bell notification row (Call, Handled,
 * Called back, Bid, Reply, Voicemail Listen, etc.). Fire-and-forget: never
 * blocks or fails the user action. Stores zero customer PII (no names, phone
 * numbers, or message text) — only IDs, category, button kind, action id, and
 * outcome so tap volume can be measured cleanly in audit_log.
 */
async function auditBellButtonTap({
  actorId = null,
  notificationId = null,
  category = null,
  buttonKind = null,
  actionId,
  outcome = 'ok',
  ipAddress = null,
  userAgent = null,
} = {}) {
  if (!actionId) return null;
  const safeUuid = (v) => (AUDIT_UUID_RE.test(String(v || '')) ? String(v) : null);
  return recordAuditEvent({
    actor_type: 'admin',
    actor_id: safeUuid(actorId),
    action: BELL_BUTTON_TAP_ACTION,
    resource_type: 'notification',
    resource_id: safeUuid(notificationId),
    metadata: {
      category: category ? String(category) : null,
      buttonKind: buttonKind ? String(buttonKind) : null,
      actionId: String(actionId),
      outcome: String(outcome || 'ok'),
    },
    ip_address: ipAddress,
    user_agent: userAgent,
  });
}

async function auditServiceDetailsPdfOpened({
  estimateId, serviceKey, scope = null, ipAddress = null, userAgent = null,
}) {
  if (!estimateId || !serviceKey) return;
  return recordAuditEvent({
    actor_type: 'customer',
    action: 'estimate.service_details_pdf_opened',
    resource_type: 'estimate',
    resource_id: String(estimateId),
    metadata: { service_key: String(serviceKey), ...(scope ? { scope: String(scope) } : {}) },
    ip_address: ipAddress,
    user_agent: userAgent,
  });
}

async function auditEstimatePriceRaised({
  actorId = null, actorType = 'admin', estimateId, mode = 'create', raises = [], trx = null,
}) {
  const safeUuid = (v) => (AUDIT_UUID_RE.test(String(v || '')) ? String(v) : null);
  const safeEstimateId = safeUuid(estimateId);
  if (!safeEstimateId || !Array.isArray(raises) || raises.length === 0) return null;
  return recordAuditEvent({
    actor_type: actorType,
    actor_id: safeUuid(actorId),
    action: 'estimate.price_raised',
    resource_type: 'estimate',
    resource_id: safeEstimateId,
    metadata: {
      mode,
      raise_count: raises.length,
      raises: raises.map((r) => ({
        service: String(r.service || ''),
        unit: String(r.unit || ''),
        engine_price: Number(r.enginePrice),
        raised_price: Number(r.raisedPrice),
        raise_amount: Number(r.raiseAmount),
        reason: String(r.reason || '').slice(0, 300),
      })),
    },
    trx,
    critical: false,
  });
}

async function auditDispatchTechnicianAssigned({
  actor_id = null,
  service_id,
  from_technician_id = null,
  to_technician_id = null,
  trx = null,
}) {
  return recordAuditEvent({
    actor_type: actor_id ? 'admin' : 'system',
    actor_id,
    action: 'dispatch.technician_assigned',
    resource_type: 'scheduled_service',
    resource_id: service_id,
    metadata: {
      from_technician_id: from_technician_id || null,
      to_technician_id: to_technician_id || null,
    },
    trx,
    critical: false,
  });
}

const SCHEDULE_BAD_PAIR_OVERRIDE_ACTION = 'schedule.bad_pair.override';

/**
 * Office reschedule override onto a Bad Pair slot (>2 stops in one hour, >4.0 mi
 * straight-line apart, or exclusive stop overlap; owner 2026-12-19). Advisory-only:
 * fire-and-forget so logging never blocks a staff save (owner 2026-08-25).
 */
async function auditScheduleBadPairOverride(opts) {
  const cfg = opts || {};
  const safeId = AUDIT_UUID_RE.test(String(cfg.service_id || '')) ? String(cfg.service_id) : null;
  const safeActor = AUDIT_UUID_RE.test(String(cfg.actor_id || '')) ? String(cfg.actor_id) : null;
  return recordAuditEvent({
    actor_type: 'technician',
    actor_id: safeActor,
    action: SCHEDULE_BAD_PAIR_OVERRIDE_ACTION,
    resource_type: 'scheduled_service',
    resource_id: safeId,
    metadata: {
      date: cfg.date ?? null,
      window_start: cfg.window_start ?? null,
      reason: cfg.reason ?? null,
      ...(Number.isFinite(cfg.stop_count) ? { stop_count: cfg.stop_count } : {}),
      ...(Number.isFinite(cfg.distance_miles) ? { distance_miles: cfg.distance_miles } : {}),
      surface: cfg.surface || 'dispatch_board',
    },
    ip_address: cfg.ip_address ?? null,
    user_agent: cfg.user_agent ?? null,
    critical: false,
  });
}

module.exports = {
  recordAuditEvent,
  auditPestFrequencyChange,
  auditEstimateExpiredOpen,
  auditEstimateBookingStep,
  auditCardDetailsSynced,
  auditLawnSqftFromEstimate,
  auditVendorOrder,
  auditHistoryOrderPolicyChange,
  auditTerminalHandoffMint,
  auditServiceDetailsPdfOpened,
  auditEstimatePriceRaised,
  auditDispatchTechnicianAssigned,
  auditTerminalHandoffRateLimited,
  auditTerminalHandoffValidate,
  auditPaymentReconcile,
  auditServiceCatalogChange,
  auditDiscountCatalogChange,
  auditServicePackageChange,
  auditPestPressureConfigChange,
  auditPestPressureScoreOverride,
  auditHygieneProposalCreate,
  auditHygieneProposalApply,
  auditHygieneProposalReject,
  auditHygieneProposalRevert,
  auditNotificationTemplateIssue,
  auditInternalAdminAlertDeliveryIssue,
  auditBellPolicyMuted,
  BELL_POLICY_MUTED_ACTION,
  auditAdminPushDelivery,
  ADMIN_PUSH_DELIVERY_ACTION,
  auditBellButtonTap,
  BELL_BUTTON_TAP_ACTION,
  auditScheduleBadPairOverride,
  SCHEDULE_BAD_PAIR_OVERRIDE_ACTION,
  ipFromReq,
  uaFromReq,
};
