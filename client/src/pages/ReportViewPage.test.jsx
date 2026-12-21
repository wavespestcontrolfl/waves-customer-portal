import { describe, expect, it } from 'vitest';
import {
  applicationPestFamily,
  applicationPurpose,
  applicationPurposeCopy,
  applicationTechnicalExplanation,
  cleanVisitSummary,
  printedVisitSummary,
  customerInteractionCopy,
  customerActionItems,
  formatDate,
  formatDurationMinutes,
  formatTermiteBondRenewalLabel,
  formatTimelineTime,
  getMinutesBetween,
  getReportArrivalTime,
  getReportCompletionTime,
  latestPendingReentryTarget,
  lawnWateringGuidance,
  normalizeServiceCoverage,
  normalizeVisitTimeline,
  reportAskPrompts,
  readinessStatusBadge,
  reviewRequestCopy,
  serviceReportDateTimeLabel,
  smartStatusSummary,
  timelineEventsForDisplay,
  timelineEventsWithReportTiming,
  visitWorkSummary,
} from './ReportViewPage.jsx';

describe('ReportViewPage date formatting', () => {
  it('keeps UTC-midnight service dates on their calendar day', () => {
    expect(formatDate('2026-05-17')).toBe('Sunday, May 17, 2026');
    expect(formatDate('2026-05-17T00:00:00.000Z')).toBe('Sunday, May 17, 2026');
  });

  it('still formats true timestamps in Eastern time', () => {
    expect(formatDate('2026-05-17T02:00:00.000Z')).toBe('Saturday, May 16, 2026');
  });

  it('adds the visit time to the service report details date', () => {
    expect(serviceReportDateTimeLabel({
      serviceDate: '2026-05-17T00:00:00.000Z',
      visitTiming: {
        arrivedAt: '2026-05-17T18:35:27.764Z',
        exitedAt: '2026-05-17T18:35:27.766Z',
      },
    })).toBe('Sunday, May 17, 2026 at 2:35 PM');
  });

  it('uses a range when the visit has different arrival and completion times', () => {
    expect(serviceReportDateTimeLabel({
      serviceDate: '2026-05-17',
      visitTiming: {
        arrivedAt: '2026-05-17T18:35:00.000Z',
        exitedAt: '2026-05-17T19:10:00.000Z',
      },
    })).toBe('Sunday, May 17, 2026 at 2:35 PM to 3:10 PM');
  });
});

describe('ReportViewPage termite warranty cell label', () => {
  it('formats the renewal date for the hero cell', () => {
    expect(formatTermiteBondRenewalLabel({ renewsAt: '2027-03-14' }, '2026-08-27')).toBe('Renews Mar 14, 2027');
  });

  it('labels a past renewal date as due, like the portal bond card', () => {
    expect(formatTermiteBondRenewalLabel({ renewsAt: '2026-03-14' }, '2026-08-27')).toBe('Renewal due Mar 14, 2026');
    // The renewal day itself still reads as upcoming.
    expect(formatTermiteBondRenewalLabel({ renewsAt: '2026-08-27' }, '2026-08-27')).toBe('Renews Aug 27, 2026');
  });

  it('returns null for absent or malformed bond data (cell does not render)', () => {
    expect(formatTermiteBondRenewalLabel(null)).toBeNull();
    expect(formatTermiteBondRenewalLabel({})).toBeNull();
    expect(formatTermiteBondRenewalLabel({ renewsAt: 'not-a-date' })).toBeNull();
  });
});

describe('ReportViewPage summary copy cleanup', () => {
  it('removes broken Waves signature fragments from the visit summary', () => {
    expect(cleanVisitSummary(
      'Thanks for having us out today. We focused on the perimeter. You should see activity ease over the next 1-2 weeks, and - Waves',
    )).toBe('Your routine service is complete. We focused on the perimeter. You may see activity ease over the next 1-2 weeks.');
  });

  it("prints the technician's own note as stored, and cleans every other summary", () => {
    const note = 'Thanks for having us out today. I treated the perimeter, and you should see activity ease over the next 1-2 weeks. — Dana';
    expect(printedVisitSummary({ summary: ` ${note} `, summarySource: 'technician_report', summaryIsOwnNote: true })).toBe(note);
    expect(printedVisitSummary({ summary: note, summarySource: 'technician_report' })).toBe(cleanVisitSummary(note));
    expect(cleanVisitSummary(note)).not.toContain('Thanks for having us out today.');
    expect(printedVisitSummary({ summary: note, summaryIsOwnNote: 'true' })).toBe(cleanVisitSummary(note));
    expect(printedVisitSummary({})).toBe('');
  });
});

