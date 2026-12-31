process.env.JWT_SECRET = 'completion-service-test-secret';

// No job of these visits waits with the customer's other linked jobs (linked-day-hold.js).
jest.mock('../services/linked-day-hold', () => ({ ...jest.requireActual('../services/linked-day-hold'), heldReply: jest.fn(async () => null), dayToHold: jest.fn(async () => null), hold: jest.fn(async () => {}) }));
jest.mock('../models/db', () => {
  const db = jest.fn();
  db.raw = jest.fn((sql) => sql);
  db.schema = { hasColumn: jest.fn(async () => false), hasTable: jest.fn(async () => false) };
  db.transaction = jest.fn(async (callback) => callback(db));
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/completion-attempts', () => ({
  COMPLETION_SMS_DEFINITE_REJECTION_PREFIX: jest.requireActual('../services/completion-attempts').COMPLETION_SMS_DEFINITE_REJECTION_PREFIX,
  STALE_SIDE_EFFECTS_MS: jest.requireActual('../services/completion-attempts').STALE_SIDE_EFFECTS_MS,
  claimCompletionAttempt: jest.fn(),
  hashCompletionRequest: jest.fn(() => 'synthetic-request-hash'),
  markCompletionAttemptFailed: jest.fn(async () => {}),
}));
jest.mock('../services/service-completion-profiles', () => ({
  ...jest.requireActual('../services/service-completion-profiles'),
  resolveCompletionProfileForScheduledService: jest.fn(async () => ({})),
}));
jest.mock('../services/visit-groups', () => ({ lockStopForRow: jest.fn(async () => {}), stopBaseKey: jest.fn(() => 'fixture-stop') }));
jest.mock('../services/feature-flags', () => ({ isUserFeatureEnabled: jest.fn(async () => false) }));
// The visit's area add-on rows: none in these fixtures (the suite's db fake has no scheduled_service_addons join).
jest.mock('../services/area-addon-visit-rows', () => ({
  ...jest.requireActual('../services/area-addon-visit-rows'),
  areaAddOnKeysByVisit: jest.fn(async () => new Map()),
}));

const db = require('../models/db');
const attempts = require('../services/completion-attempts');
const { resolveCompletionProfileForScheduledService } = require('../services/service-completion-profiles');
const {
  completeScheduledService,
  deliveryUnverifiedProviderOutcome,
  throwIfDeliveryUnverified,
  completionSmsDefiniteRejectionError,
  definiteRejectionMarkerFromAttemptError,
  completionStructuredObservationAllowlist,
  completedProtocolActionScopes,
  shouldInsertNoActivityFinding,
} = require('../services/complete-scheduled-service');
const completionObservationCatalog = require('../../shared/service-completion-observations.json');
const lawnConditionCatalog = require('../../shared/lawn-condition-findings.json');
const { conflictingRoutineObservations } = require('../../shared/service-completion-observations');
const { etDateString } = require('../utils/datetime-et');

const TREE_SHRUB_VISIBLE_STRESS_IDS = [
  'yellow-foliage', 'discolored-foliage', 'leaf-spots', 'leaf-chewing',
  'distorted-growth', 'premature-leaf-drop', 'sparse-canopy', 'branch-dieback',
  'deadwood', 'wilted-foliage', 'sticky-sooty-coating',
  'trunk-damage', 'bark-cracking', 'frond-discoloration', 'dead-fronds',
  'abnormal-new-growth',
];
const DEFINITE_LIVE_LAWN_PEST_LABELS = [
  'Chinch bugs — observed', 'Tropical sod webworms', 'Armyworms', 'White grubs',
  'Mole crickets', 'Fire ants', 'Turf scale or mealybugs',
];

const lawnObservation = (label, location = 'Throughout inspected lawn', extent = '') => {
  const finding = lawnConditionCatalog.groups
    .flatMap(({ findings }) => findings)
    .find((row) => row.label === label);
  return `${finding.statement} Location: ${location}.${extent ? ` Extent: ${extent}.` : ''}`;
};

const SERVICE_ID = '00000000-0000-4000-8000-000000000101';
const TECH_ID = '00000000-0000-4000-8000-000000000102';
const actor = { techRole: 'technician', technicianId: TECH_ID };
let service;
let builder;

beforeEach(() => {
  jest.clearAllMocks();
  service = {
    id: SERVICE_ID,
    customer_id: '00000000-0000-4000-8000-000000000103',
    technician_id: TECH_ID,
    service_type: 'Quarterly Pest Control',
    scheduled_date: etDateString(),
    status: 'on_site',
  };
  builder = {};
  for (const method of ['where', 'leftJoin', 'select', 'orderBy', 'whereNot', 'whereIn', 'whereRaw', 'forUpdate', 'whereNotNull', 'whereNull', 'limit']) {
    builder[method] = jest.fn(() => builder);
  }
  builder.first = jest.fn(async () => service);
  builder.columnInfo = jest.fn(async () => ({}));
  db.mockReturnValue(builder);
});

const complete = (body = {}, overrides = {}) => completeScheduledService({
  serviceId: SERVICE_ID, body, actor, ...overrides,
});

describe('completed action scope authority', () => {
  test.each([
    ['pest', 'Applied gel bait in the recorded locations.'],
    ['pest', 'Applied dust to the recorded accessible voids.'],
    ['tree_shrub', 'Completed the documented trunk application.'],
  ])('non-drying %s scope must belong to a completed action: %s', (line, label) => {
    const scope = { label, scope: 'exterior', treatmentApplied: true, dryDown: false };
    expect(completedProtocolActionScopes([], [scope], line)).toEqual([]);
    expect(completedProtocolActionScopes(['Inspected the property.'], [scope], line)).toEqual([]);
    expect(completedProtocolActionScopes([label], [scope], line))
      .toEqual([{ label, scope: 'exterior', treatmentApplied: true, dryDown: false }]);
  });

  test('matching spray scopes cannot claim a client-supplied drying exemption', () => {
    const label = 'Applied a perimeter spray.';
    expect(completedProtocolActionScopes([label], [
      { label, scope: 'exterior', treatmentApplied: true, dryDown: false },
      { label: 'Unrecorded spray.', scope: 'interior', treatmentApplied: true },
    ], 'pest')).toEqual([{ label, scope: 'exterior', treatmentApplied: true }]);
  });
});

