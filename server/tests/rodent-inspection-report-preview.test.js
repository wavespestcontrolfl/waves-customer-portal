/**
 * Authoritative typed-report snapshot preview (owner 2026-12-16, PR #9542):
 * InspectionPdfPreviewButton calls POST /admin/dispatch/:serviceId/standard-wording
 * with includeSnapshot: true so the PDF preview renders the exact same
 * buildTypedReportSnapshot() output completion saves (mandated recommendations,
 * High-urgency phrasing, contradiction rejection, and customer-facing labels).
 */
const { typedReportSnapshotPreview } = require('../services/service-report/standard-wording-preview');

function makePreviewKnex() {
  return jest.fn(() => {
    const q = {
      where: () => q,
      orderBy: () => q,
      first: async () => null,
      count: async () => [{ count: '0' }],
    };
    return q;
  });
}

describe('typedReportSnapshotPreview (authoritative rodent_inspection preview)', () => {
  const svc = { id: 'svc-101', customer_id: 'cust-101', service_type: 'Rodent Inspection Service' };
  const profile = { findingsType: 'rodent_inspection', serviceKey: 'rodent_inspection', serviceName: 'Rodent Inspection' };

  test('appends High-urgency recommendation sentence and translates customer labels', async () => {
    const snapshot = await typedReportSnapshotPreview(makePreviewKnex(), {
      svc,
      serviceDate: '2026-12-16',
      profile,
      values: {
        areas_inspected: 'Attic interior, Exterior perimeter',
        activity_found: 'Yes',
        evidence_observed: 'Gnaw marks',
        species: 'Roof rat',
        recommended_service: 'Rodent trapping program',
        urgency: 'High',
      },
      technicianReportBody: 'Attic inspection found fresh gnaw marks near the air handler.',
    });

    expect(snapshot.type).toBe('rodent_inspection');
    expect(snapshot.todaysResult.body).toContain('fresh gnaw marks near the air handler');
    expect(snapshot.todaysResult.body).toContain('rodent trapping program');
    expect(snapshot.todaysResult.body).toContain('scheduling soon is recommended');
    const activityRow = snapshot.findings.find((f) => f.fieldKey === 'activity_found');
    expect(activityRow.customerLabel).toBe('Activity observed');
    expect(activityRow.customerValueLabel).toBe('Rodent activity was found during the inspection');
  });

  test('drops a draft narrative that contradicts activity_found=Yes', async () => {
    const snapshot = await typedReportSnapshotPreview(makePreviewKnex(), {
      svc,
      serviceDate: '2026-12-16',
      profile,
      values: {
        areas_inspected: 'Attic interior',
        activity_found: 'Yes',
        evidence_observed: 'Droppings',
        species: 'Roof rat',
        recommended_service: 'Rodent trapping program',
        urgency: 'Soon',
      },
      technicianReportBody: 'No rodent activity was found anywhere on the property.',
    });

    expect(snapshot.todaysResult.body).not.toContain('No rodent activity was found anywhere');
    expect(snapshot.todaysResult.body).toContain('We inspected the attic interior.');
  });
});