describe('ReportViewPage report chrome helpers', () => {
  it('does not suggest Pest Pressure questions when the section is disabled', () => {
    expect(reportAskPrompts({
      pestPressure: { enabled: false, showOnCustomerReport: true },
    })).not.toContain('What does Pest Pressure mean?');
    expect(reportAskPrompts({
      pestPressure: { enabled: true, showOnCustomerReport: true },
    })).toContain('What does Pest Pressure mean?');
  });

  it('suggests the treated-areas question only off the pest line (owner 2026-10-05)', () => {
    const data = { serviceCoverage: { enabled: true, items: [{ id: 'c1', areaName: 'Front perimeter', status: 'completed' }] } };
    expect(reportAskPrompts(data, 'pest')).not.toContain('What areas were treated?');
    expect(reportAskPrompts(data)).not.toContain('What areas were treated?');
    expect(reportAskPrompts(data, 'tree_shrub')).toContain('What areas were treated?');
  });

  it('suggests exactly three questions on every service line, the visit\'s own first (owner 2026-10-22)', () => {
    for (const line of ['pest', 'lawn', 'mosquito', 'tree_shrub']) {
      expect(reportAskPrompts({}, line)).toHaveLength(3);
    }
    // A named product leads, and the fill adds no second "why" question beside it.
    expect(reportAskPrompts({ applications: [{ product: { name: 'Taurus SC' } }] }, 'pest'))
      .toEqual(['Why was Taurus SC used?', 'What should I watch for next?', 'What did you find today?']);
    // Mosquito reports get the fixed-rule answer, so each fill question is one those rules answer as asked.
    expect(reportAskPrompts({}, 'mosquito'))
      .toEqual(['What can I do to cut down mosquitoes?', 'What did you find today?', 'When is my next service?']);
  });

  it('visitWorkSummary counts serviced areas off the pest line only', () => {
    const base = {
      applications: [{ product: { name: 'Taurus SC' }, method: 'broadcast_spray' }],
      serviceCoverage: { enabled: true, items: [{ id: 'c1', areaName: 'Front perimeter', status: 'completed' }, { id: 'c2', areaName: 'Kitchen', status: 'completed' }] },
    };
    expect(visitWorkSummary({ ...base, serviceLine: 'pest' }, 'fallback')).toBe('1 product applied');
    expect(visitWorkSummary({ ...base, serviceLine: 'tree_shrub' }, 'fallback')).toBe('1 product applied · 2 areas serviced');
  });

  it('does not show a readiness status badge without re-entry context', () => {
    expect(readinessStatusBadge(null)).toBeNull();
  });

  it('uses the latest pending re-entry target for aggregate readiness messaging', () => {
    const nowMs = Date.parse('2026-05-21T18:00:00.000Z');
    const target = latestPendingReentryTarget([
      { label: 'Exterior', readyAt: '2026-05-21T18:30:00.000Z' },
      { label: 'Interior', readyAt: '2026-05-21T20:00:00.000Z' },
      { label: 'Garage', readyAt: '2026-05-21T17:30:00.000Z' },
    ], nowMs);

    expect(target).toEqual(expect.objectContaining({
      label: 'Interior',
      readyAt: '2026-05-21T20:00:00.000Z',
    }));
  });

  it('drops stale re-entry wait actions once all targets are ready', () => {
    const data = {
      dynamicContext: {
        reentry: {
          displayTimezone: 'America/New_York',
          targets: [
            { label: 'Exterior', readyAt: '2026-05-21T18:30:00.000Z' },
            { label: 'Interior', readyAt: '2026-05-21T20:00:00.000Z' },
          ],
          petAdvisory: 'Keep pets away until dry.',
        },
      },
      findings: [],
    };

    const pendingActions = customerActionItems({
      data,
      nowMs: Date.parse('2026-05-21T19:00:00.000Z'),
    });
    expect(pendingActions[0].label).toContain('treated interior');
    expect(pendingActions[0].label).toMatch(/technician/i);
    expect(pendingActions[0].label).toMatch(/wet treated/i);
    expect(pendingActions[0].label).toMatch(/until dry/i);
    expect(pendingActions[0].label).not.toMatch(/\d+:\d+|\b[ap]m\b/i);

    expect(customerActionItems({
      data,
      nowMs: Date.parse('2026-05-21T20:01:00.000Z'),
    })).toEqual([]);
  });

  it('treats needs-follow-up coverage as action needed in status and next steps', () => {
    const coverage = {
      items: [{
        areaName: 'Lanai',
        status: 'needs_follow_up',
        customerDescription: 'Technician recommended a follow-up check.',
      }],
    };
    const data = {
      serviceCoverage: {
        enabled: true,
        items: coverage.items,
      },
      findings: [],
      applications: [],
    };

    expect(smartStatusSummary(data, 'static', Date.parse('2026-05-21T19:00:00.000Z'))).toEqual(expect.objectContaining({
      heading: 'one area needs attention!',
      status: 'Follow-up recommended',
      result: 'Lanai was marked follow-up recommended.',
    }));

    expect(customerActionItems({ data, coverage })).toEqual(expect.arrayContaining([
      expect.objectContaining({
        label: 'Review Lanai marked follow-up recommended.',
        detail: 'Technician recommended a follow-up check.',
      }),
    ]));
  });

  it('adds a fallback action for high-severity findings without recommendations', () => {
    const actions = customerActionItems({
      data: {
        findings: [{
          severity: 'high',
          title: 'Ant activity near front entry',
          detail: 'Activity was documented near the threshold.',
        }],
      },
    });

    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        label: 'Review the documented activity: Ant activity near front entry.',
        detail: 'Activity was documented near the threshold.',
      }),
    ]));
  });

  it('keeps pending re-entry visible when high-severity findings exist', () => {
    const status = smartStatusSummary({
      dynamicContext: {
        reentry: {
          displayTimezone: 'America/New_York',
          targets: [{ label: 'Interior', readyAt: '2026-05-21T20:00:00.000Z' }],
        },
      },
      findings: [{
        severity: 'high',
        title: 'Ant activity near front entry',
      }],
      applications: [],
    }, 'static', Date.parse('2026-05-21T19:00:00.000Z'));

    expect(status).toEqual(expect.objectContaining({
      heading: 'we found activity that needs attention!',
      status: 'Ready after 4:00 PM',
      statusTone: 'pending',
    }));
    expect(status.result).toContain('Interior areas are still drying.');
    expect(status.result).toContain('Ant activity near front entry still needs attention.');
  });

  it('keeps untracked customer interaction out of the timeline display', () => {
    const events = timelineEventsForDisplay([
      { type: 'arrived_on_site', label: 'Arrived', timestamp: '2026-05-17T18:35:00.000Z' },
      { type: 'customer_interaction', label: 'Customer interaction' },
      { type: 'service_completed', label: 'Completed', timestamp: '2026-05-17T19:05:00.000Z' },
      { type: 'report_published', label: 'Report published' },
    ]);
    expect(events.map((event) => event.type)).toEqual(['technician_on_site', 'service_completed']);
  });

  it('routes public timing fields into the Visit Timeline event list', () => {
    const events = timelineEventsWithReportTiming(
      [{ type: 'report_published', timestamp: '2026-05-19T18:35:00.000Z' }],
      'tech_home_spoke_with_them',
      {},
      {
        coverageServiceType: 'pest_control',
        serviceRecord: {
          arrived_at: '2026-05-19T16:44:00.000Z',
          completed_at: '2026-05-19T18:35:00.000Z',
        },
      },
    );

    expect(events.map((event) => event.type)).toEqual([
      'technician_on_site',
      'service_completed',
    ]);
    expect(events.find((event) => event.type === 'service_completed').customerVisibleDescription)
      .toBe('Your technician completed the pest control service and finalized the report.');
  });

  it('both placements carry the redesigned ask — legacy bottom-mount reports included (codex r2 P2)', () => {
    const top = reviewRequestCopy('top', 'Casey', 'Adam');
    const bottom = reviewRequestCopy('bottom', 'Casey', 'Adam');
    expect(top.title).toBe('How did Adam do today, Casey?');
    expect(bottom.title).toBe(top.title);
    expect(bottom.cta).toBe('Rate today’s visit');
  });

  it('names the technician and the customer when the payload carries them (owner ruling 2026-08-13)', () => {
    expect(reviewRequestCopy('top', 'Casey', 'Adam').title).toBe('How did Adam do today, Casey?');
    // First name only, even from a full technician name.
    expect(reviewRequestCopy('top', 'Casey', 'Adam Benetti').title).toBe('How did Adam do today, Casey?');
    // Either side missing degrades gracefully, never renders a dangling comma.
    expect(reviewRequestCopy('top', '', 'Adam').title).toBe('How did Adam do today?');
    expect(reviewRequestCopy('top', 'Casey', '').title).toBe('How did we do today, Casey?');
  });
});

describe('ReportViewPage lawn watering guidance', () => {
  it('surfaces the approved per-product irrigation note when present', () => {
    const guidance = lawnWateringGuidance({
      product: { category: 'adjuvant', irrigation_notes: 'Water or rainfall may be needed after application when directed by the service report.' },
    });
    expect(guidance.detail).toBe('Water or rainfall may be needed after application when directed by the service report.');
    expect(guidance.headline).toMatch(/watering note/i);
  });

  it('does not invent watering intervals from product category when there is no label note', () => {
    expect(lawnWateringGuidance({ product: { category: 'fertilizer', product_type: 'fertilizer' } })).toBeNull();
    expect(lawnWateringGuidance({ product: { category: 'herbicide', name: 'Drive XLR8' } })).toBeNull();
    expect(lawnWateringGuidance({ product: { category: 'fungicide' } })).toBeNull();
    expect(lawnWateringGuidance({ product: {} })).toBeNull();
  });
});

describe('ReportViewPage service coverage helper', () => {
  it('normalizes legacy areas and map data into one section model', () => {
    const coverage = normalizeServiceCoverage({
      serviceLine: 'pest',
      serviceType: 'Quarterly Pest Control Service',
      serviceDate: '2026-05-17',
      propertyAddress: '742 Sample Palm Way, Bradenton, FL 34202',
      serviceAreas: ['Perimeter', 'Entry Points'],
      zones: [
        { id: 'zone-a', letter: 'A', label: 'Perimeter' },
        { id: 'zone-b', letter: 'B', label: 'Entry Points' },
      ],
      serviceLocations: [
        {
          id: 'loc-a',
          zoneId: 'zone-a',
          name: 'Perimeter',
          status: 'serviced',
          geometry: { type: 'LineString', coordinates: [[0.1, 0.1], [0.8, 0.1]] },
        },
        {
          id: 'loc-b',
          zoneId: 'zone-b',
          name: 'Entry Points',
          status: 'serviced',
          geometry: { type: 'Point', coordinates: [0.5, 0.5] },
        },
      ],
    });

    expect(coverage.enabled).toBe(true);
    expect(coverage.title).toBe('Service Area Map');
    expect(coverage.items.map((item) => item.markerLabel)).toEqual(['A', 'B']);
    expect(coverage.items[0].customerDescription).toBe('Exterior perimeter service completed.');
    expect(coverage.items[1].customerDescription).toBe('Entry points inspected and treated.');
    expect(coverage.map.available).toBe(true);
  });

  it('uses API-provided serviceCoverage without falling back to duplicate legacy sections', () => {
    const coverage = normalizeServiceCoverage({
      serviceCoverage: {
        enabled: true,
        title: 'Lawn Coverage',
        intro: 'Custom intro',
        items: [{ id: 'front', markerLabel: 'A', areaName: 'Front Lawn', status: 'completed' }],
        map: { available: false, markers: [] },
      },
      serviceAreas: ['Should not duplicate'],
    });

    expect(coverage.title).toBe('Lawn Coverage');
    expect(coverage.intro).toBe('Custom intro');
    expect(coverage.items).toHaveLength(1);
  });

  it('honors API-disabled service coverage even when legacy fields are present', () => {
    const coverage = normalizeServiceCoverage({
      serviceCoverage: { enabled: false },
      serviceAreas: ['Perimeter'],
      serviceLocations: [{ id: 'loc-a', name: 'Perimeter', status: 'serviced' }],
    });

    expect(coverage.enabled).toBe(false);
  });

  // 2026-07-16 audit: the client fallback builder mirrored the server's
  // fabrication — inspected/skipped/not-serviced areas were described and
  // counted as completed work.
  it('never describes or counts inspected/skipped/not-serviced areas as completed', () => {
    const coverage = normalizeServiceCoverage({
      serviceLine: 'pest',
      serviceType: 'Quarterly Pest Control Service',
      serviceAreas: [],
      zones: [],
      serviceLocations: [
        { id: 'loc-a', name: 'Perimeter', status: 'inspected' },
        { id: 'loc-b', name: 'Back Gate Zone', status: 'skipped', skippedReason: 'heavy rain' },
        { id: 'loc-c', name: 'Detached Shed', status: 'not_serviced' },
        { id: 'loc-d', name: 'Garage', status: 'needs_follow_up' },
      ],
    });

    const byName = Object.fromEntries(coverage.items.map((item) => [item.areaName, item]));
    expect(byName.Perimeter.status).toBe('inspected');
    expect(byName.Perimeter.customerDescription).toBe('Perimeter inspected.');
    expect(byName['Back Gate Zone'].customerDescription).toBe('Service was skipped because heavy rain.');
    expect(byName['Detached Shed'].customerDescription).toBe('This area was not serviced on this visit.');
    expect(byName.Garage.customerDescription).toBe('Technician flagged this area for follow-up.');
    expect(coverage.summary).toMatchObject({
      completedCount: 0,
      inspectedCount: 1,
      skippedCount: 2,
      needsAttentionCount: 1,
    });
  });
});