describe('customer-safe routine completion observations', () => {
  test.each([
    ['lawn', 'lawn'],
    ['tree_shrub', 'tree_shrub'],
    ['palm', 'tree_shrub'],
    ['pest', 'recurring_pest'],
  ])('accepts the shared %s catalog and rejects arbitrary text', (serviceLine, family) => {
    const allowed = completionStructuredObservationAllowlist({ reportServiceLine: serviceLine });
    expect(allowed.has(completionObservationCatalog[family][0][1])).toBe(true);
    expect(allowed.has('Technician-only custom note.')).toBe(false);
  });

  test('keeps the typed tree-and-shrub routine vocabulary without widening other typed or specialty closeouts', () => {
    expect(completionStructuredObservationAllowlist({
      reportServiceLine: 'palm',
      typedFindingsType: 'palm_injection',
    }).has(completionObservationCatalog.tree_shrub[0][1])).toBe(false);
    expect(completionStructuredObservationAllowlist({
      reportServiceLine: 'tree_shrub',
      typedFindingsType: 'tree_shrub',
    }).has(completionObservationCatalog.tree_shrub[0][1])).toBe(true);
    for (const typedFindingsType of ['one_time_pest_treatment', 'rodent_trapping']) {
      expect(completionStructuredObservationAllowlist({
        reportServiceLine: 'pest',
        typedFindingsType,
      }).has(completionObservationCatalog.recurring_pest[0][1])).toBe(false);
    }
    expect(completionStructuredObservationAllowlist({
      reportServiceLine: 'pest',
      resolvedSpecialtyServiceKey: 'mud_dauber_removal',
    }).has(completionObservationCatalog.recurring_pest[0][1])).toBe(false);
  });

  test.each([
    { billingType: 'one_time', completionMode: 'service_report' },
    { category: 'inspection', completionMode: 'service_report' },
    { completionMode: 'internal_only' },
  ])('does not classify unsupported pest profiles as recurring: %j', (completionProfile) => {
    expect(completionStructuredObservationAllowlist({
      reportServiceLine: 'pest',
      completionProfile,
    }).has(completionObservationCatalog.recurring_pest[0][1])).toBe(false);
  });

  test.each(['plugging', 'lawn_soil_test'])('a %s visit on the lawn line may send its own findings', (key) => {
    const { observationsForSpecialtyService } = require('../../shared/specialty-service-closeouts');
    const allowed = completionStructuredObservationAllowlist({ reportServiceLine: 'lawn', resolvedSpecialtyServiceKey: key });
    const own = observationsForSpecialtyService(key);
    expect(own.length).toBeGreaterThan(0);
    own.forEach((value) => expect(allowed.has(value)).toBe(true));
    expect(completionStructuredObservationAllowlist({ reportServiceLine: 'lawn' }).has(own[0])).toBe(false);
  });

  test('the pest re-service callback retains routine observations despite one-time billing', () => {
    const allowed = completionStructuredObservationAllowlist({
      reportServiceLine: 'pest',
      completionProfile: { serviceKey: 'pest_re_service', billingType: 'one_time', completionMode: 'service_report' },
    });
    expect(allowed.has(completionObservationCatalog.recurring_pest[0][1])).toBe(true);
  });

  test.each([
    ['interior', ['no-live-interior', 'live-interior']],
    ['exterior', ['no-live-exterior', 'live-exterior']],
    ['trend', ['activity-reduced', 'activity-increased']],
  ])('rejects opposite activity observations for the same %s scope', async (_scope, ids) => {
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    const observations = completionObservationCatalog.recurring_pest
      .filter(([id]) => ids.includes(id))
      .map(([, label]) => label);
    const result = await complete({ structuredObservations: observations });
    expect(result).toMatchObject({ status: 422, body: { code: 'conflicting_structured_observations' } });
    expect(attempts.claimCompletionAttempt).toHaveBeenCalled();
    expect(attempts.markCompletionAttemptFailed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'fixture-attempt' }),
      expect.objectContaining({ message: 'conflicting_structured_observations' }),
      db,
    );
  });

  test('the completion path rejects arbitrary text submitted as a routine structured observation', async () => {
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });

    const result = await complete({ structuredObservations: ['Technician-only custom note.'] });

    expect(result).toMatchObject({ status: 422, body: { code: 'invalid_structured_observation' } });
    expect(attempts.markCompletionAttemptFailed).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'fixture-attempt' }),
      expect.objectContaining({ message: 'invalid_structured_observation' }),
      db,
    );
  });

  test.each(TREE_SHRUB_VISIBLE_STRESS_IDS)('rejects no visible plant stress with the explicit %s symptom on the production path', async (stressId) => {
    service.service_type = 'Every 6 Weeks Tree & Shrub Care Service';
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({
      serviceKey: 'tree_shrub_6week',
    });
    const result = await complete({
      structuredObservations: completionObservationCatalog.tree_shrub
        .filter(([id]) => ['no-visible-stress', stressId].includes(id)).map(([, label]) => label),
    });
    expect(result).toMatchObject({ status: 422, body: { code: 'conflicting_structured_observations' } });
    expect(attempts.claimCompletionAttempt).toHaveBeenCalled();
  });

  test.each(['scale-like-insects', 'live-insects', 'root-exposure', 'fungal-like-growth', 'dry-soil', 'saturated-soil', 'standing-water', 'uneven-irrigation'])('does not treat %s as a visible plant-stress contradiction', async (conditionId) => {
    service.service_type = 'Every 6 Weeks Tree & Shrub Care Service';
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({ serviceKey: 'tree_shrub_6week' });
    let result;
    try {
      result = await complete({
        structuredObservations: completionObservationCatalog.tree_shrub
          .filter(([id]) => ['no-visible-stress', conditionId].includes(id)).map(([, label]) => label),
      });
    } catch { /* proceeds past validation into unmodeled tx */ }
    expect(db.transaction).toHaveBeenCalled();
    expect(result?.body?.code).not.toBe('conflicting_structured_observations');
  });

  test.each([
    ['tree_shrub', 'Every 6 Weeks Tree & Shrub Care Service', 'tree_shrub_6week', 'dry-soil'],
    ['lawn', 'Every 6 Weeks Lawn Care Service', 'lawn_6week', 'dry-root-zone'],
  ])('rejects mutually exclusive dry and saturated %s soil observations', async (family, serviceType, serviceKey, dryId) => {
    service.service_type = serviceType;
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({ serviceKey });
    const result = await complete({
      structuredObservations: completionObservationCatalog[family]
        .filter(([id]) => [dryId, 'saturated-soil'].includes(id))
        .map(([, label]) => label),
    });

    expect(result).toMatchObject({ status: 422, body: { code: 'conflicting_structured_observations' } });
    expect(attempts.claimCompletionAttempt).toHaveBeenCalled();
  });

  test.each([
    ['lawn', 'thin-turf'],
    ['tree_shrub', 'yellow-foliage'],
    ['recurring_pest', 'live-interior'],
  ])('a structured-only %s finding prevents a synthetic clean-visit finding', (family, findingId) => {
    const finding = completionObservationCatalog[family].find(([id]) => id === findingId)[1];
    const visit = { visitOutcome: 'completed', observations: [], activityScore: 0 };
    expect(shouldInsertNoActivityFinding({ ...visit, formObservations: [finding] })).toBe(false);
    expect(shouldInsertNoActivityFinding({ ...visit, observations: [finding] })).toBe(false);
    expect(shouldInsertNoActivityFinding(visit)).toBe(true);
    // A re-service ask tapped "Treated" had activity; one checked and clear did not.
    expect(shouldInsertNoActivityFinding({ ...visit, reserviceAsks: { answers: { a: { answer: 'treated' } } } })).toBe(false);
    expect(shouldInsertNoActivityFinding({ ...visit, reserviceAsks: { answers: { a: { answer: 'checked_none' } } } })).toBe(true);
  });

  test.each(['Poor', 'Declining'])('rejects no visible plant stress with the typed %s landscape condition', async (landscapeCondition) => {
    service.service_type = 'Every 6 Weeks Tree & Shrub Care Service';
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({
      findingsType: 'tree_shrub',
      serviceKey: 'tree_shrub_6week',
      completionMode: 'service_report',
      deliveryMode: 'auto_send',
    });

    const result = await complete({
      structuredObservations: [completionObservationCatalog.tree_shrub.find(([id]) => id === 'no-visible-stress')[1]],
      structuredFindings: {
        type: 'tree_shrub',
        values: { plant_groups: ['Shrubs'], landscape_condition: landscapeCondition },
      },
      nextStepChips: ['Continue Tree & Shrub program'],
    });

    expect(result).toMatchObject({ status: 422, body: { code: 'conflicting_structured_observations' } });
  });

  test.each(['Excellent', 'Good', 'Fair', 'Recovering'])('allows no visible plant stress with the typed %s landscape condition', async (landscapeCondition) => {
    service.service_type = 'Every 6 Weeks Tree & Shrub Care Service';
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({
      findingsType: 'tree_shrub',
      serviceKey: 'tree_shrub_6week',
      completionMode: 'service_report',
      deliveryMode: 'auto_send',
    });

    let result;
    try {
      result = await complete({
        structuredObservations: [completionObservationCatalog.tree_shrub.find(([id]) => id === 'no-visible-stress')[1]],
        structuredFindings: {
          type: 'tree_shrub',
          values: { plant_groups: ['Shrubs'], landscape_condition: landscapeCondition },
        },
        nextStepChips: ['Continue Tree & Shrub program'],
      });
    } catch { /* proceeds past validation into unmodeled tx */ }

    expect(db.transaction).toHaveBeenCalled();
    expect(result?.body?.code).not.toBe('conflicting_structured_observations');
  });

  test.each(['', ...lawnConditionCatalog.extents])('rejects routine live pests with a throughout-lawn absence claim (extent %s)', async (extent) => {
    service.service_type = 'Lawn Care';
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({ serviceKey: 'lawn', completionMode: 'service_report' });

    const result = await complete({
      structuredObservations: [
        completionObservationCatalog.lawn.find(([id]) => id === 'live-pests')[1],
        lawnObservation('No live pests detected', 'Throughout inspected lawn', extent),
      ],
    });

    expect(result).toMatchObject({ status: 422, body: { code: 'conflicting_structured_observations' } });
  });

  test.each(DEFINITE_LIVE_LAWN_PEST_LABELS)('rejects no live lawn pests with the definite legacy %s finding in the same area', async (findingLabel) => {
    service.service_type = 'Lawn Care';
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({ serviceKey: 'lawn', completionMode: 'service_report' });

    const result = await complete({
      structuredObservations: [
        lawnObservation('No live pests detected', 'Back yard'),
        lawnObservation(findingLabel, 'Back yard'),
      ],
    });

    expect(result).toMatchObject({ status: 422, body: { code: 'conflicting_structured_observations' } });
  });

  test.each([
    ['a suspected pest injury', lawnObservation('Chinch bug injury — suspected', 'Back yard')],
    ['live pests in a different area', lawnObservation('Chinch bugs — observed', 'Front yard')],
  ])('allows no live pests in one area with %s', (_case, otherFinding) => {
    expect(conflictingRoutineObservations([
      lawnObservation('No live pests detected', 'Back yard'),
      otherFinding,
    ])).toBeNull();
  });

  test.each(['leaf-spots-unconfirmed', 'circular-discoloration'].flatMap((symptomId) => (
    ['', ...lawnConditionCatalog.extents].map((extent) => [symptomId, extent])
  )))('rejects routine %s with a throughout-lawn disease-free claim (extent %s)', async (symptomId, extent) => {
    service.service_type = 'Lawn Care';
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({ serviceKey: 'lawn', completionMode: 'service_report' });

    const result = await complete({
      structuredObservations: [
        completionObservationCatalog.lawn.find(([id]) => id === symptomId)[1],
        lawnObservation('No visible disease symptoms', 'Throughout inspected lawn', extent),
      ],
    });

    expect(result).toMatchObject({ status: 422, body: { code: 'conflicting_structured_observations' } });
  });

  test('rejects legacy visible disease symptoms beside a disease-free claim in the same area', () => {
    expect(conflictingRoutineObservations([
      lawnObservation('No visible disease symptoms', 'Back yard'),
      lawnObservation('Other leaf spot', 'Back yard'),
    ])).toMatch(/same inspected area/);
  });

  test.each([
    ['a visible symptom in a different area', lawnObservation('Other leaf spot', 'Front yard')],
    ['mushrooms that do not establish turf disease', lawnObservation('Mushrooms', 'Back yard')],
    ['an unknown cause that is not a visible disease symptom', lawnObservation('Further diagnosis needed', 'Back yard')],
    ['routine yellowing with an unconfirmed cause', completionObservationCatalog.lawn.find(([id]) => id === 'yellowing-unknown')[1]],
  ])('allows a same-area disease-free claim with %s', (_case, otherFinding) => {
    expect(conflictingRoutineObservations([
      lawnObservation('No visible disease symptoms', 'Back yard'),
      otherFinding,
    ])).toBeNull();
  });

  test('the completion path rejects a routine observation on typed and specialty closeouts', async () => {
    const routineObservation = completionObservationCatalog.recurring_pest[0][1];
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({
      findingsType: 'one_time_pest_treatment',
      serviceKey: 'one_time_pest_treatment',
    });
    const typedResult = await complete({
      structuredObservations: [routineObservation],
      structuredFindings: {
        type: 'one_time_pest_treatment',
        values: { activity_level: 'None observed', work_completed: ['Inspection / identification only'] },
      },
    });
    expect(typedResult).toMatchObject({ status: 422, body: { code: 'invalid_structured_observation' } });

    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({ serviceKey: 'mud_dauber_removal' });
    const specialtyResult = await complete({ structuredObservations: [routineObservation] });
    expect(specialtyResult).toMatchObject({ status: 422, body: { code: 'invalid_structured_observation' } });
  });

  test.each([
    ['one-time pest', { serviceKey: 'one_time_pest_control', billingType: 'one_time', completionMode: 'service_report' }],
    ['assessment', { serviceKey: 'waves_assessment', category: 'inspection', completionMode: 'internal_only' }],
  ])('the completion path rejects recurring observations on an untyped %s profile', async (_label, profile) => {
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce(profile);

    const result = await complete({
      structuredObservations: [completionObservationCatalog.recurring_pest[0][1]],
    });

    expect(result).toMatchObject({ status: 422, body: { code: 'invalid_structured_observation' } });
  });

  test('the real typed tree-and-shrub completion profile accepts its routine observation vocabulary and warns instead of blocking compliance (owner 2026-11-26)', async () => {
    service.service_type = 'Every 6 Weeks Tree & Shrub Care Service';
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce({
      findingsType: 'tree_shrub',
      serviceKey: 'tree_shrub_6week',
      completionMode: 'service_report',
      deliveryMode: 'auto_send',
    });

    const logger = require('../services/logger');
    let result;
    try {
      result = await complete({
        structuredObservations: [completionObservationCatalog.tree_shrub[0][1]],
        structuredFindings: {
          type: 'tree_shrub',
          values: { plant_groups: ['Shrubs'], landscape_condition: 'Good' },
        },
        nextStepChips: ['Continue Tree & Shrub program'],
      });
    } catch { /* proceeds past validation into the committed flow, which this fixture does not model */ }

    expect(db.transaction).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/non-blocking typed Tree & Shrub compliance warnings/));
    expect(result?.body?.code).not.toBe('invalid_structured_observation');
    expect(result?.body?.code).not.toBe('tree_shrub_typed_compliance');
  });

  test('a lost-response retry replays the accepted completion after its observation profile changes', async () => {
    const acceptedObservation = completionObservationCatalog.recurring_pest[0][1];
    const payload = { success: true, serviceRecordId: 'accepted-record' };
    const currentProfile = {
      serviceKey: 'one_time_pest_control', billingType: 'one_time', completionMode: 'service_report',
    };
    expect(completionStructuredObservationAllowlist({
      reportServiceLine: 'pest', completionProfile: currentProfile,
    }).has(acceptedObservation)).toBe(false);
    resolveCompletionProfileForScheduledService.mockResolvedValueOnce(currentProfile);
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload });

    await expect(complete({ idempotencyKey: 'lost-response-key', structuredObservations: [acceptedObservation] }))
      .resolves.toEqual({ status: 200, body: payload });
    expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalled();
  });

  test('a tampered same-key retry reaches the request-hash conflict before current observation validation', async () => {
    const payload = { code: 'completion_idempotency_conflict', error: 'Completion payload changed.' };
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'conflict', status: 409, payload });

    await expect(complete({ idempotencyKey: 'accepted-key', structuredObservations: ['Tampered custom finding.'] }))
      .resolves.toEqual({ status: 409, body: payload });
    expect(attempts.hashCompletionRequest).toHaveBeenCalledWith(expect.objectContaining({
      structuredObservations: ['Tampered custom finding.'],
    }));
    expect(attempts.claimCompletionAttempt).toHaveBeenCalledWith({
      serviceId: SERVICE_ID,
      idempotencyKey: 'accepted-key',
      requestHash: 'synthetic-request-hash',
    }, db);
    expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalled();
  });
});

