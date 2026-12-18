// @vitest-environment jsdom
/**
 * Phase 1B-B Rodent Inspection Blue Hill Trl PDF layout parity & exact PDF preview (owner 2026-12-16):
 * - Page-1 executive callout card (maps both raw values and server customerValueLabel sentences)
 * - Structured 2-column "What we inspected" table
 * - 2-up numbered evidence photos (Photo 1..N)
 * - Visual-inspection scope & limitations footer
 * - Exact PDF preview modal inside FastCompleteSheet ReportStep backed by the authoritative
 *   server buildTypedReportSnapshot response and registered on useModalFocus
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
      serviceDate: '2026-12-15',
      typedReport: {
        type: 'rodent_inspection',
        label: 'Rodent Inspection',
        todaysResult: {
          headline: 'Historical or inconclusive rodent evidence was observed during today’s inspection.',
          body: 'Attic inspection found dried carcass stain with fur tufts and six older snap traps. Based on today’s findings, we recommend rodent trapping program.',
        },
        findings: [
          { fieldKey: 'areas_inspected', customerLabel: 'Areas we checked', value: 'Attic interior, Exterior perimeter', customerValueLabel: 'Attic interior, Exterior perimeter' },
          { fieldKey: 'activity_found', customerLabel: 'Activity observed', value: 'Inconclusive / Historical', customerValueLabel: 'Historical or inconclusive rodent evidence was observed' },
          { fieldKey: 'evidence_observed', customerLabel: 'Evidence observed', value: 'Carcass / fur, Old traps / prior bait', customerValueLabel: 'Carcass / fur, Old traps / prior bait' },
          { fieldKey: 'recommended_service', customerLabel: 'Recommended service', value: 'Rodent trapping program', customerValueLabel: 'Rodent trapping program' },
          { fieldKey: 'urgency', customerLabel: 'Urgency', value: 'Soon', customerValueLabel: 'Soon' },
        ],
      },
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

  test('InspectionPdfPreviewButton loads authoritative server snapshot and registers on useModalFocus stack', async () => {
    const parentEscape = vi.fn();
    const request = vi.fn(async () => ({
      available: true,
      serviceDate: '2026-12-16',
      typedReport: {
        type: 'rodent_inspection',
        label: 'Rodent Inspection',
        todaysResult: {
          headline: 'Rodent activity was found during today’s inspection.',
          body: 'Active gnaw marks observed. Based on today’s findings, we recommend rodent trapping program — scheduling soon is recommended.',
        },
        findings: [
          { fieldKey: 'activity_found', customerLabel: 'Activity observed', value: 'Yes', customerValueLabel: 'Rodent activity was found during the inspection' },
          { fieldKey: 'recommended_service', customerLabel: 'Recommended service', value: 'Rodent trapping program', customerValueLabel: 'Rodent trapping program' },
          { fieldKey: 'urgency', customerLabel: 'Urgency', value: 'High', customerValueLabel: 'High' },
        ],
      },
    }));
    const previewRequest = {
      request,
      serviceId: 'svc-101',
      service: { customerName: 'Customer #101', serviceType: 'Rodent Inspection Service' },
      form: { customerHome: 'met_agent_property_manager' },
      values: { activity_found: 'Yes', recommended_service: 'Rodent trapping program', urgency: 'High' },
      draftText: 'Active gnaw marks observed.',
      photos: [{ id: 'p1', url: 'https://img.test/1.jpg', caption: 'Fresh rub mark at gable vent' }],
    };

    function ParentSheet() {
      const ref = useModalFocus(true, parentEscape);
      return (
        <div ref={ref} role="dialog" aria-label="Parent sheet">
          <InspectionPdfPreviewButton previewRequest={previewRequest} />
        </div>
      );
    }

    render(<ParentSheet />);
    fireEvent.click(screen.getByRole('button', { name: /Preview exact PDF/i }));
    await screen.findByTestId('doc-rodent-inspection-callout');
    expect(request).toHaveBeenCalledWith(
      '/admin/dispatch/svc-101/standard-wording',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(JSON.parse(request.mock.calls[0][1].body)).toMatchObject({
      includeSnapshot: true,
      technicianReportBody: 'Active gnaw marks observed.',
    });
    const dialog = screen.getByRole('dialog', { name: 'Exact PDF preview' });
    expect(dialog.textContent).toContain('scheduling soon is recommended');
    expect(dialog.textContent).toContain('Fresh rub mark at gable vent');
    expect(dialog.querySelector('a[href*="/report/undefined"]')).toBeNull();
    expect(dialog.textContent).toContain('Full interactive report link appears here once this report is sent.');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Exact PDF preview' })).toBeNull();
    expect(parentEscape).not.toHaveBeenCalled();
  });
});