describe('ReportViewPage visit timeline helpers', () => {
  it('always includes service_completed for a completed report and sources it from the report', () => {
    const timeline = normalizeVisitTimeline({
      workflowEvents: [
        { type: 'technician_en_route', timestamp: '2026-05-17T16:44:00.000Z' },
        { type: 'arrived_on_site', timestamp: '2026-05-17T18:35:00.000Z' },
      ],
      visitTiming: {},
      timingSource: {
        visitOutcome: 'completed',
        serviceLine: 'pest',
        serviceRecord: {
          completed_at: '2026-05-17T19:05:00.000Z',
        },
      },
    });

    expect(timeline.title).toBe('Visit Timeline');
    expect(timeline.events.map((event) => event.type)).toEqual([
      'technician_en_route',
      'technician_on_site',
      'service_completed',
    ]);
    expect(timeline.events.find((event) => event.type === 'service_completed')).toMatchObject({
      label: 'Service completed',
      occurredAt: '2026-05-17T19:05:00.000Z',
      source: 'service_report',
      customerDescription: 'Your technician completed the pest control service and finalized the report.',
    });
  });

  it('typed reports name the actual service in the completed event description', () => {
    const timeline = normalizeVisitTimeline({
      workflowEvents: [
        { type: 'arrived_on_site', timestamp: '2026-05-17T18:35:00.000Z' },
      ],
      visitTiming: {},
      timingSource: {
        visitOutcome: 'completed',
        serviceLine: 'pest',
        serviceDisplayName: 'Bed Bug Treatment',
        typedReport: { type: 'bed_bug' },
        serviceRecord: {
          completed_at: '2026-05-17T19:05:00.000Z',
        },
      },
    });
    expect(timeline.events.find((event) => event.type === 'service_completed').customerDescription)
      .toBe('Your technician completed your Bed Bug Treatment and finalized the report.');
  });

  it('visitWorkSummary derives the cell from typed findings when no applications or coverage exist', () => {
    const data = {
      typedReport: {
        findings: [
          { fieldKey: 'rooms_treated', customerValueLabel: 'Primary bedroom, guest bedroom' },
          { fieldKey: 'work_completed', customerValueParts: ['Crack & crevice treatment', 'Steam treatment', 'Interceptors installed'] },
        ],
      },
    };
    expect(visitWorkSummary(data, 'Service completed today.'))
      .toBe('3 service steps completed · Primary bedroom, guest bedroom');
    // Long free-text rooms drop out of the cell instead of overflowing it.
    const longRooms = {
      typedReport: {
        findings: [
          { fieldKey: 'rooms_treated', customerValueLabel: 'Primary bedroom, guest bedroom, den, upstairs hallway and both bathrooms' },
          { fieldKey: 'work_completed', value: ['Steam treatment'] },
        ],
      },
    };
    expect(visitWorkSummary(longRooms, 'Service completed today.'))
      .toBe('1 service step completed');
    // Legacy snapshots persist chips as one comma-joined string — never
    // split (labels can contain commas); a countless neutral phrase stands.
    const legacy = {
      typedReport: {
        findings: [
          { fieldKey: 'rooms_treated', customerValueLabel: 'Primary bedroom' },
          { fieldKey: 'work_completed', value: 'Crack & crevice treatment, Steam treatment' },
        ],
      },
    };
    expect(visitWorkSummary(legacy, 'Service completed today.'))
      .toBe('Service work completed · Primary bedroom');
    // No typed work recorded → the generic fallback stands.
    expect(visitWorkSummary({ typedReport: { findings: [] } }, 'Service completed today.'))
      .toBe('Service completed today.');
    // Rooms WITHOUT any work action never stand alone — a bare location is
    // not a statement of what Waves did (codex P2 post-merge).
    const roomsOnly = {
      typedReport: {
        findings: [
          { fieldKey: 'rooms_treated', customerValueLabel: 'Primary bedroom' },
        ],
      },
    };
    expect(visitWorkSummary(roomsOnly, 'Service completed today.'))
      .toBe('Service completed today.');
  });

  it('collapses same-time on-site and service-completed events to the completion event', () => {
    const timestamp = '2026-05-17T18:35:00.000Z';
    const timeline = normalizeVisitTimeline({
      visitTiming: { arrivedAt: timestamp, exitedAt: timestamp },
      timingSource: {
        visitOutcome: 'completed',
        serviceLine: 'pest',
        serviceRecord: {
          arrived_at: timestamp,
          completed_at: timestamp,
        },
      },
      config: { showDuration: true },
    });

    expect(timeline.events.map((event) => [event.type, event.displayTime])).toEqual([
      ['service_completed', '2:35 PM'],
    ]);
    expect(timeline.durationMinutes).toBeNull();
    expect(timeline.timingNote).toBe('Exact on-site duration was not available for this visit.');
  });

  it('shows customer contact as a detail and hides report published by default', () => {
    const timeline = normalizeVisitTimeline({
      workflowEvents: [
        { type: 'arrived_on_site', timestamp: '2026-05-17T18:35:00.000Z' },
        { type: 'report_published', timestamp: '2026-05-17T18:35:00.000Z' },
      ],
      customerInteraction: 'tech_home_spoke_with_them',
      timingSource: {
        visitOutcome: 'completed',
        serviceLine: 'pest',
        serviceRecord: {
          completed_at: '2026-05-17T18:35:00.000Z',
        },
      },
    });

    expect(timeline.events.map((event) => event.type)).toEqual(['service_completed']);
    expect(timeline.details).toEqual([
      expect.objectContaining({
        type: 'customer_contact',
        label: 'Customer contact',
        text: 'The technician spoke with someone at the home.',
        showAsTimelineEvent: false,
      }),
    ]);
    expect(timeline.details.some((detail) => detail.type === 'report_generated')).toBe(false);
  });

  it('keeps a server-disabled timeline disabled even when fallback timing exists', () => {
    const timeline = normalizeVisitTimeline({
      visitTimeline: {
        enabled: false,
        events: [
          { type: 'technician_on_site', occurredAt: '2026-05-17T18:35:00.000Z' },
          { type: 'service_completed', occurredAt: '2026-05-17T18:35:00.000Z' },
        ],
      },
      visitTiming: {
        arrivedAt: '2026-05-17T18:35:00.000Z',
        exitedAt: '2026-05-17T18:35:00.000Z',
      },
      timingSource: {
        status: 'completed',
        serviceRecord: {
          arrived_at: '2026-05-17T18:35:00.000Z',
          completed_at: '2026-05-17T18:35:00.000Z',
        },
      },
    });

    expect(timeline.enabled).toBe(false);
  });

  it('does not re-add events omitted from a server-provided timeline', () => {
    const timeline = normalizeVisitTimeline({
      visitTimeline: {
        enabled: true,
        status: 'completed',
        config: {
          showTechnicianEnRoute: false,
          showTechnicianOnSite: false,
        },
        events: [
          { type: 'service_completed', occurredAt: '2026-05-17T19:05:00.000Z' },
        ],
      },
      workflowEvents: [
        { type: 'technician_en_route', timestamp: '2026-05-17T16:44:00.000Z' },
        { type: 'arrived_on_site', timestamp: '2026-05-17T18:35:00.000Z' },
      ],
      visitTiming: {
        arrivedAt: '2026-05-17T18:35:00.000Z',
        exitedAt: '2026-05-17T19:05:00.000Z',
      },
    });

    expect(timeline.events.map((event) => event.type)).toEqual(['service_completed']);
  });

  it('respects showExactTimes when normalizing server and derived timeline events', () => {
    const serverTimeline = normalizeVisitTimeline({
      visitTimeline: {
        enabled: true,
        config: { showExactTimes: false },
        events: [
          { type: 'service_completed', occurredAt: '2026-05-17T19:05:00.000Z' },
        ],
      },
    });
    const derivedTimeline = normalizeVisitTimeline({
      workflowEvents: [
        { type: 'arrived_on_site', timestamp: '2026-05-17T18:35:00.000Z' },
        { type: 'report_published', timestamp: '2026-05-17T19:06:00.000Z' },
      ],
      timingSource: {
        status: 'completed',
        serviceRecord: {
          completed_at: '2026-05-17T19:05:00.000Z',
        },
      },
      config: { showExactTimes: false, showReportGenerated: true },
    });

    expect(serverTimeline.events[0]).toMatchObject({
      occurredAt: '2026-05-17T19:05:00.000Z',
      displayTime: null,
    });
    expect(derivedTimeline.events.map((event) => event.displayTime)).toEqual([null, null]);
    expect(derivedTimeline.details.find((detail) => detail.type === 'report_generated')).toMatchObject({
      text: 'Report generated May 17, 2026.',
      displayTime: null,
    });
  });

  it('can show report generated as a secondary detail when enabled', () => {
    const timeline = normalizeVisitTimeline({
      workflowEvents: [
        { type: 'service_completed', timestamp: '2026-05-17T18:35:00.000Z' },
        { type: 'report_published', timestamp: '2026-05-17T18:36:00.000Z' },
      ],
      timingSource: { serviceLine: 'pest' },
      config: { showReportGenerated: true },
    });

    expect(timeline.events.map((event) => event.type)).toEqual(['service_completed']);
    expect(timeline.details.find((detail) => detail.type === 'report_generated')).toMatchObject({
      label: 'Report generated',
      text: 'Report generated May 17, 2026 at 2:36 PM.',
      showAsTimelineEvent: false,
    });
  });

  it.each([
    ['pest', 'Your technician completed the pest control service and finalized the report.'],
    ['lawn', 'Your technician completed the lawn service and finalized the report.'],
    ['termite', 'Your technician completed the termite service and finalized the report.'],
    ['tree_shrub', 'Your technician completed the tree and shrub service and finalized the report.'],
    ['mosquito', 'Your technician completed the mosquito service and finalized the report.'],
    ['rodent', 'Your technician completed the rodent service and finalized the report.'],
    ['commercial', 'Your technician completed the service and finalized the report.'],
  ])('uses service-line-specific completed copy for %s', (serviceLine, expectedCopy) => {
    const timeline = normalizeVisitTimeline({
      timingSource: {
        visitOutcome: 'completed',
        serviceLine,
        serviceRecord: { completed_at: '2026-05-17T18:35:00.000Z' },
      },
    });

    expect(timeline.events.find((event) => event.type === 'service_completed').customerDescription)
      .toBe(expectedCopy);
  });

  it('does not falsely show service_completed for an incomplete report', () => {
    const timeline = normalizeVisitTimeline({
      workflowEvents: [{ type: 'arrived_on_site', timestamp: '2026-05-17T18:35:00.000Z' }],
      timingSource: {
        status: 'scheduled',
        serviceLine: 'pest',
      },
    });

    expect(timeline.events.map((event) => event.type)).toEqual(['technician_on_site']);
  });

  it('shows service_completed without a misleading timestamp when completedAt is missing', () => {
    const timeline = normalizeVisitTimeline({
      timingSource: {
        status: 'completed',
        serviceLine: 'pest',
      },
    });

    expect(timeline.events).toEqual([
      expect.objectContaining({
        type: 'service_completed',
        label: 'Service completed',
        occurredAt: null,
        displayTime: null,
        customerDescription: 'The service was marked complete.',
      }),
    ]);
  });
});