test.each([
  [{ offerInspectionCredit: 'true' }, 'offerInspectionCredit must be a boolean'],
  [{ clientPestRating: 6 }, 'client_pest_rating_invalid'],
  [{ completionPhotos: {} }, 'completion_photos_invalid'],
])('invalid submission returns a result before any database read: %j', async (body, error) => {
  const result = await complete(body);
  expect(result.status).toBe(400);
  expect(result.body.code || result.body.error).toBe(error);
  expect(db).not.toHaveBeenCalled();
  expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
});

const INVALID_AREAS = [false, '', 0, -1, 2500.5, 10000001, {}, []];
const withLawnGates = async (run) => {
  process.env.GATE_LAWN_COMPLETION_DEFAULTS = 'true';
  process.env.GATE_LAWN_PROPERTY_HISTORY = 'true';
  try {
    await run();
  } finally {
    delete process.env.GATE_LAWN_COMPLETION_DEFAULTS;
    delete process.env.GATE_LAWN_PROPERTY_HISTORY;
  }
};

test.each([
  'front', [{ productId: '00000000-0000-4000-8000-000000000201' }], [{ productName: 'Iron' }],
  [{ productId: '00000000-0000-4000-8000-000000000201', productName: 'Iron', extra: true }], [{ productId: true, productName: 'Iron' }],
  [{ productId: 'p1', productName: 'Iron' }], [{ productId: 42, productName: 'Iron' }],
  [{ productId: '00000000-0000-4000-8000-000000000201', productName: 'Iron' }, { productId: '00000000-0000-4000-8000-000000000201', productName: 'Iron', reason: 'again' }],
  // A case-variant pair is the same PostgreSQL uuid: canonicalized before uniqueness (codex #4113 P2).
  [{ productId: '0000ABCD-0000-4000-8000-000000000201', productName: 'Iron' }, { productId: '0000abcd-0000-4000-8000-000000000201', productName: 'Iron' }],
])('malformed skipped plan defaults %j are rejected before a completion claim or database read, whatever the UI gates', async skippedProducts => {
  delete process.env.GATE_LAWN_COMPLETION_DEFAULTS;
  delete process.env.GATE_LAWN_PROPERTY_HISTORY;
  const result = await complete({ lawnProtocolCompletion: { treatedSqft: 2500, skippedProducts } });
  expect(result).toMatchObject({ status: 400, body: { code: 'lawn_skipped_products_invalid' } });
  expect(db).not.toHaveBeenCalled();
  expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
});

test('skipped-default names are measured after trimming: padding around 180 characters is accepted, a 181-character name is rejected', async () => {
  delete process.env.GATE_LAWN_COMPLETION_DEFAULTS;
  delete process.env.GATE_LAWN_PROPERTY_HISTORY;
  process.env.GATE_LAWN_ACTUALS_LEDGER = 'true';
  const productId = '00000000-0000-4000-8000-000000000201';
  const payload = { success: true, serviceRecordId: 'fixture-record' };
  attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload });
  try {
    const padded = `${' '.repeat(40)}${'x'.repeat(180)}${' '.repeat(40)}`;
    await expect(complete({ lawnProtocolCompletion: { treatedSqft: 2500, skippedProducts: [{ productId, productName: padded }] } }))
      .resolves.toEqual({ status: 200, body: payload });
    const result = await complete({ lawnProtocolCompletion: { treatedSqft: 2500, skippedProducts: [{ productId, productName: 'x'.repeat(181) }] } });
    expect(result).toMatchObject({ status: 400, body: { code: 'lawn_skipped_products_invalid' } });
  } finally {
    delete process.env.GATE_LAWN_ACTUALS_LEDGER;
  }
});

const withLedgerGateAlone = async (run) => {
  delete process.env.GATE_LAWN_COMPLETION_DEFAULTS;
  delete process.env.GATE_LAWN_PROPERTY_HISTORY;
  process.env.GATE_LAWN_ACTUALS_LEDGER = 'true';
  try {
    await run();
  } finally {
    delete process.env.GATE_LAWN_ACTUALS_LEDGER;
  }
};

test.each([-1, 2500.5, 10000001, 'front'])('invalid lawn visit area %j fails a fresh completion attempt after the claim under the ledger gate alone (defaults gates off)', async treatedSqft => {
  const completionAttempt = { id: 'fixture-attempt' };
  attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: completionAttempt });
  await withLedgerGateAlone(async () => {
    const result = await complete({ lawnProtocolCompletion: { treatedSqft } });
    expect(result).toMatchObject({ status: 400, body: { code: 'lawn_completion_area_invalid' } });
  });
  expect(attempts.claimCompletionAttempt).toHaveBeenCalled();
  expect(attempts.markCompletionAttemptFailed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ message: 'lawn_completion_area_invalid' }), expect.anything());
});

test.each([2500.5, 'front'])('lawn visit area %j never blocks a committed completion from replaying under the ledger gate alone', async treatedSqft => {
  const payload = { success: true, serviceRecordId: 'fixture-record' };
  attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload });
  await withLedgerGateAlone(async () => {
    await expect(complete({ lawnProtocolCompletion: { treatedSqft } })).resolves.toEqual({ status: 200, body: payload });
  });
  expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalled();
});

test.each([undefined, null, 2500, '2500', ...INVALID_AREAS])('lawn visit area %j never blocks a committed completion from replaying', async treatedSqft => {
  const payload = { success: true, serviceRecordId: 'fixture-record' };
  attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload });
  await withLawnGates(async () => {
    await expect(complete({ lawnProtocolCompletion: { treatedSqft } })).resolves.toEqual({ status: 200, body: payload });
  });
  expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalled();
});

test.each(INVALID_AREAS)('invalid lawn visit area %j fails a fresh completion attempt after the claim', async treatedSqft => {
  const completionAttempt = { id: 'fixture-attempt' };
  attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: completionAttempt });
  await withLawnGates(async () => {
    const result = await complete({ lawnProtocolCompletion: { treatedSqft } });
    expect(result).toMatchObject({ status: 400, body: { code: 'lawn_completion_area_invalid' } });
  });
  expect(attempts.claimCompletionAttempt).toHaveBeenCalled();
  expect(attempts.markCompletionAttemptFailed).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ message: 'lawn_completion_area_invalid' }), expect.anything());
});

