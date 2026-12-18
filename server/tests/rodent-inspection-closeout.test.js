/**
 * Rodent inspection diagnostic closeout (owner 2026-12-16):
 * - activity_found supports 'Inconclusive / Historical' alongside Yes/No
 * - evidence_observed includes Carcass / fur, Old traps / prior bait, Non-rodent / lizard signs
 * - rodent_inspection derives its baseline activity score from activity_found
 *   (No -> 0, Inconclusive / Historical -> 1, Yes -> 3) so no redundant 6-tier
 *   Rodent Activity dropdown is required
 * - met_agent_property_manager is an accepted customer interaction choice
 */
const {
  deriveActivityScore,
  findingsSchemaForType,
  validateTypedFindings,
  buildTodaysResult,
} = require('../services/service-report/activity-indicators');
const { CUSTOMER_INTERACTION_CHOICES } = require('../services/completion-defaults-resolver');

describe('rodent_inspection closeout rules (2026-12-16)', () => {
  test('schema includes Inconclusive / Historical, new attic evidence chips, and derived score metadata', () => {
    const schema = findingsSchemaForType('rodent_inspection');
    const activityField = schema.fields.find((f) => f.key === 'activity_found');
    const evidenceField = schema.fields.find((f) => f.key === 'evidence_observed');

    expect(activityField.options).toEqual(['Yes', 'Inconclusive / Historical', 'No']);
    expect(evidenceField.options).toEqual(expect.arrayContaining([
      'Carcass / fur',
      'Old traps / prior bait',
      'Non-rodent / lizard signs',
    ]));
    expect(schema.activity.deriveField).toBe('activity_found');
  });

  test('derives baseline rodent_activity score from activity_found without requiring manual 0..5 pick', () => {
    expect(deriveActivityScore('rodent_inspection', { activity_found: 'No' })).toMatchObject({ score: 0 });
    expect(deriveActivityScore('rodent_inspection', { activity_found: 'Inconclusive / Historical' })).toMatchObject({ score: 1 });
    expect(deriveActivityScore('rodent_inspection', { activity_found: 'Yes' })).toMatchObject({ score: 3 });
  });

  test('Inconclusive / Historical requires evidence_observed and species and keeps custom narrative copy', () => {
    const missing = validateTypedFindings({
      type: 'rodent_inspection',
      values: {
        areas_inspected: 'Attic interior',
        activity_found: 'Inconclusive / Historical',
        recommended_service: 'Rodent trapping program',
        urgency: 'Soon',
      },
      enforceRequired: true,
    });
    expect(missing.ok).toBe(false);
    expect(missing.missing).toEqual(expect.arrayContaining(['evidence_observed', 'species']));

    const valid = validateTypedFindings({
      type: 'rodent_inspection',
      values: {
        areas_inspected: 'Attic interior',
        activity_found: 'Inconclusive / Historical',
        evidence_observed: 'Carcass / fur, Old traps / prior bait',
        species: 'Rat',
        recommended_service: 'Rodent trapping program',
        urgency: 'Soon',
      },
      enforceRequired: true,
    });
    expect(valid.ok).toBe(true);

    const result = buildTodaysResult({
      projectType: 'rodent_inspection',
      reportTypeLabel: 'Rodent Inspection',
      values: {
        areas_inspected: 'Attic interior',
        activity_found: 'Inconclusive / Historical',
        evidence_observed: 'Carcass / fur, Old traps / prior bait',
        species: 'Rat',
        recommended_service: 'Rodent trapping program',
        urgency: 'Soon',
      },
      technicianReportBody: 'Attic inspection documented older snap traps and a dried carcass stain with dark fur tufts.',
    });
    expect(result.headline).toMatch(/historical or inconclusive rodent evidence/i);
    expect(result.body).toContain('older snap traps');
    expect(result.bodySource).toBe('technician_report');
  });

  test('customer interaction choices include met_agent_property_manager', () => {
    expect(CUSTOMER_INTERACTION_CHOICES).toContain('met_agent_property_manager');
  });

  test('formatUnfinishedPriorVisitRow preserves SQL DATE calendar date without UTC-to-ET rollback', () => {
    const { formatUnfinishedPriorVisitRow } = require('../routes/admin-schedule');
    const fromDate = formatUnfinishedPriorVisitRow({
      id: 'svc-101',
      customer_id: 'cust-101',
      technician_id: 'tech-1',
      service_type: 'Rodent Inspection Service',
      status: 'on_site',
      scheduled_date: new Date('2026-12-15T00:00:00.000Z'),
      window_start: '15:00',
    });
    const fromString = formatUnfinishedPriorVisitRow({
      id: 'svc-102',
      customer_id: 'cust-102',
      technician_id: 'tech-1',
      service_type: 'Rodent Inspection Service',
      status: 'en_route',
      scheduled_date: '2026-12-15',
      window_start: '11:00',
    });
    expect(fromDate.scheduledDate).toBe('2026-12-15');
    expect(fromString.scheduledDate).toBe('2026-12-15');
  });
});