describe('ReportViewPage service timeline helpers', () => {
  it('uses service record arrived_at and completed_at for the customer timeline', () => {
    const report = {
      serviceRecord: {
        arrived_at: '2026-05-19T13:42:00.000Z',
        completed_at: '2026-05-19T14:28:00.000Z',
      },
    };

    const arrival = getReportArrivalTime(report);
    const completion = getReportCompletionTime(report);

    expect(formatTimelineTime(arrival)).toBe('9:42 AM');
    expect(formatTimelineTime(completion)).toBe('10:28 AM');
    expect(formatDurationMinutes(getMinutesBetween(arrival, completion))).toBe('46 minutes');
  });

  it('falls back through service record arrival aliases before scheduled service timing', () => {
    expect(getReportArrivalTime({
      serviceRecord: { actual_start_time: '2026-05-19T13:43:00.000Z' },
      scheduledService: { arrived_at: '2026-05-19T13:42:00.000Z' },
    })).toBe('2026-05-19T13:43:00.000Z');

    expect(getReportArrivalTime({
      serviceRecord: { check_in_time: '2026-05-19T13:44:00.000Z' },
      scheduledService: { arrived_at: '2026-05-19T13:42:00.000Z' },
    })).toBe('2026-05-19T13:44:00.000Z');
  });

  it('falls back to scheduled service arrival when report arrival is missing', () => {
    expect(getReportArrivalTime({
      scheduled_service: {
        arrived_at: '2026-05-19T13:42:00.000Z',
      },
    })).toBe('2026-05-19T13:42:00.000Z');
  });

  it('skips invalid timestamp values instead of displaying NaN dates', () => {
    expect(getReportArrivalTime({
      serviceRecord: {
        arrived_at: 'not a date',
        actual_start_time: '2026-05-19T13:42:00.000Z',
      },
    })).toBe('2026-05-19T13:42:00.000Z');
    expect(formatTimelineTime('not a date')).toBeNull();
  });

  it('uses completion aliases in priority order', () => {
    expect(getReportCompletionTime({
      serviceRecord: { actual_end_time: '2026-05-19T14:28:00.000Z' },
    })).toBe('2026-05-19T14:28:00.000Z');

    expect(getReportCompletionTime({
      serviceRecord: { check_out_time: '2026-05-19T14:29:00.000Z' },
    })).toBe('2026-05-19T14:29:00.000Z');
  });

  it('does not render a duration without valid arrival and completion timestamps', () => {
    expect(formatDurationMinutes(getMinutesBetween(null, '2026-05-19T14:28:00.000Z'))).toBeNull();
    expect(formatDurationMinutes(getMinutesBetween(
      '2026-05-19T14:28:00.000Z',
      '2026-05-19T13:42:00.000Z',
    ))).toBeNull();
  });

  it('does not surface internal tracking metadata through timeline helpers', () => {
    const report = {
      serviceRecord: {
        arrived_at: '2026-05-19T13:42:00.000Z',
        completed_at: '2026-05-19T14:28:00.000Z',
        arrival_source: 'bouncie_auto',
        arrival_metadata: { distanceMeters: 83 },
      },
    };
    const timelineCopy = [
      'Technician arrived',
      formatTimelineTime(getReportArrivalTime(report)),
      'Service completed',
      formatTimelineTime(getReportCompletionTime(report)),
      'Time on site',
      formatDurationMinutes(getMinutesBetween(
        getReportArrivalTime(report),
        getReportCompletionTime(report),
      )),
    ].filter(Boolean).join(' ');

    expect(timelineCopy).not.toMatch(/Bouncie|GPS|geofence|auto-arrival|arrival_source|distanceMeters|83 meters/i);
  });
});