// GATE_LAWN_BERMUDA_REMOVAL pair check (Recognition or Fusilade II without the other):
// a FRESH attempt only, like the lawn area validation. A committed completion's replay
// or resume is never judged by today's account flag.
describe('the bermuda removal pair check judges only a fresh attempt', () => {
  const removal = require('../services/lawn-bermuda-removal');
  let pair;
  beforeEach(() => { pair = jest.spyOn(removal, 'bermudaPairViolation').mockResolvedValue('Fusilade II is never applied without Recognition. Add Recognition too, or take Fusilade II off this visit.'); });
  afterEach(() => pair.mockRestore());

  test('a fresh attempt is NOT refused for a bermuda pair warning (owner 2026-11-26): the message is a warning and the completion goes on', async () => {
    const logger = require('../services/logger');
    const completionAttempt = { id: 'fixture-attempt' };
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: completionAttempt });
    let result;
    try { result = await complete({ products: [] }); } catch { /* proceeds into unmodeled tx */ }
    expect(db.transaction).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/non-blocking bermuda pair warning/));
    expect(result?.body?.code).not.toBe('lawn_bermuda_pair_required');
    expect(pair).toHaveBeenCalledWith(expect.anything(), [], { serviceId: SERVICE_ID });
    expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalledWith(completionAttempt, expect.objectContaining({ message: 'lawn_bermuda_pair_required' }), expect.anything());
  });

  test('a replay of a committed completion returns its stored result and never runs the check', async () => {
    const payload = { success: true, serviceRecordId: 'fixture-record' };
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload });
    await expect(complete({ products: [] })).resolves.toEqual({ status: 200, body: payload });
    expect(pair).not.toHaveBeenCalled();
    expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalled();
  });

  test.each(['pair', 'limit'])('an error reading the account in the %s check fails the attempt (marked failed, nothing committed), never "not requested"', async (which) => {
    const completionAttempt = { id: 'fixture-attempt' };
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: completionAttempt });
    const boom = new Error('properties read failed');
    const limit = jest.spyOn(removal, 'bermudaLimitViolation').mockResolvedValue(null);
    pair.mockResolvedValue(null);
    (which === 'pair' ? pair : limit).mockRejectedValue(boom);
    try {
      await expect(complete({ products: [] })).rejects.toBe(boom);
      expect(attempts.markCompletionAttemptFailed).toHaveBeenCalledWith(completionAttempt, boom, expect.anything());
    } finally { limit.mockRestore(); }
  });

  describe('the step limits (a 3rd spray this year, or fewer than 42 days after the last)', () => {
    let limit;
    beforeEach(() => {
      pair.mockResolvedValue(null);
      limit = jest.spyOn(removal, 'bermudaLimitViolation').mockResolvedValue('Recognition Post Emergent Herbicide: 2/2 applications this year — LIMIT REACHED. Bermuda removal cannot be recorded on this visit.');
    });
    afterEach(() => limit.mockRestore());

    test('a fresh attempt is NOT refused for a cap breach (owner 2026-11-26): the limit message is a warning and the completion goes on', async () => {
      const logger = require('../services/logger');
      const completionAttempt = { id: 'fixture-attempt' };
      attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: completionAttempt });
      let result;
      try { result = await complete({ products: [] }); } catch { /* the completion proceeds into the committed flow, which this fixture does not model */ }
      expect(db.transaction).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/non-blocking bermuda limit warning/));
      expect(result?.body?.code).not.toBe('lawn_bermuda_limit_reached');
      expect(limit).toHaveBeenCalledWith(expect.anything(), [], { serviceId: SERVICE_ID });
      expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalledWith(completionAttempt, expect.objectContaining({ message: 'lawn_bermuda_limit_reached' }), expect.anything());
    });

    test('"its limits are not loaded" is also warned rather than blocked (owner 2026-11-26)', async () => {
      const logger = require('../services/logger');
      const completionAttempt = { id: 'fixture-attempt' };
      attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: completionAttempt });
      limit.mockResolvedValue(removal.NOT_CONFIGURED_MESSAGE);
      let result;
      try { result = await complete({ products: [] }); } catch { /* proceeds into unmodeled tx */ }
      expect(db.transaction).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/non-blocking bermuda limit warning/));
      expect(result?.body?.code).not.toBe('lawn_bermuda_limit_reached');
      expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalledWith(completionAttempt, expect.objectContaining({ message: 'lawn_bermuda_limit_reached' }), expect.anything());
    });

    test('a replay and a resume never run the limit check', async () => {
      attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload: { success: true } });
      await complete({ products: [] });
      attempts.claimCompletionAttempt.mockResolvedValue({ action: 'resume', attempt: { id: 'fixture-attempt' }, releasedForResume: false });
      try { await complete({ products: [] }); } catch { /* the resume proceeds into the committed flow */ }
      expect(limit).not.toHaveBeenCalled();
    });
  });

  describe('a recorded step spray needs its treated area or a rate (fresh attempts only)', () => {
    let area;
    beforeEach(() => {
      pair.mockResolvedValue(null);
      area = jest.spyOn(removal, 'bermudaAreaViolation').mockResolvedValue('Enter the area treated and the amount used for the bermuda mix.');
    });
    afterEach(() => area.mockRestore());

    test('a fresh attempt is NOT refused for missing bermuda area/amount (owner 2026-11-26): the message is a warning and completion goes on', async () => {
      const logger = require('../services/logger');
      const completionAttempt = { id: 'fixture-attempt' };
      attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: completionAttempt });
      let result;
      try { result = await complete({ products: [] }); } catch { /* proceeds into unmodeled tx */ }
      expect(db.transaction).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/non-blocking bermuda area warning/));
      expect(result?.body?.code).not.toBe('lawn_bermuda_area_required');
      expect(area).toHaveBeenCalledWith(expect.anything(), [], { serviceId: SERVICE_ID, treatedSqft: undefined });
      expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalledWith(completionAttempt, expect.objectContaining({ message: 'lawn_bermuda_area_required' }), expect.anything());
    });

    test('a replay never runs the area check', async () => {
      attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload: { success: true } });
      await complete({ products: [] });
      expect(area).not.toHaveBeenCalled();
    });
  });

  test('a resume of a committed completion is never refused by the check, even after the account was flagged', async () => {
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'resume', attempt: { id: 'fixture-attempt' }, releasedForResume: false });
    let result;
    try { result = await complete({ products: [] }); } catch (err) { result = { thrown: err.message }; }
    expect(pair).not.toHaveBeenCalled();
    expect(result?.body?.code).not.toBe('lawn_bermuda_pair_required');
  });
});

test('a missing service returns the existing 404 payload', async () => {
  service = null;
  await expect(complete()).resolves.toEqual({ status: 404, body: { error: 'Service not found' } });
  expect(builder.where).toHaveBeenCalledWith('scheduled_services.id', SERVICE_ID);
  expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
});

test('submitted actor fields cannot override the authenticated technician', async () => {
  service.technician_id = '00000000-0000-4000-8000-000000000104';
  const result = await complete({ techRole: 'admin', actor: { techRole: 'admin' } });
  expect(result.status).toBe(403);
  expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
});

test('unexpected read failure rejects and preserves completion failure handling', async () => {
  const error = new Error('synthetic database failure');
  builder.first.mockRejectedValueOnce(error);
  await expect(complete()).rejects.toBe(error);
  expect(attempts.markCompletionAttemptFailed).toHaveBeenCalledWith(null, error, db);
});

test('a stored completion replays without rewriting or starting a new completion', async () => {
  const payload = { success: true, serviceRecordId: 'record-test', invoice: { id: 'invoice-test' } };
  attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload });
  await expect(complete({ idempotencyKey: 'body-key' }, { idempotencyKey: 'header-key' }))
    .resolves.toEqual({ status: 200, body: payload });
  expect(attempts.claimCompletionAttempt).toHaveBeenCalledWith({
    serviceId: SERVICE_ID, idempotencyKey: 'header-key', requestHash: 'synthetic-request-hash',
  }, db);
  expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalled();
});

test('a claim conflict returns its original status and payload', async () => {
  const payload = { code: 'completion_in_progress', retryAfterMs: 5000 };
  attempts.claimCompletionAttempt.mockResolvedValue({ action: 'conflict', status: 409, payload });
  await expect(complete({ idempotencyKey: 'body-key' }))
    .resolves.toEqual({ status: 409, body: payload });
  expect(attempts.claimCompletionAttempt).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'body-key' }), db);
  expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalled();
});

test('a saved packet blocks the individual replay/resume claim', async () => {
  service.visit_id = '00000000-0000-4000-8000-000000000105';
  const result = await complete();
  expect(result).toMatchObject({ status: 409, body: { code: 'visit_grouped', visitId: service.visit_id } });
  expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
});

describe('assignment is re-checked under the stop lock before the claim (#4759 r12 P1)', () => {
  const OTHER_TECH = '00000000-0000-4000-8000-000000000106';
  // The unlocked `svc` read sees the original tech; the locked member read
  // (the only `scheduled_services as member` query) sees a reassignment
  // that committed in between.
  const reassignUnderLock = () => {
    const memberBuilder = { ...builder, first: jest.fn(async () => ({ ...service, technician_id: OTHER_TECH })) };
    for (const method of ['where', 'leftJoin', 'forUpdate']) memberBuilder[method] = jest.fn(() => memberBuilder);
    db.mockImplementation((table) => (table === 'scheduled_services as member' ? memberBuilder : builder));
    return memberBuilder;
  };

  test('the former technician is refused with 403 and nothing is claimed', async () => {
    const memberBuilder = reassignUnderLock();
    const result = await complete();
    expect(memberBuilder.first).toHaveBeenCalledWith('member.visit_id', 'visit.behavior_version', 'member.technician_id');
    // No row lock on the early exit: a concurrent duplicate completion must
    // see the pending claim and 409 at once, not queue behind the other
    // request's record transaction (application-qa journey).
    expect(memberBuilder.forUpdate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 403, body: { code: 'service_not_assigned' } });
    expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
  });

  test('an admin completing on the stale view gets a 409 and nothing is claimed', async () => {
    reassignUnderLock();
    const result = await complete({}, { actor: { techRole: 'admin', technicianId: null } });
    expect(result).toMatchObject({ status: 409, body: { code: 'service_reassigned' } });
    expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
  });

  test('control: an unchanged assignment proceeds to the claim', async () => {
    const payload = { success: true, serviceRecordId: 'record-test' };
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload });
    await expect(complete()).resolves.toEqual({ status: 200, body: payload });
    expect(attempts.claimCompletionAttempt).toHaveBeenCalled();
  });
});

describe('pricing snapshot is revalidated under the stop lock before claiming', () => {
  const makeRowBuilder = (firstFn) => {
    const b = { first: jest.fn(firstFn), columnInfo: jest.fn(async () => ({})) };
    for (const m of ['where', 'leftJoin', 'select', 'orderBy', 'whereNot', 'whereIn', 'whereRaw', 'forUpdate', 'whereNotNull', 'whereNull', 'limit']) {
      b[m] = jest.fn(() => b);
    }
    return b;
  };

  test('a price change committed before lockTrx acquires the stop lock refuses 409 visit_price_changed without claiming', async () => {
    service.estimated_price = '75.00';
    service.primary_line_price = '75.00';
    const priceBuilder = makeRowBuilder(async (...cols) => (
      cols.includes('estimated_price')
        ? { ...service, estimated_price: '60.00', primary_line_price: '60.00' }
        : { ...service }
    ));
    const attemptBuilder = makeRowBuilder(async () => null);
    db.mockImplementation((table) => (table === 'service_completion_attempts' ? attemptBuilder : priceBuilder));

    const result = await complete();
    expect(result).toMatchObject({ status: 409, body: { code: 'visit_price_changed' } });
    expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
  });

  test('a stale same-key pending retry (not yet committed) is refused 409 visit_price_changed when price drifted', async () => {
    service.estimated_price = '75.00';
    const attemptStatusesChecked = [];
    const priceBuilder = makeRowBuilder(async (...cols) => (
      cols.includes('estimated_price')
        ? { ...service, estimated_price: '60.00' }
        : { ...service }
    ));
    const attemptRows = [{ id: 'stale-pending-attempt', status: 'pending' }];
    const attemptBuilder = makeRowBuilder(async () => null);
    attemptBuilder.whereIn = jest.fn((col, vals) => {
      if (col === 'status') attemptStatusesChecked.push(vals);
      const match = attemptRows.find((r) => vals.includes(r[col])) || null;
      attemptBuilder.first.mockResolvedValueOnce(match);
      return attemptBuilder;
    });
    db.mockImplementation((table) => (table === 'service_completion_attempts' ? attemptBuilder : priceBuilder));

    const result = await complete({ idempotencyKey: 'stale-key' });
    expect(result).toMatchObject({ status: 409, body: { code: 'visit_price_changed' } });
    expect(attemptStatusesChecked).toEqual([['side_effects_pending', 'side_effects_running', 'succeeded']]);
    expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
  });

  test('a replay/resume retry with an existing completion attempt is not blocked by price revalidation', async () => {
    service.estimated_price = '75.00';
    const priceBuilder = makeRowBuilder(async (...cols) => (
      cols.includes('estimated_price')
        ? { ...service, estimated_price: '60.00' }
        : { ...service }
    ));
    const attemptBuilder = makeRowBuilder(async () => ({ id: 'existing-attempt' }));
    db.mockImplementation((table) => (table === 'service_completion_attempts' ? attemptBuilder : priceBuilder));
    const payload = { success: true, serviceRecordId: 'record-test' };
    attempts.claimCompletionAttempt.mockResolvedValue({ action: 'replay', payload });

    const result = await complete();
    expect(result).toEqual({ status: 200, body: payload });
    expect(attempts.claimCompletionAttempt).toHaveBeenCalled();
  });
});

