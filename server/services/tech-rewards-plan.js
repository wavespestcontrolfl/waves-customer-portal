'use strict';

const { etDateString } = require('../utils/datetime-et');
const { seasonWindowV2 } = require('./tech-scorecard-v2-calc');

const SIGNED_PLAN_SETTING_KEY = 'tech_rewards.signed_plan';
const NONE = { coversMonth: () => false, coversSeason: () => false };

function designatedVersion(raw) {
  let setting = raw;
  if (typeof raw === 'string') {
    try { setting = JSON.parse(raw); } catch { return null; }
  }
  const id = setting?.versionId;
  return typeof id === 'string' && Object.keys(setting).length === 1
    && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id) ? id : null;
}

// Acknowledging an unrelated policy or a superseded issue is not evidence of coverage.
// Read inside the scoreboard snapshot. No document or signature data leaves this function.
async function readSignedPlanEligibility(conn, technicianId, { now }) {
  const setting = await conn('system_settings').where({ key: SIGNED_PLAN_SETTING_KEY }).first('value');
  const versionId = designatedVersion(setting?.value);
  if (!versionId) return NONE;
  const row = await conn('document_template_versions as v')
    .join('document_templates as t', 't.id', 'v.template_id')
    .join('staff_document_acknowledgments as a', 'a.version_id', 'v.id')
    .where({
      'v.id': versionId, 'a.technician_id': technicianId, 't.audience': 'staff',
      't.staff_kind': 'policy', 't.staff_access': 'staff', 't.status': 'active', 't.requires_signature': true,
    })
    .whereNotNull('v.approved_by')
    .whereRaw("a.signed_name ~ '[^[:space:]]' AND a.statement ~ '[^[:space:]]'")
    .whereRaw("a.content_hash = v.content_hash AND v.content_hash ~ '^[a-f0-9]{64}$'")
    .whereRaw("a.statement = v.content_snapshot->>'acknowledgment_statement'")
    .whereRaw('a.acknowledged_at >= v.published_at AND a.acknowledged_at >= v.effective_at')
    .where('a.acknowledged_at', '<=', now)
    .whereNotExists(conn('document_template_versions as next')
      .whereRaw('next.template_id = v.template_id AND next.effective_at > v.effective_at')
      .where('next.published_at', '<=', now).where('next.effective_at', '<=', now))
    .first('a.acknowledged_at');
  if (!row) return NONE;
  const firstMonth = etDateString(row.acknowledged_at).slice(0, 7);
  return {
    coversMonth: (month) => firstMonth <= month,
    coversSeason: (year) => firstMonth <= seasonWindowV2(year).end.slice(0, 7),
  };
}

module.exports = { SIGNED_PLAN_SETTING_KEY, readSignedPlanEligibility };