describe('product purpose follows recorded pest identity', () => {
  // App shapes mirror the live /:token/data payload: { method, targets,
  // product: { name, category, active_ingredient } } — the 2026-08-02
  // cockroach report where Advion Cockroach Gel printed "Targeted ant bait"
  // and two fogged roach products printed mosquito copy.
  const roachGel = {
    method: 'bait_placement',
    targets: ['German cockroaches', 'American cockroaches'],
    product: { name: 'Advion Cockroach Gel Bait', category: 'bait', active_ingredient: 'Indoxacarb 0.6%' },
  };
  const foggedInsecticide = {
    method: 'fog_ulv',
    targets: ['German cockroaches'],
    product: { name: 'Alpine WSG', category: 'insecticide', active_ingredient: 'Dinotefuran 40.0%' },
  };
  const foggedIgr = {
    method: 'fog_ulv',
    targets: ['German cockroaches'],
    product: { name: 'Gentrol IGR', category: 'IGR', active_ingredient: '(S)-Hydroprene 9.0%' },
  };

  it('captions cockroach gel bait as cockroach bait, never ant bait', () => {
    expect(applicationPurpose(roachGel, 'pest')).toBe('Targeted cockroach bait');
    const copy = [
      applicationPurposeCopy(roachGel, 'pest'),
      ...applicationTechnicalExplanation(roachGel, 'pest'),
    ].join(' ');
    expect(copy).toMatch(/cockroaches/);
    expect(copy).not.toMatch(/\bants?\b/i);
  });

  it('never invents an observed activity level for bait placements', () => {
    const antGel = { method: 'bait_placement', targets: ['Ghost ants'], product: { name: 'Optigard Ant Gel Bait', category: 'bait' } };
    expect(applicationPurpose(antGel, 'pest')).toBe('Targeted ant bait');
    for (const app of [roachGel, antGel]) {
      expect(applicationPurposeCopy(app, 'pest')).not.toMatch(/light\s+\w*\s*activity/i);
    }
  });

  it('does not caption a fogged roach treatment as a mosquito application', () => {
    for (const app of [foggedInsecticide, foggedIgr]) {
      expect(applicationPurpose(app, 'pest')).toBe('Targeted cockroach treatment');
      const copy = [
        applicationPurposeCopy(app, 'pest'),
        ...applicationTechnicalExplanation(app, 'pest'),
      ].join(' ');
      expect(copy).toMatch(/cockroaches/);
      expect(copy).not.toMatch(/mosquito/i);
    }
  });

  it('keeps mosquito copy for mosquito visits and mosquito-identified fogs', () => {
    expect(applicationPurpose(foggedInsecticide, 'mosquito')).toBe('Mosquito pressure reduction');
    const mosquitoFog = { method: 'fog_ulv', targets: ['Mosquitoes'], product: { name: 'DeltaGard', category: 'insecticide' } };
    expect(applicationPurpose(mosquitoFog, 'pest')).toBe('Mosquito pressure reduction');
    expect(applicationTechnicalExplanation(mosquitoFog, 'pest').join(' ')).toMatch(/mosquito/i);
  });

  it('resolves canonical enum target keys, not just display labels', () => {
    const enumFog = { method: 'fog_ulv', targets: ['german_roaches'], product: { name: 'Alpine WSG', category: 'insecticide' } };
    expect(applicationPurpose(enumFog, 'pest')).toBe('Targeted cockroach treatment');
    const enumBait = { method: 'bait_placement', targets: ['ghost_ant'], product: { name: 'Generic Gel', category: 'bait' } };
    expect(applicationPurpose(enumBait, 'pest')).toBe('Targeted ant bait');
  });

  it('fails closed to generic copy when identity is unknown or ambiguous', () => {
    const unknownFog = { method: 'fog_ulv', targets: [], product: { name: 'CB-80', category: 'insecticide' } };
    expect(applicationPurpose(unknownFog, 'pest')).toBe('Space fog treatment');
    expect(applicationPurposeCopy(unknownFog, 'pest')).toMatch(/treated areas/);
    expect(applicationPurposeCopy(unknownFog, 'pest')).not.toMatch(/mosquito|\bants?\b|roach/i);
    const mixedBait = { method: 'bait_placement', targets: ['Ghost ants', 'German cockroaches'], product: { name: 'Multi-Pest Bait Stations', category: 'bait' } };
    expect(applicationPestFamily(mixedBait)).toBe(null);
    expect(applicationPurpose(mixedBait, 'pest')).toBe('Targeted bait placement');
  });

  it('treats an unrecognized co-target as ambiguity, not a match', () => {
    // Gentrol's catalog prefill keeps all three targets unless the tech trims
    // them — one recognized family plus unmatched co-targets must stay generic.
    const mixedFog = {
      method: 'fog_ulv',
      targets: ['German cockroaches', 'Drain flies', 'Pantry pests'],
      product: { name: 'Gentrol IGR', category: 'IGR' },
    };
    expect(applicationPestFamily(mixedFog)).toBe(null);
    expect(applicationPurpose(mixedFog, 'pest')).toBe('Space fog treatment');
    expect(applicationPurposeCopy(mixedFog, 'pest')).not.toMatch(/cockroach|mosquito/i);
  });

  it('reads identity from the product name ahead of the recorded targets', () => {
    const mislabeledTargets = { method: 'bait_placement', targets: ['Ghost ants'], product: { name: 'Advion Cockroach Gel Bait', category: 'bait' } };
    expect(applicationPurpose(mislabeledTargets, 'pest')).toBe('Targeted cockroach bait');
  });

  it('rodent bait copy makes no insect bait-sharing claim', () => {
    const rodentBait = { method: 'bait_placement', targets: ['Rodents'], product: { name: 'Contrac Blox', category: 'bait' } };
    const detail = applicationTechnicalExplanation(rodentBait, 'pest').join(' ');
    expect(detail).toMatch(/rodents/i);
    expect(detail).not.toMatch(/share|nest|foraging/i);
  });

  it('limits the bait-sharing mechanism to social insects — unknown targets get feeding-only copy', () => {
    const silverfishBait = { method: 'bait_placement', targets: ['Silverfish'], product: { name: 'Dekko Silverfish Paks', category: 'bait' } };
    const detail = applicationTechnicalExplanation(silverfishBait, 'pest').join(' ');
    expect(detail).toMatch(/targeted bait placement/i);
    expect(detail).not.toMatch(/share|nest|harborage|foraging/i);
    const roachDetail = applicationTechnicalExplanation(roachGel, 'pest').join(' ');
    expect(roachDetail).toMatch(/share it with others/);
  });

  it('keeps termite and rodent station/bait purposes unchanged', () => {
    expect(applicationPurpose({ method: 'station_check', product: { name: 'Trelona ATBS' } }, 'termite')).toBe('Station service');
    expect(applicationPurpose({ method: 'bait_placement', product: { name: 'Contrac Blox' } }, 'rodent')).toBe('Bait placement');
  });

  it('distinguishes root-zone injections from trunk injections', () => {
    for (const method of ['root_injection', 'soil_injection']) {
      const app = { method, product: { name: 'Safari 20 SG' } };
      expect(applicationPurpose(app, 'tree_shrub')).toBe('Systemic root-zone treatment');
      expect(applicationPurposeCopy(app, 'tree_shrub')).toMatch(/^Applied at the root zone/);
    }
    const trunk = { method: 'trunk_injection', product: { name: 'Tree-age G4' } };
    expect(applicationPurpose(trunk, 'tree_shrub')).toBe('Trunk injection');
    expect(applicationPurposeCopy(trunk, 'tree_shrub')).toMatch(/^Delivered directly into the trunk/);
  });

  it('describes ornamental-bed herbicides by their recorded areas and weed targets', () => {
    const herbicides = [
      { applicationArea: 'Bedding areas', targets: ['Broadleaf weeds'], product: { name: 'Celsius WG', category: 'Herbicide' } },
      { applicationArea: 'Bedding areas', targets: ['Sedge'], product: { name: 'SedgeHammer', category: 'Herbicide' } },
    ];
    for (const app of herbicides) {
      expect(applicationPurpose(app, 'tree_shrub')).toBe('Targeted weed treatment');
      expect(applicationPurposeCopy(app, 'tree_shrub')).toMatch(/targeted control/);
      const detail = applicationTechnicalExplanation(app, 'tree_shrub').join(' ');
      expect(detail).toContain('Bedding areas');
      expect(detail).toContain(app.targets[0].toLowerCase());
      expect(detail).not.toMatch(/affected plants/i);
    }
  });
});

// Fungicide purpose copy names the RECORDED disease targets — the same
// recorded-targets-only guard as lawn insect control (owner relevance pass
// 2026-08-03: the Artavia card read generic boilerplate while the visit
// documented large patch / gray leaf spot / take-all root rot).
describe('lawn fungicide purpose copy', () => {
  const fungicide = {
    method: 'broadcast_spray',
    targets: ['Large patch', 'Gray leaf spot', 'Take-all root rot'],
    product: { name: 'Artavia 2 SC (Azoxy)', category: 'Fungicide', active_ingredient: 'Azoxystrobin' },
  };

  it('names the recorded disease targets, lowercased, without claiming observation', () => {
    expect(applicationPurpose(fungicide, 'lawn')).toBe('Fungus control application');
    expect(applicationPurposeCopy(fungicide, 'lawn')).toBe(
      'Applied to protect the turf against large patch, gray leaf spot, take-all root rot, the targets your technician recorded for this application.',
    );
    // Chips can be untrimmed catalog prefill (label targets) — the copy must
    // never present them as observed/documented disease (codex P1 #3187).
    expect(applicationPurposeCopy(fungicide, 'lawn')).not.toMatch(/documented|observed|found|designed/i);
  });

  it('normalizes enum-key targets before printing', () => {
    const enumTargets = { ...fungicide, targets: ['take_all_root_rot'] };
    expect(applicationPurposeCopy(enumTargets, 'lawn')).toContain('take all root rot');
    expect(applicationPurposeCopy(enumTargets, 'lawn')).not.toContain('_');
  });

  it('fails closed to the generic line with no recorded targets', () => {
    const noTargets = { ...fungicide, targets: [] };
    expect(applicationPurposeCopy(noTargets, 'lawn')).toBe(
      'Applied to support turf health where fungus pressure or seasonal conditions called for protection.',
    );
  });
});