describe('assignment drift is re-checked on the record transaction\'s locked row (#4759 r13 P1)', () => {
  // Writers such as assignDispatchJob never take the stop lock the claim-time
  // re-check holds; the row lock in the record transaction is the one every
  // technician_id UPDATE serializes against.
  const source = require('fs').readFileSync(require.resolve('../services/complete-scheduled-service'), 'utf8');
  const lockAt = source.indexOf("const lockedSvcRow = await trx('scheduled_services').where({ id: svc.id }).forUpdate().first();");
  const throwAt = source.indexOf("code: 'service_reassigned', assignedTechnicianId: lockedSvcRow.technician_id || null,");

  test('the check follows the FOR UPDATE read directly and compares against the pre-lock snapshot', () => {
    expect(lockAt).toBeGreaterThan(-1);
    expect(throwAt).toBeGreaterThan(lockAt);
    const between = source.slice(lockAt, throwAt);
    expect(between).toContain("String(lockedSvcRow.technician_id ?? '') !== String(svc.technician_id ?? '')");
    // Nothing else is awaited between the lock and the check.
    expect(between.split('await ').length - 1).toBe(1);
  });

  test('the record transaction\'s catch releases the claim and answers 403 to the former tech, 409 otherwise', () => {
    const catchAt = source.indexOf("if (err && err.code === 'service_reassigned') {");
    expect(catchAt).toBeGreaterThan(throwAt);
    const handler = source.slice(catchAt, source.indexOf("if (err && err.code === 'issued_invoice_not_reusable') {", catchAt));
    expect(handler).toContain('markCompletionAttemptFailed(completionAttempt, err, db)');
    expect(handler).toContain('assignedTechnicianId: err.assignedTechnicianId');
    expect(handler).toContain("code: 'service_reassigned'");
  });
});

describe('expectedVisit identity is re-checked on the record transaction\'s locked row', () => {
  // The tech Fast Complete sheet sends the visit identity its form was built
  // against; a visit moved to another customer/property, reclassified or
  // rescheduled after it loaded must not take that form's treatment record.
  const source = require('fs').readFileSync(require.resolve('../services/complete-scheduled-service'), 'utf8');
  const lockAt = source.indexOf("const lockedSvcRow = await trx('scheduled_services').where({ id: svc.id }).forUpdate().first();");
  const checkAt = source.indexOf("require('./pest-recap').recapVisitIdentityChanged(expectedVisit, lockedSvcRow, snapshotCustomerRow)");

  test('the check compares the LOCKED row, using the recap path\'s identity comparison', () => {
    expect(lockAt).toBeGreaterThan(-1);
    expect(checkAt).toBeGreaterThan(lockAt);
    expect(typeof require('../services/pest-recap').recapVisitIdentityChanged).toBe('function');
  });

  test('the record transaction\'s catch releases the claim and answers 409 visit_identity_changed', () => {
    const catchAt = source.indexOf("if (err && err.code === 'visit_identity_changed') {");
    expect(catchAt).toBeGreaterThan(checkAt);
    const handler = source.slice(catchAt, source.indexOf("if (err && err.code === 'issued_visit_rescheduled') {", catchAt));
    expect(handler).toContain('markCompletionAttemptFailed(completionAttempt, err, db)');
    expect(handler).toContain("code: 'visit_identity_changed'");
  });
});

test('packet fields in the submitted form cannot grant packet ownership', async () => {
  service.visit_id = '00000000-0000-4000-8000-000000000105';
  const result = await complete({ packetRecord: { itemId: SERVICE_ID }, visitPacketId: SERVICE_ID });
  expect(result.status).toBe(409);
  expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
});

describe('completion SMS delivery-unverified classifiers', () => {
  test('deliveryUnverifiedProviderOutcome recognizes a bare uncertain outcome and one nested under providerOutcome', () => {
    const bare = { deliveryOutcome: 'uncertain', code: 'PROVIDER_TIMEOUT' };
    expect(deliveryUnverifiedProviderOutcome(bare)).toBe(bare);
    const err = Object.assign(new Error('boom'), { providerOutcome: bare });
    expect(deliveryUnverifiedProviderOutcome(err)).toBe(bare);
  });

  test('deliveryUnverifiedProviderOutcome returns null for a definite outcome or a missing one', () => {
    expect(deliveryUnverifiedProviderOutcome({ deliveryOutcome: 'not_sent' })).toBeNull();
    expect(deliveryUnverifiedProviderOutcome({ sent: true })).toBeNull();
    expect(deliveryUnverifiedProviderOutcome(null)).toBeNull();
    expect(deliveryUnverifiedProviderOutcome(undefined)).toBeNull();
  });

  test('deliveryUnverifiedProviderOutcome returns null for a THROWN definite rejection — the exact shape sendCustomerMessageCore raises for a pre-dispatch failure or a definite not_sent, which carries providerOutcome on every exception (Codex pre-push P1, round 2)', () => {
    // A bare `if (err.providerOutcome)` truthiness check — the round-1
    // shape this test guards against regressing to — would wrongly treat
    // this as uncertain: the messaging layer attaches providerOutcome to
    // EVERY exception it raises, definite rejections included.
    const definiteRejection = Object.assign(new Error('carrier rejected'), {
      providerOutcome: { sent: false, deliveryOutcome: 'not_sent', code: 'CARRIER_REJECTED' },
    });
    expect(deliveryUnverifiedProviderOutcome(definiteRejection)).toBeNull();
    const preDispatchFailure = Object.assign(new Error('no route to customer'), {
      providerOutcome: { sent: false, deliveryOutcome: 'not_sent', code: 'NO_ROUTE' },
    });
    expect(deliveryUnverifiedProviderOutcome(preDispatchFailure)).toBeNull();
  });

  test('deliveryUnverifiedProviderOutcome ALSO returns null for a THROWN ACCEPTED delivery (sent: true) — a post-acceptance bookkeeping failure, not an uncertain outcome, and a caller must check .sent separately before treating "not uncertain" as "safe to restore" (Codex pre-push P1, round 3)', () => {
    // e.g. the provider accepted the text but the audit-row insert then
    // threw. deliveryUnverifiedProviderOutcome correctly says "not
    // uncertain" here too — it is NOT the uncertain classifier's job to
    // catch this class; a caller deciding whether to restore a send claim
    // must check providerOutcome.sent === true on its own, exactly like the
    // payment-failed decline notice's outer catch now does.
    const acceptedThenBookkeepingFailed = Object.assign(new Error('audit insert failed'), {
      providerOutcome: { sent: true, deliveryOutcome: 'provider_accepted' },
    });
    expect(deliveryUnverifiedProviderOutcome(acceptedThenBookkeepingFailed)).toBeNull();
    expect(acceptedThenBookkeepingFailed.providerOutcome.sent).toBe(true);
  });

  test('throwIfDeliveryUnverified passes a definite result through untouched', () => {
    const result = { sent: true, deliveryOutcome: 'provider_accepted' };
    expect(throwIfDeliveryUnverified(result)).toBe(result);
  });

  test('throwIfDeliveryUnverified converts an uncertain RETURN into a throw carrying the same providerOutcome', () => {
    const result = { sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_TIMEOUT', reason: 'socket closed' };
    expect(() => throwIfDeliveryUnverified(result)).toThrow('socket closed');
    try {
      throwIfDeliveryUnverified(result);
    } catch (err) {
      expect(err.code).toBe('PROVIDER_TIMEOUT');
      expect(err.providerOutcome).toBe(result);
    }
  });

  test('completionSmsDefiniteRejectionError embeds the marker so definiteRejectionMarkerFromAttemptError can extract it back out', () => {
    const err = completionSmsDefiniteRejectionError('Twilio refused the message', '2026-09-17T12:00:00.000Z');
    expect(err.message).toBe('[completion_sms_definite_rejection marker=2026-09-17T12:00:00.000Z] Twilio refused the message');
    expect(definiteRejectionMarkerFromAttemptError(err.message)).toBe('2026-09-17T12:00:00.000Z');
  });

  test('completionSmsDefiniteRejectionError falls back to "missing" when no marker is available', () => {
    const err = completionSmsDefiniteRejectionError('Twilio refused the message', null);
    expect(err.message).toContain('marker=missing');
  });

  test('definiteRejectionMarkerFromAttemptError returns null for any error not carrying this marker', () => {
    expect(definiteRejectionMarkerFromAttemptError('plain failure')).toBeNull();
    expect(definiteRejectionMarkerFromAttemptError(undefined)).toBeNull();
    expect(definiteRejectionMarkerFromAttemptError('[completion_sms_definite_rejection marker=abc without a closing bracket')).toBeNull();
  });
});

describe('quiet-hours completion SMS deferral clears the pre-send uncertainty marker (commit 1c882ef6df)', () => {
  // The pre-send completionSmsDeliveryUnverifiedAt marker is stamped just
  // before the provider handoff (see the classifiers above) so a thrown
  // uncertain outcome is never mistaken for a definite one. A QUIET_HOURS_HOLD
  // response is a DEFINITE non-delivery whose obligation moves to the queued
  // replay — but terminalDeferredCompletionSend's own write (services/
  // dispatch-completion-deferred.js) only ever sets completionSmsStatus,
  // completionSmsError and completionSmsFailedAt; it merges into
  // structured_notes and never touches completionSmsDeliveryUnverifiedAt.
  // A pre-send marker left in place by the deferral write would therefore
  // survive a terminal replay failure untouched and, per the
  // completionSmsAlreadyHandled guard beside completionSmsMarkerWasDefinitely-
  // Rejected, block every later completion retry despite the definite
  // non-delivery the terminal failure just recorded. This function is ~13k
  // lines deep with no functional harness reaching this exact branch
  // (confirmed: no test in this repo drives completeScheduledService's own
  // completion-SMS QUIET_HOURS_HOLD deferral to a real sendCustomerMessage
  // call), so the fix is pinned structurally, matching this repo's own
  // "source contracts" convention (tests/invoice-issued-closeout-completion-
  // postgres.test.js) for exactly this situation.
  test('the deferredDelta written with the queue insertion clears completionSmsDeliveryUnverifiedAt', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    // The SAME object also carries the marker clear inside the atomic
    // db.transaction that inserts the dispatch_completion_deferred queue
    // row and merges these exact keys into structured_notes — so this one
    // object literal IS the fix: reverting the added key desyncs the
    // written notes from the queue row that now owns delivery.
    expect(source).toMatch(
      /const deferredDelta = \{\s*\n\s*completionSmsStatus: 'deferred',\s*\n\s*completionSmsDeferredTo: smsResult\.nextAllowedAt,\s*\n(?:\s*\/\/[^\n]*\n)*\s*completionSmsDeliveryUnverifiedAt: null,\s*\n\s*\};/,
    );
    // Confirms the SAME object (not a stray copy) is what actually reaches
    // structured_notes, atomically with the queue insert.
    const deferredDeltaAt = source.indexOf("const deferredDelta = {");
    const txAt = source.indexOf('await db.transaction(async (trx) => {', deferredDeltaAt);
    const mergeAt = source.indexOf('JSON.stringify(deferredDelta)', txAt);
    expect(deferredDeltaAt).toBeGreaterThan(-1);
    expect(txAt).toBeGreaterThan(deferredDeltaAt);
    expect(mergeAt).toBeGreaterThan(txAt);
  });

  // The scheduled-SMS replay rebuilds appointmentId only from
  // metadata.scheduled_service_id. Without it a held completion text's App
  // push has no visit to resolve, and opens Documents instead of the report.
  test('the deferred completion row carries the visit id the replay turns into appointmentId', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    const entryAt = source.indexOf("entry_point: 'dispatch_completion_deferred'");
    const blockCodeAt = source.indexOf('original_block_code: smsResult.code', entryAt);
    expect(entryAt).toBeGreaterThan(-1);
    expect(blockCodeAt).toBeGreaterThan(entryAt);
    expect(source.slice(entryAt, blockCodeAt)).toMatch(/scheduled_service_id: svc\.id,/);
    const scheduler = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
    expect(scheduler).toMatch(/claimMeta\.scheduled_service_id \? \{ appointmentId: claimMeta\.scheduled_service_id \}/);
  });
});

