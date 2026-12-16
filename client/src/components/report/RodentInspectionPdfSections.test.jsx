// @vitest-environment jsdom
/**
 * Phase 1B-B Rodent Inspection Blue Hill Trl PDF layout parity & exact PDF preview (owner 2026-12-16):
 * - Page-1 executive callout card (maps both raw values and server customerValueLabel sentences)
 * - Structured 2-column "What we inspected" table
 * - 2-up numbered evidence photos (Photo 1..N)
 * - Visual-inspection scope & limitations footer
 * - Exact PDF preview modal inside FastCompleteSheet ReportStep using shared useModalFocus stack
 */
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ServiceReportDocument from '../../pages/ServiceReportDocument';
import InspectionPdfPreviewButton, { buildRodentInspectionPreviewData } from '../tech/InspectionPdfPreviewButton';
import useModalFocus from '../../hooks/useModalFocus';

afterEach(cleanup);

describe('Phase 1B-B — Rodent Inspection Blue Hill PDF parity & exact PDF preview', () => {
  test('ServiceReportDocument renders Blue Hill Trl callout, What we inspected table, 2-up numbered photos, and scope footer for rodent_inspection', () => {
    const data = buildRodentInspectionPreviewData({
      service: { customerName: 'Customer #101', serviceType: 'Rodent Inspection Service', address: 'Property #101', technicianName: 'Tech #1' },
      visit: { scheduledDate: '2026-12-15' },
      contact: { phone: '5550100', email: 'customer-101@example.test' },
      form: { customerHome: 'met_agent_property_manager' },
      schema: {
        type: 'rodent_inspection',
        label: 'Rodent Inspection',
        fields: [
          { key: 'areas_inspected', label: 'Areas inspected' },
          { key: 'activity_found', label: 'Activity found' },
          { key: 'evidence_observed', label: 'Evidence type' },
          { key: 'recommended_service', label: 'Recommended service' },
          { key: 'urgency', label: 'Urgency' },
        ],
      },
      record: {
        values: {
          areas_inspected: ['Attic interior', 'Exterior perimeter'],
          activity_found: 'Inconclusive / Historical',
          evidence_observed: ['Carcass / fur', 'Old traps / prior bait'],
          recommended_service: 'Rodent trapping program',
          urgency: 'Soon',
        },
      },
      draftText: 'Attic inspection found dried carcass stain with fur tufts and six older snap traps.',
      photos: [
        { id: 'p1', url: 'https://img.test/1.jpg', caption: 'Two small white gecko eggs on foil ductwork' },
        { id: 'p2', url: 'https://img.test/2.jpg', caption: 'Chewed black foam insulation at AC line' },
      ],
    });

    render(<ServiceReportDocument data={data} />);
    expect(screen.getByTestId('doc-rodent-inspection-callout').textContent).toContain('Historical / inconclusive signs');
    expect(screen.getByTestId('doc-rodent-inspection-callout').textContent).toContain('Rodent trapping program');
    expect(screen.getByTestId('doc-rodent-inspection-table').textContent).toContain('Attic interior, Exterior perimeter');
    expect(screen.getByTestId('doc-rodent-inspection-table').textContent).toContain('Carcass / fur, Old traps / prior bait');
    expect(screen.getByTestId('doc-rodent-evidence-photos').textContent).toContain('Photo 1');
    expect(screen.getByTestId('doc-rodent-evidence-photos').textContent).toContain('Photo 2');
    expect(screen.getByTestId('doc-rodent-scope-footer').textContent).toContain('visual inspection of accessible areas');
    expect(screen.getByText('Met agent / property manager')).toBeTruthy();
  });

  test('ServiceReportDocument resolves red/green callout tones from live server customerValueLabel sentences', () => {
    const serverData = {
      serviceRecordId: 'REC-101',
      serviceType: 'Rodent Inspection Service',
      serviceDisplayName: 'Rodent Inspection',
      serviceDate: '2026-12-15',
      customerName: 'Customer #101',
      serviceAddress: 'Property #101',
      technicianName: 'Tech #1',
      summary: 'Active gnaw marks and fresh droppings found near attic air handler.',
      typedReport: {
        type: 'rodent_inspection',
        label: 'Rodent Inspection',
        todaysResult: { headline: 'Rodent activity was found during today’s inspection.', body: 'Active gnaw marks observed.' },
        findings: [
          {
            fieldKey: 'activity_found',
            customerLabel: 'Activity observed',
            value: 'Yes',
            customerValueLabel: 'Rodent activity was found during the inspection',
          },
          {
            fieldKey: 'recommended_service',
            customerLabel: 'Recommended service',
            value: 'Rodent trapping program',
            customerValueLabel: 'Rodent trapping program',
          },
        ],
      },
      photos: [],
    };
    render(<ServiceReportDocument data={serverData} />);
    expect(screen.getByTestId('doc-rodent-inspection-callout').textContent).toContain('Rodent activity found');
  });

  test('InspectionPdfPreviewButton registers on useModalFocus stack so Escape closes only the preview modal', async () => {
    const parentEscape = vi.fn();
    const previewData = buildRodentInspectionPreviewData({
      service: { customerName: 'Customer #101', serviceType: 'Rodent Inspection Service' },
      form: { customerHome: 'met_agent_property_manager' },
      schema: { type: 'rodent_inspection', label: 'Rodent Inspection', fields: [{ key: 'activity_found', label: 'Activity found' }] },
      record: { values: { activity_found: 'Yes' } },
      draftText: 'Active gnaw marks observed.',
      photos: [{ id: 'p1', url: 'https://img.test/1.jpg', caption: 'Fresh rub mark at gable vent' }],
    });

    function ParentSheet() {
      const ref = useModalFocus(true, parentEscape);
      return (
        <div ref={ref} role="dialog" aria-label="Parent sheet">
          <InspectionPdfPreviewButton previewData={previewData} />
        </div>
      );
    }

    render(<ParentSheet />);
    fireEvent.click(screen.getByRole('button', { name: /Preview exact PDF/i }));
    await screen.findByTestId('doc-rodent-inspection-callout');
    expect(screen.getByRole('dialog', { name: 'Exact PDF preview' }).textContent).toContain('Fresh rub mark at gable vent');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Exact PDF preview' })).toBeNull();
    expect(parentEscape).not.toHaveBeenCalled();
  });
});