// Nutrient why-used correlates to today's tech-confirmed photo diagnosis
// (owner 2026-08-04): the generic program line was identical on every
// fertilizer card while the same page's assessment carried the reason. The
// claims stay within the record — category status/label are the server-derived
// diagnosis the Turf Health section already renders; no "chosen because"
// causality, no observed-condition wording.
describe('lawn nutrient purpose copy — diagnosis correlation', () => {
  const iron = {
    method: 'broadcast_spray',
    targets: [],
    product: { name: 'LESCO Chelated Iron Plus', category: 'Fertilizer', active_ingredient: 'Iron + N (foliar)' },
  };
  const potassium = {
    method: 'broadcast_spray',
    targets: [],
    product: { name: 'LESCO K-Flow 0-0-25 17% S', category: 'Fertilizer', active_ingredient: 'Potassium 0-0-25 + sulfur' },
  };
  const GENERIC = 'Used to support turf density, color, and recovery within the documented lawn program.';
  const diagnosis = (colorStatus, stressStatus) => ([
    { key: 'color_vigor', label: 'Color & Vigor', status: colorStatus },
    { key: 'damage_disease_signals', label: 'Stress / Damage Signals', status: stressStatus },
  ]);

  it('iron cites a flagged Color & Vigor category', () => {
    const why = applicationPurposeCopy(iron, 'lawn', { diagnosis: diagnosis('watch', 'healthy') });
    expect(why).toContain('Color & Vigor');
    expect(why).toContain('area to watch');
    // Recorded-diagnosis claims only — never observed/chosen-because wording.
    expect(why).not.toMatch(/observed|found|because|chosen/i);
  });

  it('potassium cites flagged stress signals', () => {
    const why = applicationPurposeCopy(potassium, 'lawn', { diagnosis: diagnosis('healthy', 'watch') });
    expect(why).toContain('Stress / Damage Signals');
    expect(why).toContain('potassium');
  });

  it('an un-flagged matching category fails closed to the generic line', () => {
    expect(applicationPurposeCopy(iron, 'lawn', { diagnosis: diagnosis('healthy', 'watch') })).toBe(GENERIC);
    expect(applicationPurposeCopy(potassium, 'lawn', { diagnosis: diagnosis('watch', 'strong') })).toBe(GENERIC);
  });

  it('no diagnosis context (older payloads / PDF fallback) keeps the generic line', () => {
    expect(applicationPurposeCopy(iron, 'lawn')).toBe(GENERIC);
    expect(applicationPurposeCopy(iron, 'lawn', { diagnosis: [] })).toBe(GENERIC);
  });

  it('an unrecognized nutrient product never borrows a diagnosis line', () => {
    const lime = { method: 'broadcast_spray', targets: [], product: { name: 'Pelletized Lime', category: 'Fertilizer', active_ingredient: 'Calcium carbonate 15-0-0' } };
    expect(applicationPurposeCopy(lime, 'lawn', { diagnosis: diagnosis('watch', 'watch') })).toBe(GENERIC);
  });

  it('a potassium chelate takes the potassium reason, not the chelate/color one (codex P2 r4)', () => {
    const kChelate = { method: 'broadcast_spray', targets: [], product: { name: 'K-Boost', category: 'Fertilizer', active_ingredient: 'Potassium chelate' } };
    const why = applicationPurposeCopy(kChelate, 'lawn', { diagnosis: diagnosis('watch', 'watch') });
    expect(why).toContain('Stress / Damage Signals');
    expect(why).not.toContain('Color & Vigor');
    // Only Color flagged → the potassium rule matches first, its category is
    // un-flagged, and the copy fails closed rather than borrowing color.
    expect(applicationPurposeCopy(kChelate, 'lawn', { diagnosis: diagnosis('watch', 'healthy') })).toBe(GENERIC);
  });
});

// Free-form target chips are unrestricted text — only governed disease
// vocabulary may render on the fungicide line; ANY unrecognized target
// fails the whole line closed (codex P1 #3187 r16).
describe('fungicide targets are restricted to governed disease vocabulary', () => {
  const base = {
    method: 'broadcast_spray',
    product: { name: 'Artavia 2 SC (Azoxy)', category: 'Fungicide', active_ingredient: 'Azoxystrobin' },
  };

  it('free-form claims never render, even alongside recognized diseases', () => {
    for (const targets of [['pet-safe'], ['EPA-approved'], ['dries in 1 hour'], ['Large patch', 'pet-safe']]) {
      const copy = applicationPurposeCopy({ ...base, targets }, 'lawn');
      expect(copy).toBe(
        'Applied to support turf health where fungus pressure or seasonal conditions called for protection.',
      );
    }
  });

  it('governed names, including enum keys and the combined prefill label, still render', () => {
    expect(applicationPurposeCopy({ ...base, targets: ['Brown patch / large patch', 'Fairy ring'] }, 'lawn'))
      .toContain('brown patch / large patch, fairy ring');
    expect(applicationPurposeCopy({ ...base, targets: ['take_all_root_rot'] }, 'lawn'))
      .toContain('take all root rot');
  });
});

// Allowlist stays synchronized with the catalog prefill vocabulary — the
// oomycete products' normal prefills must render (codex P2 #3187 r17),
// while the deliberately-excluded root-rot claim still fails closed.
describe('fungicide vocabulary covers the oomycete catalog prefills', () => {
  const base = {
    method: 'broadcast_spray',
    product: { name: 'Subdue Maxx Fungicide', category: 'Fungicide', active_ingredient: 'Mefenoxam' },
  };

  it('Banol/Subdue prefill targets render', () => {
    const copy = applicationPurposeCopy(
      { ...base, targets: ['Pythium blight', 'Pythium damping-off', 'Yellow tuft (downy mildew)'] },
      'lawn',
    );
    expect(copy).toContain('pythium blight, pythium damping-off, yellow tuft (downy mildew)');
  });

  it('the excluded root-rot claim still fails the line closed', () => {
    expect(applicationPurposeCopy({ ...base, targets: ['Pythium root rot'] }, 'lawn')).toBe(
      'Applied to support turf health where fungus pressure or seasonal conditions called for protection.',
    );
  });
});