describe('payment-failed decline notice claim acquisition (#4131 slice 5, deferred by #4632 r2 P2)', () => {
  // Same "source contract" convention as the quiet-hours deferral test above
  // (invoice-issued-closeout-completion-postgres.test.js's own precedent,
  // cited there): no existing harness in this repo drives
  // completeScheduledService's own autopay-decline branch to a real
  // sendCustomerMessage call (it needs a declined saved-card charge inside a
  // full packet/visit completion — the nearest fixture,
  // visit-completion-packets-postgres.test.js's enableFixtureAutopay, tests
  // the retention/collection lane, not this notice). Pinned structurally: the
  // notice must acquire the shared invoice send claim before it can send,
  // must wrap the provider call with throwIfDeliveryUnverified (an uncertain
  // outcome must escape to the outer catch WITHOUT restoring the claim), and
  // must give the claim back — checking restoreSendClaim's own boolean —
  // on every outcome that resolves without it (deferred / not-sent / no
  // body) before the delivered branch finalizes through markDeliverySent.
  const fs = require('fs');
  const path = require('path');
  const source = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
  // Anchored on the unique `const DeclineNoticeInvoiceService = require(...)`
  // line (Codex pre-push P1, round 1 — a prior anchor, "&& !isBackfillCompletion) {",
  // was not unique: it also matches an unrelated packetDurationAllocation
  // guard earlier in this file, silently widening noticeBlock to cover
  // thousands of unrelated lines in between — every assertion below still
  // happened to find its target inside that oversized slice, so it never
  // surfaced as a failure, but the block was not scoped the way its own
  // comments claimed).
  const noticeStart = source.indexOf('const DeclineNoticeInvoiceService = require(');
  const noticeEnd = source.indexOf('// Report EMAIL enqueue', noticeStart);
  const noticeBlock = noticeStart > -1 && noticeEnd > noticeStart ? source.slice(noticeStart, noticeEnd) : '';

  test('the notice block is found exactly once, precisely scoped (not a substring match on an unrelated guard elsewhere in the file)', () => {
    expect(noticeStart).toBeGreaterThan(-1);
    expect(noticeEnd).toBeGreaterThan(noticeStart);
    // A precise scope is materially smaller than the file itself — guards
    // against the anchor silently widening again the way the old one did.
    expect(noticeEnd - noticeStart).toBeLessThan(20000);
    expect((source.match(/const DeclineNoticeInvoiceService = require\(/g) || []).length).toBe(1);
  });

  test('claims the shared invoice send claim before rendering or sending the notice', () => {
    const claimAt = noticeBlock.indexOf('.claimInvoiceForSend(invoice.id)');
    const sendAt = noticeBlock.indexOf('await sendCustomerMessage({');
    expect(claimAt).toBeGreaterThan(-1);
    expect(sendAt).toBeGreaterThan(claimAt);
  });

  test('a claim refusal is caught and logged rather than thrown out of the completion', () => {
    expect(noticeBlock).toMatch(/let declineSendClaim = null;\s*\n\s*try \{\s*\n\s*declineSendClaim = await \w+\.claimInvoiceForSend\(invoice\.id\);\s*\n\s*\} catch \(claimErr\) \{/);
  });

  test('the send itself is wrapped with throwIfDeliveryUnverified', () => {
    expect(noticeBlock).toMatch(/const failResult = throwIfDeliveryUnverified\(await sendCustomerMessage\(\{/);
  });

  test('the decline notice threads the rendered template key (payment_failed) into the send metadata', () => {
    expect(noticeBlock).toMatch(/templateKey: 'payment_failed'/);
  });

  test('the completion SMS threads sentSmsType — whichever of the report/invoice/paid/prepaid/service_complete rungs actually rendered — as templateKey', () => {
    expect(source).toMatch(/const smsMetadata = \{ original_message_type: sentSmsType,.*templateKey: sentSmsType \};/);
  });

  test('restoreSendClaim is called through ONE shared, checked helper — never an unchecked bare await (Codex pre-push P1, round 1 of the owner\'s audit)', () => {
    // restoreSendClaim catches its own DB errors and resolves false rather
    // than throwing — an unchecked await would silently treat a transient
    // restore failure as a release, leaving the invoice 'sending' until
    // stale-claim recovery parks it, blocking an ordinary resend with no
    // signal. One shared helper used at every call site closes that gap in
    // one place instead of repeating (and risking missing) the check four
    // times.
    expect(noticeBlock).toMatch(/const restoreDeclineSendClaim = async \(\) => \{/);
    const helperAt = noticeBlock.indexOf('const restoreDeclineSendClaim = async () => {');
    const helperBody = noticeBlock.slice(helperAt, helperAt + 2200);
    expect(helperBody).toMatch(/const restored = await DeclineNoticeInvoiceService\.restoreSendClaim\(/);
    expect(helperBody).toMatch(/if \(restored\) return true;/);
    // No OTHER (bare, unchecked) call to restoreSendClaim anywhere else in
    // the notice block — every call site goes through the checked helper.
    const bareRestoreCalls = (noticeBlock.match(/DeclineNoticeInvoiceService\.restoreSendClaim\(/g) || []).length;
    expect(bareRestoreCalls).toBe(1); // only inside the helper itself
  });

  test('a false restore attempts a second-chance DIRECT release before falling back to stale-claim recovery — never just logged and left (Codex pre-push P1, round 2)', () => {
    // Round 1's own fix (the shared helper above) checked the boolean but
    // only logged on failure — every caller still kept completing the
    // visit with the invoice left \'sending\' until the 10-minute
    // stale-claim sweep parked it, blocking an ordinary resend in the
    // meantime. The decline notice\'s own consumedQueuedSendRows is ALWAYS
    // [] (this caller never adopts a queued row), so restoreSendClaim\'s
    // real work for it is exactly one status-flip UPDATE wrapped in a
    // transaction this caller never needed — a bare retry of that SAME
    // update, outside the failed transaction, is the second-chance path.
    const helperAt = noticeBlock.indexOf('const restoreDeclineSendClaim = async () => {');
    expect(helperAt).toBeGreaterThan(-1);
    const helperBody = noticeBlock.slice(helperAt, helperAt + 2200);
    expect(helperBody).toMatch(
      /secondChance = await db\('invoices'\)\s*\n\s*\.where\(\{ id: invoice\.id, status: 'sending', send_claim_token: declineSendClaim\.invoice\.send_claim_token \}\)\s*\n\s*\.update\(\{ status: declineSendClaim\.previousStatus, send_claim_token: null, updated_at: new Date\(\) \}\);/,
    );
    // The second attempt is a bare UPDATE, not routed back through
    // restoreSendClaim itself (which just failed) or through the checked
    // helper recursively.
    const secondChanceRegion = helperBody.slice(helperBody.indexOf('let secondChance'));
    expect(secondChanceRegion).not.toMatch(/restoreDeclineSendClaim\(\)/);
    expect(secondChanceRegion).not.toMatch(/DeclineNoticeInvoiceService\.restoreSendClaim\(/);
    // Still checked — a failed second attempt logs rather than silently
    // proceeding, and the helper reports its final true/false honestly.
    expect(helperBody).toMatch(/if \(!secondChance\) \{/);
    expect(helperBody).toMatch(/return !!secondChance;/);
  });

  test('every resolved outcome that does NOT finalize (deferred, not-sent, no renderable body) gives the claim back through the checked helper', () => {
    const callSites = (noticeBlock.match(/await restoreDeclineSendClaim\(\);/g) || []).length;
    // Deferred, not-sent, and no-renderable-body (an empty/disabled
    // template) each restore the claim outright via the shared helper —
    // none of them go on to deliver anything. The outer-catch call is a
    // fourth, conditional use of the SAME helper, checked in its own test
    // below.
    expect(callSites).toBe(4);
  });

  test('the delivered branch does NOT restore-then-finalize as two steps — it passes its own claim token into markDeliverySent so the finalize and the claim release are ONE atomic UPDATE (Codex pre-push P1)', () => {
    const deliveredAt = noticeBlock.indexOf('// The notice DELIVERED the pay link');
    expect(deliveredAt).toBeGreaterThan(-1);
    const restoreBetween = noticeBlock.indexOf('restoreDeclineSendClaim()', deliveredAt);
    const markDeliveredAt = noticeBlock.indexOf('.markDeliverySent(invoice.id', deliveredAt);
    expect(markDeliveredAt).toBeGreaterThan(deliveredAt);
    // No restore call between the DELIVERED comment and its own
    // markDeliverySent call — a separate restore-then-finalize would
    // expose an unclaimed row in the gap for a concurrent sender to grab.
    expect(restoreBetween === -1 || restoreBetween > markDeliveredAt).toBe(true);
    expect(noticeBlock.slice(deliveredAt, markDeliveredAt + 400)).toMatch(
      /claimToken: declineSendClaim\.invoice\.send_claim_token/,
    );
  });

  test('a replayed decline bell finalizes with its original time and no fresh invoice activity', () => {
    expect(noticeBlock).toMatch(/noticeLegs = \(failResult\.channelResults \|\| failResult\.deduped === true\)\s*&& require\('\.\/messaging\/billing-prior-delivery'\)\.settledLegTimes\(failResult\)/);
    expect(noticeBlock).toMatch(/noticeSentAt = failResult\.deduped \? noticeLegs\?\.eventAt : new Date\(\)/);
    expect(noticeBlock).toMatch(/paymentFailedNoticeSentAt =\s*noticeSentAt\?\.toISOString\(\) \|\| recordStructuredNotes\.paymentFailedNoticeSentAt/);
    expect(noticeBlock).toMatch(/sms: noticeLegs \? noticeLegs\.smsAccepted : true,\s*email: noticeLegs\?\.emailAccepted \|\| false/);
    expect(noticeBlock).toMatch(/claimToken: declineSendClaim\.invoice\.send_claim_token,\s*deduped: failResult\.deduped === true,\s*eventVisibleAt: noticeSentAt,\s*smsEventVisibleAt: noticeLegs\?\.smsAccepted && !noticeLegs\.freshSms \? noticeLegs\.smsAt : undefined,\s*emailEventVisibleAt: noticeLegs\?\.emailAccepted && !noticeLegs\.freshEmail \? noticeLegs\.emailAt : undefined/);
  });

  test('markDeliverySent itself requires and releases a passed claimToken atomically, in ONE merged decision, and never finalizes a row it does not own', () => {
    const invoiceSource = fs.readFileSync(path.join(__dirname, '../services/invoice.js'), 'utf8');
    const fnAt = invoiceSource.indexOf('async markDeliverySent(');
    expect(fnAt).toBeGreaterThan(-1);
    const fnBody = invoiceSource.slice(fnAt, fnAt + 5000);
    // Codex pre-push P1 (round 1, complexity simplification): the early
    // claimToken-mismatch pre-check was removed as genuinely redundant —
    // the finalize UPDATE's own token predicate plus the post-update fresh
    // re-read below give the identical correctness guarantee with one
    // fewer decision point.
    expect(fnBody).not.toMatch(/if \(claimToken && invoice\.send_claim_token !== claimToken\) return invoice;/);
    // The require-and-release pair is ONE merged `if`, not two separate
    // ones.
    expect(fnBody).toMatch(/if \(claimToken\) \{\s*\n\s*finalizeQuery\.where\(\{ send_claim_token: claimToken \}\);\s*\n\s*updates\.send_claim_token = null;\s*\n\s*\}/);
    // The post-update fresh re-read on a lost race is still there — this
    // is the one piece that stays load-bearing (a claimed caller must
    // never report a delivery it did not actually perform).
    expect(fnBody).toMatch(/if \(claimToken && !updated\) return db\("invoices"\)\.where\(\{ id: invoiceId \}\)\.first\(\);/);
  });

  test('a throw reaching the outer catch restores the claim ONLY when it is neither uncertain NOR provider-accepted, via ONE direct deliveryOutcome read (Codex pre-push P1, rounds 2 and 3)', () => {
    // Round 2: the messaging layer attaches providerOutcome to EVERY
    // exception it raises, including a DEFINITE rejection (deliveryOutcome:
    // 'not_sent') — checking mere presence (the round-1 shape) wrongly
    // retained those claims too.
    // Round 3: "not uncertain" alone is still not "safe to restore" — an
    // ACCEPTED delivery whose throw came from post-acceptance bookkeeping
    // (e.g. the audit-row insert) is ALSO not 'uncertain', so it must be
    // excluded too, or a customer who already has the pay link gets it
    // re-texted by the next retry.
    // Complexity simplification (this round): the messaging layer's own
    // three-state deliveryOutcome contract ('accepted' / 'not_sent' /
    // 'uncertain' — mutually exclusive, see services/messaging/send-
    // customer-message.js) collapses both checks into ONE direct read
    // instead of two derived booleans joined by &&.
    const catchAt = noticeBlock.lastIndexOf('} catch (failErr) {');
    expect(catchAt).toBeGreaterThan(-1);
    const catchBody = noticeBlock.slice(catchAt, catchAt + 2200);
    expect(catchBody).toMatch(/const outcome = failErr\?\.providerOutcome\?\.deliveryOutcome;/);
    expect(catchBody).toMatch(/if \(declineSendClaim && \(!outcome \|\| outcome === 'not_sent'\)\) \{/);
    expect(catchBody).not.toMatch(/providerAccepted/);
    expect(catchBody).not.toMatch(/deliveryUnverifiedProviderOutcome\(failErr\)/);
    expect(catchBody).toMatch(/restoreDeclineSendClaim\(\)/);
  });
});

test('the autopay decline notice persists every shared replay hold, including a mid-send preference change', () => {
  // No functional harness reaches this branch; pin that it uses the shared
  // hold set rather than a copied list that would drop new hold codes.
  const source = require('fs').readFileSync(require.resolve('../services/complete-scheduled-service'), 'utf8');
  expect(source).toMatch(/!failResult\.sent && !heldAtBoundary && require\('\.\/messaging\/billing-channel-routing'\)\.REPLAY_HOLD_CODES\.includes\(failResult\.code\) && failResult\.deferred && failResult\.nextAllowedAt/);
  expect(require('../services/messaging/billing-channel-routing').REPLAY_HOLD_CODES).toContain('BILLING_PREFERENCES_CHANGED');
});

describe('unverified chemical add-on billing hold (P0-1)', () => {
  const { shouldAutoInvoiceCompletion } = require('../services/complete-scheduled-service');

  test('shouldAutoInvoiceCompletion returns false when unrecordedChemicalAddOnHold is true', () => {
    const base = {
      isBackfillCompletion: false,
      isIncompleteVisit: false,
      alreadyPaid: false,
      prepaidCovered: false,
      autopayCoversVisit: false,
      preMintedInvoice: null,
      existingCompletionInvoice: null,
      terminalInvoiceOnVisit: false,
      unmintedSetupFeeHold: false,
      createInvoiceOnComplete: true,
      waveguardTier: null,
      explicitMembership: false,
      hasVisitPrice: true,
      invoiceAmount: 125,
      visitPerformed: true,
    };
    expect(shouldAutoInvoiceCompletion({ ...base, unrecordedChemicalAddOnHold: false })).toBe(true);
    expect(shouldAutoInvoiceCompletion({ ...base, unrecordedChemicalAddOnHold: true })).toBe(false);
  });

  test('completionInvoiceGateInput wires unrecordedChemicalAddOnHold resume-safely, holds unpaid existing & pre-minted invoices BEFORE exposure, routes annual-prepay to office review, and fails closed if billing alert cannot be saved (P0-1 + P0-2 + P1-1)', () => {
    const source = require('fs').readFileSync(require.resolve('../services/complete-scheduled-service'), 'utf8');
    const handoffSource = require('fs').readFileSync(require.resolve('../services/closeout-handoff'), 'utf8');
    const holdDeclAt = source.indexOf("const addonBillingReview = await require('../services/closeout-handoff').evaluateAddOnBillingReview(");
    const existingAssignAt = source.indexOf('if (existingCompletionInvoice) {');
    const existingHoldAt = source.indexOf('if (holdExistingUnpaid && !recapReviewOnly) {', existingAssignAt);
    const existingHoldBlock = source.slice(existingHoldAt, existingHoldAt + 700);
    expect(holdDeclAt).toBeGreaterThan(-1);
    expect(source).toContain('const unrecordedChemicalAddOnHold = addonBillingReview.hold;');
    expect(existingAssignAt).toBeGreaterThan(holdDeclAt);
    expect(existingHoldAt).toBeGreaterThan(existingAssignAt);
    expect(existingHoldBlock).toContain('invoice = null;');
    expect(existingHoldBlock).toContain('payUrl = null;');
    expect(existingHoldBlock).toContain('invoiceCreated = false;');

    expect(handoffSource).toContain('dedupeKey: `unrecorded_chemical_addon_billing:${svc.id}`');
    expect(source).toContain("code: 'chemical_addon_billing_alert_failed'");
    // The hold also covers a treatment add-on not done or not confirmed, so its 503 text never blames a chemical one.
    expect(source).not.toMatch(/chemical add-on billing (?:hold|review alert) could not be saved/);
    expect(source).toContain('if (unpaidPreMintedOnChemicalHold) {');
    const preMintAt = source.indexOf('} else if (preMintedInvoice) {');
    const holdAt = source.indexOf('if (unpaidPreMintedOnChemicalHold) {', preMintAt);
    const creditAt = source.indexOf('applyPrepaidCreditToInvoice(preMintedInvoice)', preMintAt);
    expect(preMintAt).toBeGreaterThan(-1);
    expect(holdAt).toBeGreaterThan(preMintAt);
    expect(creditAt).toBeGreaterThan(holdAt);

    // Annual-prepay covered visits pass unrecordedChemicalAddOnHold + heldExistingInvoice into reconcileCoveredVisitInvoice.
    const coveredCallAt = source.indexOf('const covered = await reconcileCoveredVisitInvoice({');
    expect(coveredCallAt).toBeGreaterThan(-1);
    const coveredCallSlice = source.slice(coveredCallAt, coveredCallAt + 500);
    expect(coveredCallSlice).toContain('unrecordedChemicalAddOnHold');
    expect(coveredCallSlice).toContain('heldExistingInvoice');

    const annualSource = require('fs').readFileSync(require.resolve('../services/annual-prepay-addon-billing'), 'utf8');
    expect(annualSource).toContain('if (this.ctx.unrecordedChemicalAddOnHold) {');
    const billFnAt = annualSource.indexOf('async bill() {');
    const chemHoldInBillAt = annualSource.indexOf('if (this.ctx.unrecordedChemicalAddOnHold) {', billFnAt);
    const mintCallAt = annualSource.indexOf('await this.mint(read);', billFnAt);
    expect(chemHoldInBillAt).toBeGreaterThan(billFnAt);
    expect(mintCallAt).toBeGreaterThan(chemHoldInBillAt);

    // Tree & Shrub photo gate preserves retry throws on actual upload failures, warns without rollback when 0 failed.
    const tsPhotoAt = source.indexOf('if (treeShrubPhotoGateRequired && uniqueCompletionPhotosUploaded < TREE_SHRUB_MIN_CLOSEOUT_PHOTOS) {');
    expect(tsPhotoAt).toBeGreaterThan(-1);
    expect(source.slice(tsPhotoAt, tsPhotoAt + 400)).toContain('if (completionPhotoUploadResult.failed > 0) {');
  });

  test('grouped visit packet billing sends unrecorded chemical add-on members to office review instead of minting or adopting (P0-3)', async () => {
    const { _test } = require('../services/visit-completion-invoice');
    const member = {
      id: 'svc-addon-1',
      record_status: 'completed',
      record_notes: {
        lawnWarningFindings: [{
          code: 'area_addon_application_required',
          limitType: 'area_addon_application_required',
          productName: 'area_addon_bed_pre_emergent',
          message: 'No product recorded',
        }],
      },
    };
    expect(_test.memberHasUnrecordedChemicalAddOn(member)).toBe(true);
    const eligibility = await _test.memberBillingEligibility(member, { id: 'cust-1' }, {});
    expect(eligibility).toEqual({
      state: 'office_required',
      reason: 'unrecorded_chemical_addon',
      serviceId: 'svc-addon-1',
      invoiceId: null,
    });
  });

  test('Bermuda pair, area, and limit warnings have distinct codes, limitTypes, accurate copy, and distinct dedupe keys (P1-4)', () => {
    const {
      bermudaStepFinding,
      bermudaPairFinding,
      bermudaAreaFinding,
      limitFindingDedupeKey,
    } = require('../services/complete-scheduled-service');
    const pair = bermudaPairFinding('Recognition and Fusilade II go on together.');
    const area = bermudaAreaFinding('Enter treated square feet.');
    const limit = bermudaStepFinding('3 steps in 12 months exceeded.');

    expect(pair.limitType).toBe('bermuda_pair_missing');
    expect(pair.code).toBe('bermuda_pair_warning');
    expect(pair.message).not.toMatch(/past its limit/i);

    expect(area.limitType).toBe('bermuda_area_missing');
    expect(area.code).toBe('bermuda_area_warning');
    expect(area.message).not.toMatch(/past its limit/i);

    expect(limit.limitType).toBe('bermuda_step_limit');
    expect(limit.code).toBe('application_limit_exceeded');

    const record = { id: 'rec-bermuda-1' };
    const keys = new Set([
      limitFindingDedupeKey(record, pair),
      limitFindingDedupeKey(record, area),
      limitFindingDedupeKey(record, limit),
    ]);
    expect(keys.size).toBe(3);
  });

  test('P0-2 + P1-4: chemical add-on hold persists on published invoices, blocks reminders/collection, and still alerts on prepaid backfills', async () => {
    const invoiceHelpers = require('../services/invoice-helpers');
    const heldInv = {
      id: 'inv-chem-1',
      status: 'sent',
      total: 125,
      payer_id: null,
      scheduled_send_error: invoiceHelpers.chemicalAddonHoldStamp('svc-123'),
    };
    expect(invoiceHelpers.invoiceHeldForChemicalReview(heldInv)).toBe(true);
    expect(invoiceHelpers.isCollectibleOwnInvoice(heldInv)).toBe(false);
    expect(() => invoiceHelpers.assertInvoiceCollectible(heldInv)).toThrow(/chemical area add-on/i);

    const mockDbForDispatch = jest.fn(() => ({
      where: () => ({ first: async () => heldInv }),
    }));
    const dispatchCheck = await invoiceHelpers.selfPayAtDispatch('inv-chem-1', mockDbForDispatch)();
    expect(dispatchCheck).toMatchObject({ ok: false, code: 'INVOICE_CHEMICAL_ADDON_HOLD' });

    // P1-4: out-of-band prepaid backfill would mint without chemical hold, so counterfactual alerts office.
    const backfillPrepaid = {
      isBackfillCompletion: true,
      annualPrepayCovered: false,
      prepaidCovered: true,
      alreadyPaid: false,
      autopayCoversVisit: false,
      preMintedInvoice: null,
      existingCompletionInvoice: null,
      terminalInvoiceOnVisit: false,
      unmintedSetupFeeHold: false,
      createInvoiceOnComplete: true,
      hasVisitPrice: true,
      invoiceAmount: 125,
      visitPerformed: true,
    };
    expect(shouldAutoInvoiceCompletion({ ...backfillPrepaid, unrecordedChemicalAddOnHold: false })).toBe(true);
    expect(shouldAutoInvoiceCompletion({ ...backfillPrepaid, unrecordedChemicalAddOnHold: true })).toBe(false);

    const source = require('fs').readFileSync(require.resolve('../services/complete-scheduled-service'), 'utf8');
    expect(source).toContain('scheduled_send_at: null');
    expect(source).toContain('scheduled_send_error: chemicalAddonHoldStamp(serviceId)');
    expect(source).toContain("where({ invoice_id: heldInv.id, status: 'active' })");
    expect(source).toContain('if (Number(stamped) > 0)');
    // P0-1 & P0-2 (r7) + P1 (GitHub r2): locks all unpaid visit invoices on both standalone and grouped packet closeouts and neutralizes/reconciles open PaymentIntents.
    expect(source).toContain("orderBy('id', 'asc')");
    expect(source).toContain('if (unrecordedChemicalAddOnHold && !recapReviewOnly) {');
    expect(source).toContain('guardOpenPaymentIntentForPrepaid(heldInv)');
    expect(source).toContain('StripeService.confirmInvoicePayment(heldInv.id, heldInv.stripe_payment_intent_id, {');
    expect(source).toContain('allowChemicalReviewReconcile: true');
    // P2 (GitHub r2): resolved area add-on rows are exempt from transactional 400 area_sqft_required so warn-never-block holds end to end.
    expect(source).toContain('const isAddOnRow = Boolean(ctx.addOnTags?.get?.(areaAddOnGovernedRate.productRowKey(p)));');
    expect(source).toContain('if (!isAddOnRow && requiresSqftForReportApplication(');
    // P1 (GitHub r2): grouped packet records phase stamps existing unpaid member invoices and pauses active reminders.
    const { _test: packetBillingTest } = require('../services/visit-completion-invoice');
    const invoiceUpdates = [];
    const seqUpdates = [];
    const packetTrx = jest.fn((table) => {
      if (table === 'invoices') {
        const q = {
          where: jest.fn(() => q),
          whereNotIn: jest.fn(() => q),
          orderBy: jest.fn(() => q),
          forUpdate: jest.fn(() => q),
          noWait: jest.fn(() => q),
          select: jest.fn(async () => [
            { id: 'inv-self-1', status: 'sent', stripe_payment_intent_id: 'pi_open_1', scheduled_send_error: null },
            { id: 'inv-payer-1', status: 'sent', stripe_payment_intent_id: null, scheduled_send_error: 'payer_billed:payer-1' },
          ]),
          update: jest.fn(async (patch) => { invoiceUpdates.push(patch); return 1; }),
        };
        return q;
      }
      if (table === 'invoice_followup_sequences') {
        const q = {
          where: jest.fn(() => q),
          update: jest.fn(async (patch) => { seqUpdates.push(patch); return 1; }),
        };
        return q;
      }
      throw new Error(`unexpected table ${table}`);
    });
    const heldPacketIds = await packetBillingTest.holdUnrecordedChemicalAddOnMemberInvoices(packetTrx, [{
      id: 'svc-grouped-1',
      record_id: 'rec-grouped-1',
      record_status: 'completed',
      record_notes: { lawnWarningFindings: [{ code: 'area_addon_application_required', limitType: 'area_addon_application_required' }] },
    }]);
    expect(heldPacketIds).toEqual(['inv-self-1']);
    expect(invoiceUpdates).toHaveLength(1);
    expect(invoiceUpdates[0]).toMatchObject({
      scheduled_send_at: null,
      scheduled_send_error: 'chemical_addon_review:svc-grouped-1',
    });
    expect(seqUpdates).toHaveLength(1);
    expect(seqUpdates[0]).toMatchObject({ status: 'paused', paused_reason: 'unrecorded_chemical_addon_review' });
    // P0-1 (r7): /confirm route refuses held invoices too.
    const payV2Src = require('fs').readFileSync(require.resolve('../routes/pay-v2'), 'utf8');
    expect(payV2Src).toContain('if (invoiceHeldForChemicalReview(invoice))');
    // P1-1 (r7): releasing a chemical hold resumes ONLY chemical-review paused follow-up sequences.
    const followupsSrc = require('fs').readFileSync(require.resolve('../services/invoice-followups'), 'utf8');
    expect(followupsSrc).toContain('function isChemicalReviewPause(existing)');
    expect(followupsSrc).toContain('function rearmSourceFor(existing)');
    expect(followupsSrc).toContain('const chemicalPause = isChemicalReviewPause(existing);');
    // P1-2: add-on warning logs must never interpolate caller-supplied product text.
    expect(source).not.toContain('add-on actuals warning for ${svc.id}: ${addOnErr.message}');
    expect(source).not.toContain('chemical add-on warning for ${svc.id}: ${item.message}');
    // P0-1: delivery finalization preserves chemical_addon_review:% stamps stamped mid-send.
    const rawMock = { raw: jest.fn((sql) => sql) };
    const preserveSql = invoiceHelpers.preserveWithdrawalStamp(rawMock);
    expect(preserveSql).toContain("scheduled_send_error LIKE 'payer_billed:%'");
    expect(preserveSql).toContain("scheduled_send_error LIKE 'chemical_addon_review:%'");
    // P1-1: explicit office override pins and atomically clears the reviewed chemical hold in claimInvoiceForSend.
    const invoiceSrc = require('fs').readFileSync(require.resolve('../services/invoice'), 'utf8');
    expect(invoiceSrc).toContain('isReleasingChemicalReviewHold(current, overridesReviewHold)');
    expect(invoiceSrc).toContain('flip.where({ scheduled_send_error: current.scheduled_send_error })');
    const holdAppliesAt = source.indexOf('const chemicalAddOnBillingHoldApplies =');
    expect(source.slice(holdAppliesAt, holdAppliesAt + 350)).not.toContain('!prepaidCovered &&');
  });
});
