const { multiServiceSeparateVisitsMode } = require('../config/feature-gates');
const {
  isLiveTreatmentCatalogRow,
  isSplittableTreatmentAddon,
  allocateLargestRemainder,
  allocateSplitBookingCents,
  planMultiServiceBookingSplit,
  applySplitBookingPrimary,
  applySplitBookingPrimaryIfActive,
  insertSplitBookingSiblingsInTx,
  writeAddonsOrSplitSiblingsInTx,
  registerSplitReminders,
  splitAppointmentsResponseField,
  hasSameSlotSplitSibling,
} = require('../services/multi-service-booking-split');

describe('multi-service-booking-split (Same-Driveway PR 2)', () => {
  describe('GATE_MULTI_SERVICE_SEPARATE_VISITS strict raw 3-state gate', () => {
    it('accepts only exact raw shadow or true; rejects uppercase, padded, and non-exact values', () => {
      expect(multiServiceSeparateVisitsMode({})).toBe('off');
      expect(multiServiceSeparateVisitsMode({ GATE_MULTI_SERVICE_SEPARATE_VISITS: 'false' })).toBe('off');
      expect(multiServiceSeparateVisitsMode({ GATE_MULTI_SERVICE_SEPARATE_VISITS: '1' })).toBe('off');
      expect(multiServiceSeparateVisitsMode({ GATE_MULTI_SERVICE_SEPARATE_VISITS: 'TRUE' })).toBe('off');
      expect(multiServiceSeparateVisitsMode({ GATE_MULTI_SERVICE_SEPARATE_VISITS: ' true ' })).toBe('off');
      expect(multiServiceSeparateVisitsMode({ GATE_MULTI_SERVICE_SEPARATE_VISITS: 'SHADOW' })).toBe('off');
      expect(multiServiceSeparateVisitsMode({ GATE_MULTI_SERVICE_SEPARATE_VISITS: 'shadow' })).toBe('shadow');
      expect(multiServiceSeparateVisitsMode({ GATE_MULTI_SERVICE_SEPARATE_VISITS: 'true' })).toBe('true');
    });
  });

  describe('positive treatment catalog eligibility', () => {
    it('requires active positive-duration full-treatment rows and excludes inspections, placeholders, guarantees, bonds, area_addon_*, refills, re-services, and packages', () => {
      const liveBee = { id: 's2', service_key: 'bee_wasp_removal', name: 'Bee / Wasp Removal', default_duration_minutes: 60, is_active: true, is_archived: false };
      const rodentGuarantee = { id: 's3', service_key: 'rodent_guarantee', name: 'Rodent Guarantee', default_duration_minutes: 0, is_active: true, is_archived: false };
      const rodentInspection = { id: 's4', service_key: 'rodent_inspection', name: 'Rodent Inspection', default_duration_minutes: 45, is_active: true, is_archived: false };
      const placeholderAppt = { id: 's5', service_key: 'general_appointment', name: 'Waves Pest Control Appointment', default_duration_minutes: 60, is_active: true, is_archived: false };
      expect(isLiveTreatmentCatalogRow(liveBee)).toBe(true);
      expect(isLiveTreatmentCatalogRow(liveBee, { completionMode: 'service_report', category: 'pest', createsServiceRecord: true })).toBe(true);
      expect(isLiveTreatmentCatalogRow(liveBee, { completionMode: 'special_project', projectBacked: true })).toBe(false);
      expect(isLiveTreatmentCatalogRow(liveBee, { completionMode: 'service_report', category: 'inspection' })).toBe(false);
      expect(isLiveTreatmentCatalogRow(rodentGuarantee)).toBe(false);
      expect(isLiveTreatmentCatalogRow(rodentInspection)).toBe(false);
      expect(isLiveTreatmentCatalogRow(placeholderAppt)).toBe(false);
      expect(isLiveTreatmentCatalogRow({ ...liveBee, default_duration_minutes: 0 })).toBe(false);
      expect(isLiveTreatmentCatalogRow({ ...liveBee, is_active: false })).toBe(false);

      expect(isSplittableTreatmentAddon({ serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal' }, liveBee)).toBe(true);
      expect(isSplittableTreatmentAddon({ serviceKey: 'mosquito_treatment', serviceName: 'WaveGuard Mosquito Treatment' }, { id: 'sm', service_key: 'mosquito_treatment', name: 'WaveGuard Mosquito Treatment', default_duration_minutes: 45, is_active: true, is_archived: false })).toBe(true);
      expect(isSplittableTreatmentAddon({ serviceKey: 'rodent_inspection', serviceName: 'Rodent Inspection' }, rodentInspection)).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'general_appointment', serviceName: 'Waves Pest Control Appointment' }, placeholderAppt)).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'rodent_guarantee', serviceName: 'Rodent Guarantee' }, rodentGuarantee)).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'unknown_item', serviceName: 'Unknown' }, null)).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'termite_bond', serviceName: 'Termite Bond' })).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'waveguard_membership', serviceName: 'WaveGuard Membership' })).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'area_addon_fire_ant', serviceName: 'Fire Ant Spot Treatment' })).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'wdo_inspection', serviceName: 'WDO Inspection' })).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'mosquito_misting_refill', serviceName: 'Misting System Refill' })).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'cockroach_control', serviceName: 'Cockroach Control' })).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'flea_tick', serviceName: 'Flea & Tick Treatment' })).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'pest_re_service', serviceName: 'Pest Re-Service' }, { id: 'sr1', service_key: 'pest_re_service', name: 'Pest Re-Service', default_duration_minutes: 45, is_active: true, is_archived: false })).toBe(false);
      expect(isSplittableTreatmentAddon({ serviceKey: 'lawn_re_service', serviceName: 'Lawn Re-Service' })).toBe(false);
    });
  });

  describe('cent-exact allocation, duration preservation, and shadow safety', () => {
    it('eliminates 1-cent percent discount drift ($99.95 + $149.95 at 10% off = $24.99 exact, $224.91 total)', () => {
      expect(allocateLargestRemainder(2499, [9995, 14995])).toEqual([1000, 1499]);
      const plan = allocateSplitBookingCents({
        bookedDurationMinutes: 120,
        primaryCatalog: { default_duration_minutes: 60 },
        catalogById: new Map([['cat-2', { default_duration_minutes: 60 }]]),
        pricing: {
          finalPrice: 224.91,
          primaryBase: 99.95,
          primaryNet: 99.95,
          primaryServiceKey: 'pest_general_one_time',
          addonLines: [{ serviceId: 'cat-2', serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 149.95, price: 149.95 }],
          appointmentDiscount: { discountId: 'd-10', discountName: '10% Off', discountType: 'percentage', discountAmount: 10, discountDollars: 24.99 },
        },
      });
      expect(plan.primary.estimatedPriceCents).toBe(8995);
      expect(plan.siblings[0].estimatedPriceCents).toBe(13496);
      expect(plan.primary.estimatedPriceCents + plan.siblings[0].estimatedPriceCents).toBe(22491);
      expect(plan.primary.durationMinutes).toBe(60);
      expect(plan.siblings[0].durationMinutes).toBe(60);
    });

    it('matches two-service 15% WaveGuard discount exact ($434 Termite Foam + $250 Bee/Wasp = $368.90 + $212.50 = $581.40)', () => {
      const plan = allocateSplitBookingCents({
        pricing: {
          finalPrice: 581.4,
          primaryBase: 434,
          primaryNet: 434,
          primaryServiceKey: 'termite_foam_treatment',
          addonLines: [{ serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 250, price: 250 }],
          appointmentDiscount: { discountId: 'wg-15', discountName: 'WaveGuard 15%', discountType: 'percentage', discountAmount: 15, discountDollars: 102.6 },
        },
      });
      expect(plan.primary.estimatedPriceCents).toBe(36890);
      expect(plan.siblings[0].estimatedPriceCents).toBe(21250);
    });

    it('throws MULTI_SERVICE_SPLIT_SUM_MISMATCH in live mode but never blocks shadow mode on allocation mismatch', () => {
      const mismatched = {
        customerId: 'cust-1',
        primaryServiceKey: 'pest_general_one_time',
        isRecurring: false,
        pricing: {
          finalPrice: 200.01,
          primaryBase: 100,
          primaryNet: 100,
          addonLines: [{ serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 100, price: 100, recurringPattern: 'one_time' }],
        },
      };
      expect(() => planMultiServiceBookingSplit({ ...mismatched, mode: 'true' })).toThrow(/cent parity failed/i);
      expect(planMultiServiceBookingSplit({ ...mismatched, mode: 'shadow' })).toEqual({ action: 'legacy', reason: 'shadow_allocation_error' });
    });
  });

  describe('planMultiServiceBookingSplit bail-outs and shadow mode', () => {
    const primaryCat = { id: 'cat-1', service_key: 'termite_foam_treatment', name: 'Termite Foam', default_duration_minutes: 60, is_active: true, is_archived: false };
    const sibCat = { id: 'cat-2', service_key: 'bee_wasp_removal', name: 'Bee / Wasp Removal', default_duration_minutes: 60, is_active: true, is_archived: false };
    const baseCtx = {
      mode: 'true',
      customerId: 'cust-1',
      primaryServiceKey: 'termite_foam_treatment',
      primaryCatalog: primaryCat,
      catalogById: new Map([['cat-1', primaryCat], ['cat-2', sibCat]]),
      isRecurring: false,
      memberSeriesCovered: false,
      zeroCallbackPrice: false,
      pricing: {
        finalPrice: 581.4,
        primaryBase: 434,
        primaryNet: 434,
        primaryServiceKey: 'termite_foam_treatment',
        addonLines: [{ serviceId: 'cat-2', serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 250, price: 250, recurringPattern: 'one_time' }],
        appointmentDiscount: { discountId: 'wg', discountName: 'WaveGuard 15%', discountType: 'percentage', discountAmount: 15, discountDollars: 102.6 },
      },
    };

    it('returns legacy when off, shadow when shadow, and split when true', () => {
      expect(planMultiServiceBookingSplit({ ...baseCtx, mode: 'off' })).toEqual({ action: 'legacy', reason: 'gate_off' });
      expect(planMultiServiceBookingSplit({ ...baseCtx, mode: 'shadow' }).action).toBe('shadow');
      expect(planMultiServiceBookingSplit(baseCtx).action).toBe('split');
    });

    it.each([
      ['memberSeriesCovered (avoids monthly_rate fallback on inactive autopay)', { memberSeriesCovered: true }, 'member_series_covered'],
      ['sendCardOnFileLink (keeps disclosed card-link total accurate)', { reqBody: { sendCardOnFileLink: true } }, 'card_on_file_link'],
      ['collectCardInPerson (keeps in-person card capture total accurate)', { reqBody: { collectCardInPerson: true } }, 'card_on_file_link'],
      ['missing windowStart (same-driveway tracking requires start time)', { windowStart: null }, 'missing_driveway_identity'],
      ['approvedBooking', { approvedBooking: { dates: ['2026-12-05'] } }, 'approved_booking'],
      ['manual prepaid', { prepaid: { totalAmount: 500 } }, 'manual_prepaid'],
      ['linkedEstimateId', { linkedEstimateId: 'est-1' }, 'linked_estimate'],
      ['callback', { resolvedIsCallback: true }, 'callback_or_reservice'],
      ['boosters', { boosterMonths: [5, 7] }, 'has_boosters'],
      ['WDO booking', { hasWdoLine: true }, 'wdo_booking'],
      ['package follow-up primary', { primaryServiceKey: 'cockroach_control' }, 'package_followup'],
      ['0-duration primary catalog item', { primaryCatalog: { ...primaryCat, default_duration_minutes: 0 } }, 'non_treatment_primary'],
      ['rodent_inspection primary (positive duration non-treatment)', { primaryCatalog: { id: 'cat-1', service_key: 'rodent_inspection', name: 'Rodent Inspection', default_duration_minutes: 45, is_active: true, is_archived: false } }, 'non_treatment_primary'],
      ['general_appointment placeholder primary', { primaryCatalog: { id: 'cat-1', service_key: 'general_appointment', name: 'Waves Pest Control Appointment', default_duration_minutes: 60, is_active: true, is_archived: false } }, 'non_treatment_primary'],
      ['active inspection credit', { hasActiveInspectionCredit: true }, 'active_inspection_credit'],
      ['recurring add-on', { pricing: { ...baseCtx.pricing, addonLines: [{ serviceId: 'cat-2', serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 105, price: 105, recurringPattern: 'quarterly' }] } }, 'recurring_addon_present'],
      ['null-cadence add-on on recurring booking (inherits parent cadence)', { isRecurring: true, pricing: { ...baseCtx.pricing, appointmentDiscount: null, addonLines: [{ serviceId: 'cat-2', serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 105, price: 105, recurringPattern: null }] } }, 'recurring_addon_present'],
      ['0-duration billing catalog add-on (rodent_guarantee)', { catalogById: new Map([['cat-1', primaryCat], ['cat-rg', { id: 'cat-rg', service_key: 'rodent_guarantee', name: 'Rodent Guarantee', default_duration_minutes: 0, is_active: true, is_archived: false }]]), pricing: { ...baseCtx.pricing, addonLines: [{ serviceId: 'cat-rg', serviceKey: 'rodent_guarantee', serviceName: 'Rodent Guarantee', base: 50, price: 50, recurringPattern: 'one_time' }] } }, 'non_treatment_addon_present'],
      ['rodent_inspection add-on (prevents unintended inspection-credit eligibility)', { catalogById: new Map([['cat-1', primaryCat], ['cat-ri', { id: 'cat-ri', service_key: 'rodent_inspection', name: 'Rodent Inspection', default_duration_minutes: 45, is_active: true, is_archived: false }]]), pricing: { ...baseCtx.pricing, addonLines: [{ serviceId: 'cat-ri', serviceKey: 'rodent_inspection', serviceName: 'Rodent Inspection', base: 99, price: 99, recurringPattern: 'one_time' }] } }, 'non_treatment_addon_present'],
      ['general_appointment placeholder add-on', { catalogById: new Map([['cat-1', primaryCat], ['cat-ga', { id: 'cat-ga', service_key: 'general_appointment', name: 'Waves Pest Control Appointment', default_duration_minutes: 60, is_active: true, is_archived: false }]]), pricing: { ...baseCtx.pricing, addonLines: [{ serviceId: 'cat-ga', serviceKey: 'general_appointment', serviceName: 'Waves Pest Control Appointment', base: 99, price: 99, recurringPattern: 'one_time' }] } }, 'non_treatment_addon_present'],
      ['blank-priced add-on', { pricing: { ...baseCtx.pricing, addonLines: [{ serviceId: 'cat-2', serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: null, price: null, recurringPattern: 'one_time' }] } }, 'blank_priced_addon'],
      ['$0 courtesy add-on (keeps combined so completion never charges per-application fee)', { pricing: { ...baseCtx.pricing, appointmentDiscount: null, finalPrice: 434, addonLines: [{ serviceId: 'cat-2', serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 0, price: 0, recurringPattern: 'one_time' }] } }, 'zero_priced_line'],
      ['line % discount combined with appointment discount (preserves reprice order on edit)', { pricing: { ...baseCtx.pricing, primaryDiscount: { discountId: 'ld-1', discountType: 'percentage', discountAmount: 20 } } }, 'line_pct_with_appt_discount'],
      ['addon % line discount combined with appointment discount', { pricing: { ...baseCtx.pricing, addonLines: [{ serviceId: 'cat-2', serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 250, price: 200, recurringPattern: 'one_time', discount: { discountId: 'ld-2', discountType: 'percentage', discountAmount: 20 } }] } }, 'line_pct_with_appt_discount'],
      ['re-service add-on (positive duration catalog item excluded from split)', { catalogById: new Map([['cat-1', primaryCat], ['cat-rs', { id: 'cat-rs', service_key: 'pest_re_service', name: 'Pest Re-Service', default_duration_minutes: 45, is_active: true, is_archived: false }]]), pricing: { ...baseCtx.pricing, addonLines: [{ serviceId: 'cat-rs', serviceKey: 'pest_re_service', serviceName: 'Pest Re-Service', base: 50, price: 50, recurringPattern: 'one_time' }] } }, 'non_treatment_addon_present'],
      ['booked duration too short to fit positive primary + sibling durations', { bookedDurationMinutes: 60 }, 'duration_exceeds_booked'],
    ])('bails cleanly to legacy on %s', (_label, patch, expectedReason) => {
      expect(planMultiServiceBookingSplit({ ...baseCtx, ...patch })).toEqual({ action: 'legacy', reason: expectedReason });
    });
  });

  describe('inspection credit lock (live in-tx vs shadow out-of-tx), sibling cap snapshot, and atomic rollback', () => {
    it('rechecks inspection credit under lockInspectionCreditCustomer inside trx for live split only; shadow never throws inside trx', async () => {
      jest.resetModules();
      const lockMock = jest.fn(async () => {});
      const projectMock = jest.fn(async () => 75);
      jest.doMock('../services/inspection-credit', () => ({
        lockInspectionCreditCustomer: lockMock,
        projectRedeemableOfferAmount: projectMock,
      }));
      const freshMod = require('../services/multi-service-booking-split');
      const fakeTrx = {};
      const plan = { primary: { estimatedPriceCents: 36890 }, siblings: [{ estimatedPriceCents: 21250 }], targetTotalCents: 58140 };
      expect(await freshMod.guardSplitAgainstInspectionCreditInTx(fakeTrx, 'cust-1', { action: 'split', plan })).toEqual({ action: 'legacy', reason: 'active_inspection_credit' });
      expect(lockMock).toHaveBeenCalledTimes(1);
      // Shadow decisions are evaluated outside trx so a credit-read error never rolls back a real booking
      const shadowPass = await freshMod.guardSplitAgainstInspectionCreditInTx(fakeTrx, 'cust-1', { action: 'shadow', plan });
      expect(shadowPass).toEqual({ action: 'shadow', plan });
      expect(lockMock).toHaveBeenCalledTimes(1);
      jest.dontMock('../services/inspection-credit');
    });

    it('isolates shadow inspection-credit reads outside trx so query errors degrade to legacy without rolling back bookings', async () => {
      jest.resetModules();
      const prevGate = process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS;
      process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS = 'shadow';
      const infoMock = jest.fn();
      const warnMock = jest.fn();
      const projectMock = jest.fn()
        .mockRejectedValueOnce(new Error('transient read error'))
        .mockResolvedValueOnce(50)
        .mockResolvedValueOnce(0);
      jest.doMock('../services/inspection-credit', () => ({ projectRedeemableOfferAmount: projectMock }));
      jest.doMock('../services/logger', () => ({ info: infoMock, warn: warnMock, error: jest.fn() }));
      jest.doMock('../services/service-completion-profiles', () => ({
        resolveCompletionProfileForScheduledService: jest.fn(async () => ({ completionMode: 'service_report', category: 'pest', createsServiceRecord: true })),
      }));
      const freshMod = require('../services/multi-service-booking-split');
      const fakeDb = () => ({
        whereIn: () => ({
          select: async () => [
            { id: 'c1', service_key: 'termite_foam_treatment', name: 'Termite Foam', default_duration_minutes: 60, is_active: true, is_archived: false },
            { id: 'c2', service_key: 'bee_wasp_removal', name: 'Bee / Wasp Removal', default_duration_minutes: 60, is_active: true, is_archived: false },
          ],
        }),
      });
      const baseCall = {
        db: fakeDb,
        customerId: 'cust-1',
        serviceRecord: { id: 'c1' },
        primaryServiceKey: 'termite_foam_treatment',
        isRecurring: false,
        pricing: {
          finalPrice: 581.4, primaryBase: 434, primaryNet: 434, primaryServiceKey: 'termite_foam_treatment',
          addonLines: [{ serviceId: 'c2', serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 250, price: 250, recurringPattern: 'one_time' }],
          appointmentDiscount: { discountId: 'wg', discountName: 'WaveGuard 15%', discountType: 'percentage', discountAmount: 15, discountDollars: 102.6 },
        },
      };
      try {
        expect(await freshMod.resolveMultiServiceSplitDecision(baseCall)).toEqual({ action: 'legacy', reason: 'shadow_credit_check_failed' });
        expect(await freshMod.resolveMultiServiceSplitDecision(baseCall)).toEqual({ action: 'legacy', reason: 'active_inspection_credit' });
        expect(infoMock).not.toHaveBeenCalled();
        expect((await freshMod.resolveMultiServiceSplitDecision(baseCall)).action).toBe('shadow');
        expect(infoMock).toHaveBeenCalledWith(expect.stringContaining('[multi-service-split] shadow'));
      } finally {
        if (prevGate === undefined) delete process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS;
        else process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS = prevGate;
        jest.dontMock('../services/inspection-credit');
        jest.dontMock('../services/logger');
        jest.dontMock('../services/service-completion-profiles');
      }
    });

    it('freezes each split row with its OWN line discount cap snapshot, same slot/window_end, fixed_amount discount, confirmation:false, and activity_log', async () => {
      const plan = allocateSplitBookingCents({
        bookedDurationMinutes: 120,
        primaryCatalog: { default_duration_minutes: 60 },
        catalogById: new Map([['svc-cat-2', { default_duration_minutes: 60 }]]),
        pricing: {
          finalPrice: 224.91,
          primaryBase: 99.95,
          primaryNet: 99.95,
          primaryDiscount: { discountId: 'disc-primary', maxDiscountDollars: 40 },
          primaryServiceKey: 'pest_general_one_time',
          addonLines: [{
            serviceId: 'svc-cat-2', serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal',
            base: 169.95, price: 149.95,
            discount: { discountId: 'disc-sib', discountName: '$20 off', discountType: 'fixed_amount', discountAmount: 20, discountDollars: 20, maxDiscountDollars: 25 },
          }],
          appointmentDiscount: { discountId: 'd-10', discountName: '10% Off', discountType: 'percentage', discountAmount: 10, discountDollars: 24.99 },
        },
      });
      const cols = {
        property_id: true, service_id: true, service_key_snapshot: true, service_category_snapshot: true,
        estimated_price: true, primary_line_price: true, discount_id: true, discount_name: true,
        discount_type: true, discount_amount: true, discount_dollars: true,
        line_discount_id: true, line_discount_name: true, line_discount_type: true, line_discount_amount: true, line_discount_dollars: true,
        create_invoice_on_complete: true, urgency: true,
      };
      const primarySnapshots = [];
      const siblingSnapshots = [];
      const primaryInsert = {
        scheduled_date: '2026-12-05', window_start: '09:00', window_end: '10:00', time_window: 'morning',
        zone: 'N', estimated_price: 224.91, discount_type: 'percentage', discount_amount: 10, discount_dollars: 24.99,
        create_invoice_on_complete: true, urgency: 'routine',
      };
      applySplitBookingPrimary(primaryInsert, plan, cols, {
        primaryDiscount: { discountId: 'disc-primary', maxDiscountDollars: 40 },
        stampPricingRegimeMarker: (_row, _c, snap) => primarySnapshots.push(snap),
        discountStackingEnabled: true,
      });
      expect(primaryInsert.estimated_price).toBe(89.95);
      expect(primaryInsert.estimated_duration_minutes).toBe(60);
      expect(primaryInsert.discount_type).toBe('fixed_amount');
      expect(primarySnapshots).toEqual([{ line: { id: 'disc-primary', cap: 40 }, addons: {} }]);

      const activityInserts = [];
      const trx = (table) => ({ insert: async (row) => { if (table === 'activity_log') activityInserts.push(row); return [row]; } });
      const createdSiblings = [];
      const createScheduledService = jest.fn(async ({ insertData }) => {
        const row = { id: `sib-${createdSiblings.length + 1}`, ...insertData };
        createdSiblings.push(row);
        return row;
      });
      const primaryRow = {
        id: 'primary-1', customer_id: 'cust-1', technician_id: 'tech-1', property_id: 'prop-1',
        window_start: '09:00', window_end: '10:00', estimated_price: 89.95,
      };
      const splitAppointments = [];
      const insertAddonsMock = jest.fn();

      await writeAddonsOrSplitSiblingsInTx({
        trx,
        svc: primaryRow,
        splitDecision: { action: 'split', plan },
        pricing: {},
        addonCols: {},
        cols,
        insertData: primaryInsert,
        reqAdminUserId: 'admin-1',
        scheduledDate: '2026-12-05',
        splitAppointments,
        insertScheduledServiceAddons: insertAddonsMock,
        createScheduledService,
        stampPricingRegimeMarker: (_row, _c, snap) => siblingSnapshots.push(snap),
        discountStackingEnabled: true,
      });

      expect(insertAddonsMock).not.toHaveBeenCalled();
      expect(siblingSnapshots).toEqual([{ line: { id: 'disc-sib', cap: 25 }, addons: {} }]);
      expect(createdSiblings[0]).toMatchObject({
        customer_id: 'cust-1',
        technician_id: 'tech-1',
        property_id: 'prop-1',
        scheduled_date: '2026-12-05',
        window_start: '09:00',
        window_end: '10:00',
        service_type: 'Bee / Wasp Removal',
        estimated_duration_minutes: 60,
        estimated_price: 134.96,
        discount_type: 'fixed_amount',
        discount_amount: 14.99,
        line_discount_id: 'disc-sib',
        is_recurring: false,
      });
      const mockReminders = { registerAppointment: jest.fn(async () => {}) };
      await registerSplitReminders(mockReminders, { splitAppointments, customerId: 'cust-1', windowStart: '09:00' });
      expect(mockReminders.registerAppointment).toHaveBeenCalledWith(
        'sib-1', 'cust-1', '2026-12-05T09:00', 'Bee / Wasp Removal', 'admin_manual',
        { sendConfirmation: false, deferConfirmation: true, closeReminderWindows: false, fromCommittedRow: true },
      );
      expect(splitAppointments[0]).toMatchObject({ id: 'sib-1', confirmation: false, serviceType: 'Bee / Wasp Removal', splitSibling: true });
      expect(splitAppointmentsResponseField(splitAppointments)).toEqual({ splitAppointments });
      expect(splitAppointmentsResponseField([])).toEqual({});
      expect(activityInserts).toHaveLength(1);
      expect(activityInserts[0].action).toBe('multi_service_booking_split');

      // Missing driveway tracking identity on resolved insertData falls back to legacy untouched
      const incompleteInsert = { scheduled_date: '2026-12-05', window_start: '09:00', technician_id: 'tech-1', property_id: null, estimated_price: 224.91 };
      expect(applySplitBookingPrimaryIfActive(incompleteInsert, { action: 'split', plan }, cols, {})).toEqual({
        action: 'legacy', reason: 'missing_driveway_identity',
      });
      expect(incompleteInsert.estimated_price).toBe(224.91);
    });

    it('suppresses single-visit self-reschedule link for same-driveway siblings ONLY when GATE_MULTI_SERVICE_SEPARATE_VISITS is true and property+tech match', async () => {
      const prevGate = process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS;
      const svc = { id: 'svc-1', customer_id: 'c1', property_id: 'p1', technician_id: 't1', scheduled_date: '2026-12-05', window_start: '09:00' };
      const whereCalls = [];
      const fakeDb = (row) => () => ({
        where(arg) { whereCalls.push(arg); return this; }, whereNot() { return this; }, whereIn() { return this; },
        first: async () => row,
      });
      try {
        delete process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS;
        expect(await hasSameSlotSplitSibling(fakeDb({ id: 'svc-2' }), svc)).toBe(false);
        process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS = 'shadow';
        expect(await hasSameSlotSplitSibling(fakeDb({ id: 'svc-2' }), svc)).toBe(false);
        process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS = 'true';
        expect(await hasSameSlotSplitSibling(fakeDb({ id: 'svc-2' }), { ...svc, property_id: null })).toBe(false);
        expect(await hasSameSlotSplitSibling(fakeDb({ id: 'svc-2' }), { ...svc, technician_id: null })).toBe(false);
        expect(await hasSameSlotSplitSibling(fakeDb({ id: 'svc-2' }), svc)).toBe(true);
        expect(whereCalls[whereCalls.length - 1]).toMatchObject({ property_id: 'p1', technician_id: 't1' });
        expect(await hasSameSlotSplitSibling(fakeDb(null), svc)).toBe(false);
        expect(await hasSameSlotSplitSibling(() => { throw new Error('db down'); }, svc)).toBe(true);
      } finally {
        if (prevGate === undefined) delete process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS;
        else process.env.GATE_MULTI_SERVICE_SEPARATE_VISITS = prevGate;
      }
    });

    it('propagates sibling insert error so the enclosing DB transaction rolls back atomically', async () => {
      const plan = allocateSplitBookingCents({
        pricing: {
          finalPrice: 300,
          primaryBase: 150,
          primaryNet: 150,
          addonLines: [{ serviceKey: 'bee_wasp_removal', serviceName: 'Bee / Wasp Removal', base: 150, price: 150 }],
        },
      });
      await expect(insertSplitBookingSiblingsInTx({
        trx: () => ({ insert: async () => [] }),
        primaryRow: { id: 'p-1', customer_id: 'c-1', technician_id: 't-1', estimated_price: 150 },
        plan,
        cols: { estimated_price: true },
        baseInsert: { scheduled_date: '2026-12-05' },
        scheduledDate: '2026-12-05',
        createScheduledService: async () => { throw new Error('db constraint failed'); },
      })).rejects.toThrow('db constraint failed');
    });
  });
});