describe('smartStatusSummary — re-service (callback) branch', () => {
  const reservicePest = {
    serviceLine: 'pest',
    heading: 'we came back and took care of it!',
    result: 'Re-service completed — we returned between your regular visits to address the activity you reported and re-treated the affected areas.',
    completedFallback: 'Reported activity areas were re-treated today.',
    expectation: 'Treatments can take several days to knock activity down fully — contact us if you are still seeing activity after two weeks.',
    includedWithWaveGuard: true,
    billingLine: 'This re-service was included with your WaveGuard Gold membership — $0.00 billed.',
  };

  it('legacy (no reserviceReport block): the name regex still names the visit', () => {
    const status = smartStatusSummary({ serviceType: 'Pest Control Re-Service', applications: [] }, 'static');
    expect(status.heading).toBe('we came back and took care of it!');
    expect(status.detail).not.toMatch(/\$0\.00/);
  });

  it('server block present: keys off is_callback, not the display name, and prints the $0 WaveGuard line', () => {
    const status = smartStatusSummary({
      serviceType: 'Pest Control Service',
      reserviceReport: reservicePest,
      applications: [],
    }, 'static');
    expect(status.heading).toBe('we came back and took care of it!');
    expect(status.result).toMatch(/re-treated the affected areas/);
    expect(status.completedLine).toBe('Reported activity areas were re-treated today.');
    expect(status.detail).toContain('WaveGuard Gold membership — $0.00 billed');
  });

  it('lawn block carries the turf wording', () => {
    const status = smartStatusSummary({
      reserviceReport: {
        ...reservicePest,
        serviceLine: 'lawn',
        result: 'Lawn re-service completed — we returned between your regular applications to re-treat the problem areas you reported.',
        completedFallback: 'Reported problem areas were re-treated today.',
        expectation: 'Lawn treatments take time to show — weeds and disease can take two to three weeks to respond after an application. Contact us if the problem areas are not improving after three weeks.',
        includedWithWaveGuard: false,
        billingLine: null,
      },
      applications: [],
    }, 'static');
    expect(status.result).toMatch(/^Lawn re-service completed/);
    expect(status.detail).toMatch(/weeds and disease/);
    expect(status.detail).not.toMatch(/\$0\.00/);
  });

  it('an honest needs-attention V2 snapshot outranks the re-service headline', () => {
    const status = smartStatusSummary({
      serviceType: 'Lawn Care Re-Service',
      reserviceReport: { ...reservicePest, serviceLine: 'lawn' },
      reportV2: { snapshot: { status: 'needs_attention', peaceOfMind: 'We noted fungus in the back lawn — details below.' } },
      applications: [],
    }, 'static');
    expect(status.heading).toBe('your service is complete!');
    expect(status.result).toBe('We noted fungus in the back lawn — details below.');
  });

  it('every honest-status branch keeps the $0 WaveGuard line in its detail', () => {
    const cases = [
      { cockroachReportV2: { status: { label: 'Activity moderate after treatment 2 of 3.' } } },
      { termiteReportV2: { status: { label: 'No termite activity at 12 stations.' } } },
      { reportV2: { snapshot: { status: 'needs_attention', peaceOfMind: 'We noted fungus — details below.' } } },
      { findings: [{ severity: 'high', title: 'Ant activity near front entry' }] },
    ];
    for (const extra of cases) {
      const status = smartStatusSummary({ reserviceReport: reservicePest, applications: [], ...extra }, 'static');
      expect(status.detail).toContain('$0.00 billed');
    }
  });

  it('a cockroach V2 status headline outranks the re-service headline', () => {
    const status = smartStatusSummary({
      reserviceReport: reservicePest,
      cockroachReportV2: { status: { label: 'German cockroach activity still moderate after treatment 2 of 3.' } },
      applications: [],
    }, 'static');
    expect(status.result).toBe('German cockroach activity still moderate after treatment 2 of 3.');
  });

  it('a Pest V2 attention status outranks the re-service headline but keeps the $0 line', () => {
    const status = smartStatusSummary({
      reserviceReport: reservicePest,
      pestReportV2: { status: { key: 'action', label: 'Action needed', tone: 'attention' } },
      applications: [],
    }, 'static');
    expect(status.heading).toBe('your service is complete!');
    expect(status.result).toBe('Action needed');
    expect(status.detail).toContain('two weeks');
    expect(status.detail).toContain('$0.00 billed');
    const watching = smartStatusSummary({
      reserviceReport: reservicePest,
      pestReportV2: { status: { key: 'watching', label: 'We’re watching', tone: 'watch' } },
      applications: [],
    }, 'static');
    expect(watching.heading).toBe('we came back and took care of it!');
  });

  it('high-priority findings still win over the re-service block', () => {
    const status = smartStatusSummary({
      reserviceReport: reservicePest,
      findings: [{ severity: 'high', title: 'Ant activity near front entry' }],
      applications: [],
    }, 'static');
    expect(status.heading).toBe('we found activity that needs attention!');
  });

  it('a non-performed callback with pending re-entry targets never gets the "still drying" arm', () => {
    const status = smartStatusSummary({
      reserviceReport: { ...reservicePest, outcome: 'customer_declined' },
      findings: [{ severity: 'high', title: 'Ant activity near front entry' }],
      dynamicContext: {
        reentry: { displayTimezone: 'America/New_York', targets: [{ label: 'Interior', readyAt: '2026-05-21T20:00:00.000Z' }] },
      },
      applications: [],
    }, 'static', Date.parse('2026-05-21T19:00:00.000Z'));
    expect(status.result).not.toMatch(/still drying/);
    expect(status.detail).not.toMatch(/away from treated zones/);
    expect(status.detail).toContain('No application was made on this visit');
  });

  it('an incomplete callback KEEPS the re-entry drying warning (partial application may be drying)', () => {
    const status = smartStatusSummary({
      reserviceReport: { ...reservicePest, outcome: 'incomplete', completedFallback: 'The visit was not completed.' },
      dynamicContext: {
        reentry: { displayTimezone: 'America/New_York', targets: [{ label: 'Interior', readyAt: '2026-05-21T20:00:00.000Z' }] },
      },
      applications: [],
    }, 'static', Date.parse('2026-05-21T19:00:00.000Z'));
    expect(status.result).toContain('still drying');
    expect(status.detail).toContain('Keep pets and people away from treated zones');
  });

  it('an incomplete callback with a high-priority finding claims neither treatment nor "no application"', () => {
    const status = smartStatusSummary({
      reserviceReport: { ...reservicePest, outcome: 'incomplete', completedFallback: 'The visit was not completed.' },
      findings: [{ severity: 'high', title: 'Ant activity near front entry' }],
      applications: [],
    }, 'static');
    expect(status.detail).not.toMatch(/We treated/);
    expect(status.detail).not.toMatch(/No application was made/);
    expect(status.detail).toContain('could not be completed');
  });

  it('a non-performed callback never claims treatment, even in the high-priority branch', () => {
    const status = smartStatusSummary({
      reserviceReport: {
        ...reservicePest,
        outcome: 'inspection_only',
        completedFallback: 'Reported activity areas were inspected today.',
      },
      findings: [{ severity: 'high', title: 'Ant activity near front entry' }],
      applications: [],
    }, 'static');
    expect(status.heading).toBe('we found activity that needs attention!');
    expect(status.detail).not.toMatch(/We treated/);
    expect(status.detail).toContain('No application was made on this visit');
    expect(status.completedLine).toBe('Reported activity areas were inspected today.');
  });

  it('a non-performed callback outranks action-needed coverage, re-entry, and dashboard branches', () => {
    const base = {
      reserviceReport: {
        ...reservicePest,
        outcome: 'inspection_only',
        heading: 'we came back to check on it!',
        result: 'Re-service visit completed — we returned and inspected the areas you reported. No application was made on this visit.',
        completedFallback: 'Reported activity areas were inspected today.',
      },
      applications: [],
    };
    const coverage = smartStatusSummary({
      ...base,
      serviceCoverage: { items: [{ areaName: 'Garage', status: 'inaccessible' }] },
    }, 'static');
    expect(coverage.result).toContain('No application was made on this visit');
    const withDashboards = smartStatusSummary({
      ...base,
      cockroachReportV2: { status: { label: 'Treatment 2 of 3 complete.' } },
      reportV2: { snapshot: { status: 'needs_attention', peaceOfMind: 'Fungus noted.' } },
    }, 'static');
    expect(withDashboards.heading).toBe('we came back to check on it!');
    expect(withDashboards.result).toContain('No application was made on this visit');
  });

  it('a server no-treatment verdict suppresses every treated claim in the live status', () => {
    const noTreatment = {
      applicationMade: false,
      treatmentPerformed: false,
      applications: [],
      findings: [{ severity: 'high', title: 'Active nest located' }],
      dynamicContext: {
        reentry: { targets: [{ key: 'exterior', label: 'Exterior', durationMin: 30, readyAt: '2999-01-01T00:00:00.000Z' }] },
        pressureTrend: { direction: 'down', customerSummary: 'Activity has decreased.' },
      },
    };
    const withFinding = smartStatusSummary(noTreatment, 'static');
    expect(withFinding.detail || '').not.toMatch(/We treated the documented area/);
    expect(withFinding.result || '').not.toMatch(/still drying/);
    const noFinding = smartStatusSummary({ ...noTreatment, findings: [] }, 'static');
    expect(noFinding.result || '').not.toMatch(/still drying/);
    expect(noFinding.detail || '').not.toMatch(/maintained the protective treatment plan/);
    // null = product load failed: the treatment presentation stays.
    const unknown = smartStatusSummary({ ...noTreatment, applicationMade: null, treatmentPerformed: null, findings: [], dynamicContext: { pressureTrend: noTreatment.dynamicContext.pressureTrend } }, 'static');
    expect(unknown.detail || '').toMatch(/maintained the protective treatment plan/);
  });

  it('a non-performed callback falls through the pressure-down branch to the outcome-honest copy', () => {
    const status = smartStatusSummary({
      reserviceReport: {
        ...reservicePest,
        outcome: 'inspection_only',
        heading: 'we came back to check on it!',
        result: 'Re-service visit completed — we returned and inspected the areas you reported. No application was made on this visit.',
      },
      dynamicContext: { pressureTrend: { direction: 'down', customerSummary: 'Activity has decreased.' } },
      applications: [],
    }, 'static');
    expect(status.detail || '').not.toMatch(/maintained the protective treatment plan/);
    expect(status.result).toContain('No application was made on this visit');
    const treated = smartStatusSummary({
      reserviceReport: { ...reservicePest, outcome: 'treated' },
      dynamicContext: { pressureTrend: { direction: 'down', customerSummary: 'Activity has decreased.' } },
      applications: [],
    }, 'static');
    expect(treated.heading).toBe('pest pressure is trending down!');
  });

  it('gate on + unsupported-line callback (block deliberately withheld): no legacy pest copy', () => {
    const status = smartStatusSummary({
      serviceType: 'Mosquito Re-Service',
      isCallback: true,
      reserviceGateOn: true,
      applications: [],
    }, 'static');
    expect(status.heading).toBe('your service is complete!');
    expect(status.result).not.toMatch(/re-treated/);
    // Gate dark (no marker): the legacy name regex still names the visit.
    const dark = smartStatusSummary({
      serviceType: 'Pest Control Re-Service',
      isCallback: true,
      applications: [],
    }, 'static');
    expect(dark.heading).toBe('we came back and took care of it!');
  });

  it('isCallback: false on the payload suppresses the legacy name regex', () => {
    const status = smartStatusSummary({
      serviceType: 'Pest Control Re-Service',
      isCallback: false,
      applications: [],
    }, 'static');
    expect(status.heading).toBe('your service is complete!');
    expect(status.result).toBe('Service completed. Visit details are below.');
  });

  // Owner 2026-10-04: on a routine pest visit "Today's result" says where we
  // treated and the activity the customer is shown, not the generic line.
  describe("Today's result on a routine Pest V2 visit", () => {
    const pestVisit = (overrides = {}) => ({
      serviceType: 'Quarterly Pest Control Service',
      isCallback: false,
      applications: [{ applicationArea: 'Perimeter, Entry points' }, { applicationArea: 'Kitchen, Bathrooms' }],
      pestReportV2: { status: { key: 'protected', label: 'Protected' } },
      treatmentPerformed: true,
      // Re-entry timers are guidance, never the source of the location.
      dynamicContext: { reentry: { targets: [{ key: 'exterior' }, { key: 'interior' }] } },
      pestPressure: { enabled: true, showOnCustomerReport: true, label: 'Very Low' },
      ...overrides,
    });

    it('names both sides and the pressure', () => {
      expect(smartStatusSummary(pestVisit(), 'static').result)
        .toBe('We treated outside and inside. Pest pressure: very low.');
    });

    it('names one side only when only one was recorded', () => {
      expect(smartStatusSummary(pestVisit({ applications: [{ applicationArea: 'Perimeter' }] }), 'static').result)
        .toBe('We treated outside. Pest pressure: very low.');
      expect(smartStatusSummary(pestVisit({ applications: [{ applicationArea: 'Kitchen' }] }), 'static').result)
        .toBe('We treated inside. Pest pressure: very low.');
    });

    it('reads the Fast Complete sheet\'s own Outside and Inside chips', () => {
      expect(smartStatusSummary(pestVisit({ applications: [{ applicationArea: 'Outside' }] }), 'static').result)
        .toBe('We treated outside. Pest pressure: very low.');
      expect(smartStatusSummary(pestVisit({ applications: [{ applicationArea: 'Inside, Outside' }] }), 'static').result)
        .toBe('We treated outside and inside. Pest pressure: very low.');
    });

    it('ignores a station or monitor row: a device checked is not an area treated', () => {
      expect(smartStatusSummary(pestVisit({
        applications: [
          { applicationArea: 'Perimeter' },
          { applicationArea: 'Garage', method: 'station_check', product: { name: 'Rodent Bait Station', category: 'rodent station' } },
        ],
      }), 'static').result).toBe('We treated outside. Pest pressure: very low.');
    });

    it('makes no location claim from re-entry timers alone, or without the server\'s treatment verdict', () => {
      // An application with no recorded area keeps a default interior timer.
      expect(smartStatusSummary(pestVisit({ applications: [{ applicationArea: '' }] }), 'static').result)
        .toBe('Pest pressure: very low.');
      expect(smartStatusSummary(pestVisit({ treatmentPerformed: false }), 'static').result)
        .toBe('Pest pressure: very low.');
      // null = the product load failed.
      expect(smartStatusSummary(pestVisit({ treatmentPerformed: null }), 'static').result)
        .toBe('Pest pressure: very low.');
      expect(smartStatusSummary(pestVisit({ pestPressure: { enabled: true, showOnCustomerReport: false, label: 'Very Low' } }), 'static').result)
        .toBe('We treated outside and inside.');
      expect(smartStatusSummary(pestVisit({ treatmentPerformed: false, pestPressure: null }), 'static').result)
        .toBe('Service completed. Visit details are below.');
    });

    it('leaves a visit with no Pest V2 block on the generic line', () => {
      expect(smartStatusSummary(pestVisit({ pestReportV2: null }), 'static').result)
        .toBe('Service completed. Visit details are below.');
    });
  });

});

