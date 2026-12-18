/**
 * Authoritative typed-report snapshot preview (owner 2026-12-16, PR #9542):
 * InspectionPdfPreviewButton calls POST /admin/dispatch/:serviceId/standard-wording
 * with includeSnapshot: true so the PDF preview renders the exact same
 * technicianReportCustomerCopy + buildTypedReportSnapshot() output completion
 * saves (stripped section headings, mandated recommendations, High-urgency
 * phrasing, unrecognized-shape fallback, contradiction rejection, and
 * customer-facing labels).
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

  test('strips WHAT WE DID / WHAT WE FOUND headings, appends High-urgency recommendation, and translates labels', async () => {
    const formattedDraft = [
      'WHAT WE DID',
      'Completed a visual inspection of the attic interior and exterior perimeter.',
      '',
      'WHAT WE FOUND',
      'Fresh gnaw marks were observed on foam insulation near the attic air handler.',
    ].join('\n');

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
      technicianReportBody: formattedDraft,
    });

    expect(snapshot.type).toBe('rodent_inspection');
    expect(snapshot.todaysResult.body).not.toContain('WHAT WE DID');
    expect(snapshot.todaysResult.body).not.toContain('WHAT WE FOUND');
    expect(snapshot.todaysResult.body).toContain('Fresh gnaw marks were observed');
    expect(snapshot.todaysResult.body).toContain('rodent trapping program');
    expect(snapshot.todaysResult.body).toContain('scheduling soon is recommended');
    const activityRow = snapshot.findings.find((f) => f.fieldKey === 'activity_found');
    expect(activityRow.customerLabel).toBe('Activity observed');
    expect(activityRow.customerValueLabel).toBe('Rodent activity was found during the inspection');
  });

  test('falls back to deterministic wording when draft shape is unrecognized or contradicts activity_found=Yes', async () => {
    const baseValues = {
      areas_inspected: 'Attic interior',
      activity_found: 'Yes',
      evidence_observed: 'Droppings',
      species: 'Roof rat',
      recommended_service: 'Rodent trapping program',
      urgency: 'Soon',
    };

    const unrecognized = await typedReportSnapshotPreview(makePreviewKnex(), {
      svc,
      serviceDate: '2026-12-16',
      profile,
      values: baseValues,
      technicianReportBody: 'Loose note without report headings.',
    });
    expect(unrecognized.todaysResult.body).not.toContain('Loose note without report headings');
    expect(unrecognized.todaysResult.body).toContain('We inspected the attic interior.');

    const contradicting = await typedReportSnapshotPreview(makePreviewKnex(), {
      svc,
      serviceDate: '2026-12-16',
      profile,
      values: baseValues,
      technicianReportBody: 'WHAT WE DID\nChecked the attic.\n\nWHAT WE FOUND\nNo rodent activity was found anywhere on the property.',
    });
    expect(contradicting.todaysResult.body).not.toContain('No rodent activity was found anywhere');
    expect(contradicting.todaysResult.body).toContain('We inspected the attic interior.');
  });
});