describe('lawn report lead status card', () => {
  const lawn = (reportV2) => ({ serviceType: 'Lawn Care', serviceLine: 'lawn', applications: [], reportV2 });
  const snapshot = { status: 'watch', statusHeadline: 'Stable — watching thin edges' };
  const GENERIC = 'Service completed — we noted items to keep an eye on; details are below.';

  it('does not repeat the snapshot headline the lead prints right below', () => {
    const status = smartStatusSummary(lawn({ snapshot, lead: { headline: 'Stable — watching thin edges' } }), 'static');
    expect(status.result).toBe(GENERIC);
  });

  it('without a lead the status card keeps the snapshot headline', () => {
    const status = smartStatusSummary(lawn({ snapshot }), 'static');
    expect(status.result).toBe('Stable — watching thin edges');
  });

  it('a peace-of-mind line (tree & shrub) still wins and is unchanged', () => {
    const status = smartStatusSummary(lawn({ snapshot: { ...snapshot, peaceOfMind: 'We noted fungus — details below.' }, lead: { headline: 'x' } }), 'static');
    expect(status.result).toBe('We noted fungus — details below.');
  });
});

// Owner report review 2026-10-03: a recurring pest visit listed the tank-mix
// surfactant as "Perimeter protection … used along treated exterior zones to
// maintain the protective band" because the mix was a perimeter spray.
describe('a spray adjuvant is labeled for what it does to the spray', () => {
  const surfactant = {
    method: 'perimeter_spray',
    targets: [],
    product: { name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant', active_ingredient: 'Nonionic surfactant' },
  };
  const perimeterInsecticide = {
    method: 'perimeter_spray',
    targets: ['Ants'],
    product: { name: 'Taurus SC', category: 'termiticide / insecticide', active_ingredient: 'Fipronil' },
  };

  it('on a pest visit: a spray coverage aid, never perimeter protection', () => {
    expect(applicationPurpose(surfactant, 'pest')).toBe('Spray coverage aid');
    expect(applicationPurposeCopy(surfactant, 'pest')).toBe('Added to the spray so it covers evenly and sticks to surfaces. It isn’t a pesticide on its own.');
  });

  it('matched by its name even with no category recorded', () => {
    expect(applicationPurpose({ ...surfactant, product: { name: 'LESCO 90/10 Nonionic Surfactant' } }, 'pest')).toBe('Spray coverage aid');
  });

  it('the perimeter insecticide in the same mix keeps its perimeter label', () => {
    expect(applicationPurpose(perimeterInsecticide, 'pest')).toBe('Perimeter protection');
  });

  it('tree & shrub keeps its own leaf wording', () => {
    expect(applicationPurpose(surfactant, 'tree_shrub')).toBe('Spray coverage aid');
    expect(applicationPurposeCopy(surfactant, 'tree_shrub')).toBe('Added to the tank mix so the treatment spreads and holds on waxy leaves and stems instead of beading off.');
    expect(applicationTechnicalExplanation(surfactant, 'tree_shrub')[0]).toMatch(/^LESCO 90\/10 Nonionic Surfactant is a spray adjuvant, not a pesticide\. It lowers the surface tension/);
  });

  // GitHub Codex P1 on 4cc22e648b: the card's technical details still called
  // it a residual perimeter application that pests contact.
  it('its technical details agree: a spray adjuvant, never a residual perimeter application', () => {
    for (const line of ['pest', 'termite', 'rodent', 'mosquito']) {
      const details = applicationTechnicalExplanation(surfactant, line);
      expect(details[0]).toBe('LESCO 90/10 Nonionic Surfactant is a spray adjuvant, not a pesticide. It is mixed into the spray so the treatment spreads evenly and sticks to the treated surfaces, improving the coverage of the products it is mixed with.');
      expect(details.join(' ')).not.toMatch(/residual exterior perimeter application|bait placement/);
      expect(applicationPurpose(surfactant, line)).toBe('Spray coverage aid');
    }
  });

  it('matched by its active ingredient alone, the label and the details still agree', () => {
    const byActive = { method: 'perimeter_spray', targets: [], product: { name: 'Spreader 90', category: '', active_ingredient: 'Nonionic surfactant' } };
    expect(applicationPurpose(byActive, 'pest')).toBe('Spray coverage aid');
    expect(applicationTechnicalExplanation(byActive, 'pest')[0]).toMatch(/^Spreader 90 is a spray adjuvant, not a pesticide\./);
  });

  it('the perimeter insecticide keeps its residual perimeter details', () => {
    expect(applicationTechnicalExplanation(perimeterInsecticide, 'pest')[0]).toMatch(/residual exterior perimeter application/);
  });
});
