/**
 * DEV HARNESS (uncommitted) — renders the REAL customer PortalPage against a
 * fully stubbed api client so the current portal UI can be eyeballed (and
 * screenshotted for marketing) in a browser with populated demo data — no
 * database, backend, or login code required. Served by `npx vite` at
 * /preview-portal.html (?tab=services / ?tab=billing deep-links work).
 * NOT part of the app build. Demo persona is fictional (Jordan Rivera) —
 * never real customer data.
 */
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import '../index.css';
import '../styles/brand-tokens.css';
import api from '../utils/api';
import { AuthProvider } from '../hooks/useAuth';
import PortalPage from '../pages/PortalPage';
import CustomerDialogHost from '../components/brand/CustomerDialogHost';
import WATERING_COPY from '../../../shared/watering-copy.json';

// ── auth seed ──────────────────────────────────────────────────────────────
// useAuth only base64url-decodes the payload segment ({ customerId,
// sessionId }) — an unsigned three-segment token is enough for the provider
// to adopt the session and call our stubbed getMe().
const b64url = (obj) => btoa(JSON.stringify(obj))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const FAKE_TOKEN = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ customerId: 'cust-demo-1', sessionId: 'sess-demo-1' })}.demo-signature`;
localStorage.setItem('waves_token', FAKE_TOKEN);
localStorage.removeItem('waves_refresh_token');

// ── demo dates (relative to "today" so the preview stays evergreen) ────────
const addDays = (n) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d;
};
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const day = (n) => iso(addDays(n));

// ── portal messages sample thread ──────────────────────────────────────────
const hoursAgo = (n) => new Date(Date.now() - n * 3600 * 1000).toISOString();
const PREVIEW_MESSAGES = [
  { id: 'msg-demo-1', from: 'you', body: 'Do you spray around the pool cage too?', createdAt: hoursAgo(26) },
  { id: 'msg-demo-2', from: 'waves', body: 'Yes. We treat the outside of the cage and the lanai edge on every visit.', createdAt: hoursAgo(25) },
  { id: 'msg-demo-3', from: 'waves', body: 'Tell us if you see ants inside and we will add a quick look at the next stop.', createdAt: hoursAgo(25) },
];

// ── "Change how often we visit" (GATE_PEST_FREQUENCY_CHANGE) ───────────────
// ?frequency=1 offers the change on the Plan tab's pest row (quarterly, both
// choices); =monthly is the plan with no choice left; =unavailable refuses the
// look, so the office path shows. Without the param the entry stays hidden,
// as with the gate off.
const FREQUENCY_MODE = new URLSearchParams(window.location.search).get('frequency');
const FREQUENCY_PLANS = {
  quarterly: { frequency: 'quarterly', visitsPerYear: 4, perVisit: 147, perYear: 588 },
  bimonthly: { frequency: 'bimonthly', visitsPerYear: 6, perVisit: 129.36, perYear: 776.16 },
  monthly: { frequency: 'monthly', visitsPerYear: 12, perVisit: 114.66, perYear: 1375.92 },
};
const frequencyOutcome = (frequency) => {
  const gap = frequency === 'monthly' ? 30 : 61;
  return {
    ...FREQUENCY_PLANS[frequency],
    today: FREQUENCY_PLANS.quarterly,
    keptVisit: { date: day(5), perVisit: 147 },
    replacedVisits: [day(96), day(187), day(278)],
    newVisits: Array.from({ length: Math.floor(360 / gap) }, (_, i) => day(5 + gap * (i + 1))),
    version: `preview-${frequency}`,
  };
};

// ── personas ───────────────────────────────────────────────────────────────
// ?persona=cancelled renders the C4 read-only cancelled state (churned
// account: cancelled banner, cancelled plan page + restart hand-off, no
// upcoming visits, history + billing still readable). ?restart=unavailable
// makes the restart stub answer the 409 "priced by hand" state.
const PERSONA = new URLSearchParams(window.location.search).get('persona') || 'active';
const CANCELLED = PERSONA === 'cancelled';
// &nests=0 or a count: Mud Dauber Nest Removal offered on the next visit (GATE_MUD_DAUBER_ADDON).
const NESTS_PARAM = new URLSearchParams(window.location.search).get('nests');
const NESTS = { count: Number(NESTS_PARAM), unitPrice: 10, max: 20 };
const withNests = (visit) => (visit && NESTS_PARAM !== null ? { ...visit, nests: { ...NESTS } } : visit);
const RESTART_MODE = new URLSearchParams(window.location.search).get('restart') || 'ready';
// ?properties=saved renders the saved-property scope (GATE_APP_PROPERTY_SCOPE):
// one profile with three saved properties — the picker, the per-property
// chips and the Visits header driven by the unified list. ?selected=<key>
// picks the entry the session is scoped to (default: the primary).
const SAVED_PROPERTIES = new URLSearchParams(window.location.search).get('properties') === 'saved';
const SAVED_ENTRIES = [
  { key: 'cust-demo-1:prop-demo-a', customerId: 'cust-demo-1', propertyId: 'prop-demo-a', isPrimaryProfile: true, profileLabel: 'Primary', isPrimaryProperty: true, label: 'Primary', relationship: 'own_home', occupancyType: 'owner_occupied', tier: 'Silver', address: { line1: '1200 Palm Row Ct', line2: null, city: 'Parrish', state: 'FL', zip: '34219' } },
  { key: 'cust-demo-1:prop-demo-b', customerId: 'cust-demo-1', propertyId: 'prop-demo-b', isPrimaryProfile: true, profileLabel: 'Primary', isPrimaryProperty: false, label: null, relationship: 'family_home', occupancyType: 'family_occupied', tier: 'Silver', address: { line1: '418 Oak Ave', line2: null, city: 'Bradenton', state: 'FL', zip: '34205' } },
  { key: 'cust-demo-1:prop-demo-c', customerId: 'cust-demo-1', propertyId: 'prop-demo-c', isPrimaryProfile: true, profileLabel: 'Primary', isPrimaryProperty: false, label: 'Lake house', relationship: 'family_home', occupancyType: 'family_occupied', tier: 'Silver', address: { line1: '77 Pine Ct', line2: null, city: 'Palmetto', state: 'FL', zip: '34221' } },
];
let SAVED_SELECTED_KEY = new URLSearchParams(window.location.search).get('selected') || SAVED_ENTRIES[0].key;
const savedSelected = () => {
  const e = SAVED_ENTRIES.find((x) => x.key === SAVED_SELECTED_KEY) || SAVED_ENTRIES[0];
  return { key: e.key, customerId: e.customerId, propertyId: e.propertyId };
};
// The real routes' scope echo: the selection the read was scoped to.
const savedScopeEcho = () => ({ enabled: true, propertyId: savedSelected().propertyId, closed: false });
// The selected house's visits (stamped propertyId); every visit in profile mode.
const scopedUpcoming = () => (SAVED_PROPERTIES ? UPCOMING.filter((v) => v.propertyId === savedSelected().propertyId) : UPCOMING);

// ── demo persona: Jordan Rivera (fictional) ────────────────────────────────
const CUSTOMER = {
  id: 'cust-demo-1',
  accountId: 'acct-demo-1',
  profileLabel: 'Home',
  isPrimaryProfile: true,
  firstName: 'Jordan',
  lastName: 'Rivera',
  email: 'jordan.rivera@example.com',
  phone: '9415550190',
  address: { line1: '1200 Palm Row Ct', line2: null, city: 'Parrish', state: 'FL', zip: '34219' },
  property: { lawnType: 'St. Augustine Full Sun', propertySqFt: 4800, lotSqFt: 9800, bedSqFt: 650, palmCount: 4, canopyType: null },
  tier: CANCELLED ? null : 'Silver', // Silver = Quarterly Pest Control + Lawn Care Program
  monthlyRate: null, // per-application billing — no monthly subscription rate
  memberSince: '2024-03-14',
  // C4 cancelled state (server: customers.active=false + churned_at)
  cancelled: CANCELLED,
  cancelledAt: CANCELLED ? day(-9) : null,
  referralCode: 'JORDAN941',
  accountCredit: 45,
  // portal slider (owner ruling 2026-08-28) — starts OFF; the stub below flips it
  autoApplyAccountCredit: false,
  credits: [],
  annualPrepay: null,
  notificationPrefs: {
    serviceReminder24h: true, techEnRoute: true, serviceCompleted: true,
    seasonalTips: true, smsEnabled: true, emailEnabled: true,
  },
};

// Arrival window display = 2 hours from window_start; window_end mirrors that.
const UPCOMING = [
  {
    id: 'visit-up-1',
    propertyId: 'prop-demo-a',
    date: day(5),
    windowStart: '09:00:00',
    windowEnd: '11:00:00',
    serviceType: 'Quarterly Pest Control',
    status: 'confirmed',
    technician: 'Adam',
    customerConfirmed: true,
    confirmedAt: new Date().toISOString(),
    isRecurring: true,
    isCallback: false,
    rescheduleUrl: '/reschedule/demo-token-1',
  },
  {
    id: 'visit-up-2',
    propertyId: 'prop-demo-b',
    date: day(21),
    windowStart: '13:00:00',
    windowEnd: '15:00:00',
    serviceType: 'Lawn Care Program',
    status: 'pending',
    technician: 'Adam',
    customerConfirmed: false,
    confirmedAt: null,
    isRecurring: true,
    isCallback: false,
    rescheduleUrl: '/reschedule/demo-token-2',
  },
];

const completedVisit = (over) => ({
  status: 'completed',
  technician: 'Adam',
  checkInTime: null,
  checkOutTime: null,
  notes: null,
  soilTemp: null,
  thatchMeasurement: null,
  soilPh: null,
  soilMoisture: null,
  products: [],
  hasPhotos: false,
  photoCount: 0,
  isProjectCompletion: false,
  projectId: null,
  projectType: null,
  projectReportPortalAttached: false,
  reportUrl: null,
  reportPdfUrl: null,
  reportToken: null,
  reportGeneratedAt: null,
  reportViewedAt: null,
  reportAvailable: false,
  ...over,
});

const COMPLETED = [
  completedVisit({
    id: 'svc-1',
    propertyId: 'prop-demo-a',
    date: day(-22),
    type: 'Quarterly Pest Control',
    notes: 'Exterior perimeter application completed. Swept eaves and entry points, refreshed granular bait band along the foundation. No interior activity reported.',
    products: [
      { product_name: 'Bifen I/T', product_category: 'Insecticide', active_ingredient: 'Bifenthrin', moa_group: '3A', notes: null },
    ],
    reportUrl: '#',
    reportPdfUrl: '#',
    reportToken: 'demo-report-1',
    reportGeneratedAt: new Date(addDays(-22)).toISOString(),
    reportAvailable: true,
  }),
  completedVisit({
    id: 'svc-2',
    propertyId: 'prop-demo-b',
    date: day(-50),
    type: 'Lawn Care Program',
    notes: 'Summer micronutrient application with spot weed treatment along the driveway edge. Turf color and density improving through the growing season.',
    soilTemp: 84.5,
    soilPh: 6.8,
    soilMoisture: 'Adequate',
    thatchMeasurement: 0.5,
    reportUrl: '#',
    reportPdfUrl: '#',
    reportToken: 'demo-report-2',
    reportGeneratedAt: new Date(addDays(-50)).toISOString(),
    reportAvailable: true,
  }),
  completedVisit({
    id: 'svc-3',
    date: day(-113),
    type: 'Quarterly Pest Control',
    notes: 'Quarterly exterior service completed. Inspected bait stations and treated mulch beds near the lanai.',
  }),
  completedVisit({
    id: 'svc-4',
    date: day(-140),
    type: 'Lawn Care Program',
    notes: 'Spring fertilization with pre-emergent weed control.',
    thatchMeasurement: 0.7,
  }),
];

const PAYMENTS = [
  {
    id: 'pay-1', date: day(-22), amount: 119, status: 'paid',
    description: 'Quarterly Pest Control — per application', type: 'one_time',
    cardBrand: 'visa', lastFour: '4242', processor: 'stripe', methodType: 'card',
    bankName: null, stripePaymentIntentId: null, refundAmount: null, refundStatus: null,
  },
  {
    id: 'pay-2', date: day(-50), amount: 86, status: 'paid',
    description: 'Lawn Care Program — per application', type: 'one_time',
    cardBrand: 'visa', lastFour: '4242', processor: 'stripe', methodType: 'card',
    bankName: null, stripePaymentIntentId: null, refundAmount: null, refundStatus: null,
  },
  {
    id: 'pay-3', date: day(-113), amount: 119, status: 'paid',
    description: 'Quarterly Pest Control — per application', type: 'one_time',
    cardBrand: 'visa', lastFour: '4242', processor: 'stripe', methodType: 'card',
    bankName: null, stripePaymentIntentId: null, refundAmount: null, refundStatus: null,
  },
];

const CARD = {
  id: 'pm-demo-1', processor: 'stripe', methodType: 'card', brand: 'visa',
  lastFour: '4242', expMonth: 12, expYear: 2028, isDefault: true,
  autopayEnabled: true, bankName: null, bankLastFour: null, achStatus: null,
};
// A second, non-autopay card so the Payment Methods row hierarchy (in-use
// row = Replace card / Turn off Auto Pay; other rows = Set default / Remove)
// is visible in the preview. ?guard=0 renders the legacy (gate-off) layout.
const SPARE_CARD = {
  id: 'pm-demo-2', processor: 'stripe', methodType: 'card', brand: 'mastercard',
  lastFour: '1881', expMonth: 4, expYear: 2029, isDefault: false,
  autopayEnabled: false, bankName: null, bankLastFour: null, achStatus: null,
};
const REMOVAL_GUARD = new URLSearchParams(window.location.search).get('guard') !== '0';
// ?hold=1 stamps the spare card with a future secured visit
// (GATE_PORTAL_CARD_REMOVAL_HOLD_NOTICE) so Remove opens the call-us
// disclaimer; ?hold=1&nolink=1 drops the reschedule link (grouped stop).
const HOLD_PREVIEW = new URLSearchParams(window.location.search).get('hold') === '1';
const HOLD_NO_LINK = new URLSearchParams(window.location.search).get('nolink') === '1';
if (HOLD_PREVIEW) {
  const start = new Date();
  start.setDate(start.getDate() + 9);
  start.setHours(9, 0, 0, 0);
  SPARE_CARD.holdsAppointment = {
    serviceId: 'svc-demo-hold', start: start.toISOString(), serviceType: 'Pest Control',
    feeAmount: 49, rescheduleUrl: HOLD_NO_LINK ? null : '#reschedule-preview',
  };
}

const AUTOPAY = {
  state: 'active',
  autopay_enabled: true,
  paused_until: null,
  pause_reason: null,
  autopay_payment_method_id: 'pm-demo-1',
  billing_day: 1,
  billing_mode: 'per_application',
  non_monthly_billing: true,
  next_charge_date: null,
  next_charge_amount: null,
  next_charge_base_amount: null,
  next_charge_surcharge_amount: null,
  monthly_rate: null,
  waveguard_tier: 'Silver',
  payment_methods: [{
    id: 'pm-demo-1', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2028,
    is_default: true, autopay_enabled: true, method_type: 'card', bank_name: null, ach_status: null,
  }, {
    id: 'pm-demo-2', brand: 'mastercard', last4: '1881', exp_month: 4, exp_year: 2029,
    is_default: false, autopay_enabled: false, method_type: 'card', bank_name: null, ach_status: null,
  }],
  autopay_selected_method_ids: ['pm-demo-1'],
  removal_guard: REMOVAL_GUARD,
  recent_events: [],
};

const NOTIFICATION_PREFS = {
  appointmentConfirmation: true,
  serviceReminder72h: true,
  serviceReminder24h: true,
  techEnRoute: true,
  techArrived: true,
  autoFlipEnRoute: true,
  serviceCompleted: true,
  seasonalTips: true,
  smsEnabled: true,
  emailEnabled: true,
  billingEmail: 'jordan.rivera@example.com',
  billingContactName: '',
  paymentConfirmationSms: true,
  appointmentNotifyPrimary: false,
  serviceReportNotifyPrimary: false,
  appointmentConfirmationChannel: 'sms',
  serviceReminder72hChannel: 'sms',
  serviceReminder24hChannel: 'sms',
  enRouteChannel: 'sms',
  techArrivedChannel: 'sms',
  billingReminderChannel: 'sms',
  paymentConfirmationChannel: 'sms',
  billingChannelsAvailable: true,
  invoiceChannels: ['email'],
  paymentIssueChannels: ['sms'],
  billingReminderChannels: ['email', 'sms'],
  paymentConfirmationChannels: ['email', 'sms', 'push'],
};
// ?billingCombo=1..7 puts the same one of the seven valid Email/Text/App
// combinations on every row for focused interaction and screenshot checks.
const BILLING_CHANNEL_COMBINATIONS = [
  ['email'], ['sms'], ['push'],
  ['email', 'sms'], ['email', 'push'], ['sms', 'push'],
  ['email', 'sms', 'push'],
];
const BILLING_COMBO_INDEX = Number(new URLSearchParams(window.location.search).get('billingCombo')) - 1;
if (BILLING_CHANNEL_COMBINATIONS[BILLING_COMBO_INDEX]) {
  const combination = BILLING_CHANNEL_COMBINATIONS[BILLING_COMBO_INDEX];
  Object.assign(NOTIFICATION_PREFS, {
    invoiceChannels: [...combination],
    paymentIssueChannels: [...combination],
    billingReminderChannels: [...combination],
    paymentConfirmationChannels: [...combination],
  });
}
const APP_NOTIFICATIONS = new URLSearchParams(window.location.search).get('appNotifications');
if (APP_NOTIFICATIONS) Object.assign(NOTIFICATION_PREFS, {
  appPreferencesAvailable: true, pushEnabled: APP_NOTIFICATIONS !== 'off',
  serviceCompleteChannel: 'sms', weatherAlerts: true, channelEmailAvailable: true,
});

const PROPERTY_PREFERENCES = {
  neighborhoodGateCode: '', propertyGateCode: '', garageCode: '', lockboxCode: '',
  parkingNotes: 'Driveway parking is fine', sideGateAccess: 'left',
  petCount: 1, petDetails: 'Golden retriever — friendly', petsSecuredPlan: 'inside', petsStructured: [],
  preferredDay: 'no_preference', preferredTime: 'morning', contactPreference: 'text',
  blackoutStart: null, blackoutEnd: null,
  irrigationSystem: true, irrigationControllerLocation: 'Garage', irrigationZones: 6,
  irrigationInchesPerWeek: null, irrigationScheduleNotes: '', wateringDays: ['tuesday', 'saturday'],
  irrigationSystemType: [], rainSensor: true, irrigationIssues: '',
  mowingDays: ['Thu'], mowingTimeOfDay: 'morning', mowingNotes: '',
  hoaName: '', hoaRestrictions: '', hoaCompany: '', hoaPhone: '', hoaEmail: '',
  hoaLawnHeight: '', hoaSignageRules: '', hoaTimingRestrictions: '', hoaInspectionPeriod: '',
  accessNotes: '', specialInstructions: '',
  updatedAt: new Date(addDays(-30)).toISOString(),
};

// ── stub every api method PortalPage (and AuthProvider) touches ────────────
// Overwrites land on the instance, shadowing the ApiClient prototype — the
// real token plumbing (adoptTokens/clearTokens) keeps working underneath.
Object.assign(api, {
  getPhotoIds: async () => ({ items: [] }),
  getWateringPlan: async () => ({ available: false }),
  getMistingSystem: async () => ({ system: null }),
  // auth
  getMe: async () => CUSTOMER,
  getAuthProperties: async () => (SAVED_PROPERTIES
    ? { scope: 'saved', properties: SAVED_ENTRIES, selected: savedSelected() }
    : {
      properties: [{
        id: 'cust-demo-1',
        profileLabel: 'Home',
        isPrimary: true,
        address: { line1: '1200 Palm Row Ct', city: 'Parrish', state: 'FL', zip: '34219' },
      }],
    }),
  // Saved-property switch: same customer, new selection; the real route
  // re-issues the tokens — the harness only moves the selection.
  selectAuthProperty: async (_customerId, propertyId) => {
    const e = SAVED_ENTRIES.find((x) => x.propertyId === propertyId) || SAVED_ENTRIES[0];
    SAVED_SELECTED_KEY = e.key;
    return { token: 'preview-token', refreshToken: 'preview-refresh', customer: CUSTOMER, properties: [], selected: savedSelected() };
  },
  // Per-property chips derive from the SAME stamped visits as the schedule.
  getSavedPropertiesNext: async () => ({
    properties: SAVED_ENTRIES.map((e) => ({
      key: e.key, customerId: e.customerId, propertyId: e.propertyId,
      next: CANCELLED ? null : (UPCOMING.find((v) => v.propertyId === e.propertyId) || null),
    })),
  }),

  // schedule — reservice/overlayHandoff mirror the streamline payload
  // (GATE_RESERVICE_STREAMLINE) so the Request Service overlay's picker
  // handoff and reschedule-online list render in the preview.
  // Under ?properties=saved the visit stubs are SCOPED like the real routes
  // (GitHub codex r5 P2): each demo visit is stamped to a saved property,
  // the schedule and next-visit reads return the selected house's visits and
  // echo the selection (`propertyScope`) exactly as /schedule does — so the
  // preview exercises the scoped-schedule behavior instead of relabeling
  // another house's visits. Profile mode keeps the customer-wide list.
  getSchedule: async () => (CANCELLED
    ? { hasCancellableWork: false, upcoming: [], reservice: null, overlayHandoff: false }
    : {
      ...(SAVED_PROPERTIES ? { propertyScope: savedScopeEcho() } : {}),
      hasCancellableWork: true,
      upcoming: scopedUpcoming(),
      // The re-service picker books the PRIMARY address: withheld under a
      // secondary selection, like the real route.
      reservice: SAVED_PROPERTIES && savedSelected().propertyId !== SAVED_ENTRIES[0].propertyId ? null : { url: '/reservice/demo-reservice-token', lanes: ['pest', 'lawn'] },
      overlayHandoff: true,
    }),
  getNextService: async () => ({ ...(SAVED_PROPERTIES ? { propertyScope: savedScopeEcho() } : {}), next: CANCELLED ? null : withNests(scopedUpcoming()[0] || null) }),
  setVisitNests: async (_id, count) => { NESTS.count = count; return { nests: NESTS }; },
  // C4 restart hand-off: the real route mints a normal estimate and answers
  // its /estimate path. The demo path lands back on this harness so the
  // eyeball loop never leaves the preview.
  restartPlan: async () => {
    await new Promise((r) => setTimeout(r, 600));
    if (RESTART_MODE === 'unavailable') {
      const err = new Error('We need a property measurement on file before we can price this online.');
      err.status = 409;
      err.code = 'pricing_unavailable';
      throw err;
    }
    // ?restart=hold answers a hash URL so the "ready" hand-off state stays
    // on screen for an eyeball instead of navigating away.
    return {
      ok: true,
      url: RESTART_MODE === 'hold' ? '#restart-estimate' : '/preview-portal.html?persona=cancelled&tab=plan&opened=estimate',
      estimateId: 'est-demo-restart',
      reused: false,
    };
  },
  confirmAppointment: async () => ({ success: true }),
  rescheduleAppointment: async () => ({ success: true }),

  // services
  getServices: async ({ historyProperty, propertyScoped, offset = 0, limit = 20 } = {}) => {
    const house = historyProperty || (SAVED_PROPERTIES && propertyScoped && savedSelected().propertyId);
    const records = house && house !== 'all' ? COMPLETED.filter(v => v.propertyId === house) : COMPLETED;
    return {
      ...(historyProperty ? { historyProperty, historyCustomerId: CUSTOMER.id } : {}),
      ...(SAVED_PROPERTIES && propertyScoped ? { propertyScope: savedScopeEcho() } : {}),
      services: records.slice(offset, offset + limit).map(v => ({
        ...v, ...(propertyScoped ? { homeSummary: v.notes || null } : {}), propertyAddress: SAVED_ENTRIES.find(entry => entry.propertyId === v.propertyId)?.address.line1 || null,
      })),
      total: records.length, limit, offset,
    };
  },
  getService: async (id) => {
    const s = COMPLETED.find((v) => v.id === id) || COMPLETED[0];
    return {
      id: s.id, date: s.date, type: s.type, status: s.status,
      technician: s.technician, checkInTime: s.checkInTime, checkOutTime: s.checkOutTime,
      notes: s.notes,
      measurements: { soilTemp: s.soilTemp, thatchMeasurement: s.thatchMeasurement, soilPh: s.soilPh, soilMoisture: s.soilMoisture },
      products: s.products, photos: [],
    };
  },
  getServiceStats: async () => ({
    servicesYTD: 4,
    celsiusApplicationsThisYear: 1,
    celsiusWindow: 'rolling365',
    celsiusMaxPerYear: 2,
    thatch: { current: 0.5, initial: 0.7, currentDate: day(-50), initialDate: day(-140) },
  }),
  getServiceReportUrl: () => '#',

  // billing
  getPayments: async () => ({
    payments: PAYMENTS, total: PAYMENTS.length, limit: 100, cursor: 0, hasMore: false, nextCursor: null,
  }),
  getBalance: async () => ({
    currentBalance: 0, upcomingCharges: 0, monthlyRate: 0, tier: 'Silver',
    processor: 'stripe', nextCharge: null, lastPaymentFailed: false,
  }),
  getCards: async () => ({ cards: [CARD, SPARE_CARD] }),
  getAutopay: async () => (CANCELLED
    // Minimal cancelled projection, mirroring the server: status scalars
    // only — no saved-method rows ride out to a cancelled session.
    ? {
      ...AUTOPAY, state: 'disabled', autopay_enabled: false, waveguard_tier: null,
      payment_methods: [], autopay_selected_method_ids: [], autopay_payment_method_id: null, recent_events: [],
    }
    : AUTOPAY),
  updateAutopay: async () => ({ success: true, updated: true, changes: [] }),
  pauseAutopay: async () => ({ success: true }),
  resumeAutopay: async () => ({ success: true }),
  saveStripeCard: async () => ({ success: true }),
  createSetupIntent: async () => ({}),
  getBankVerificationLink: async () => ({ url: null }),
  removeCard: async () => ({ success: true }),
  setDefaultCard: async () => ({ success: true }),

  // notifications
  getNotificationPrefs: async () => NOTIFICATION_PREFS,
  updateNotificationPrefs: async (updates) => {
    Object.assign(NOTIFICATION_PREFS, updates);
    return { success: true, preferences: { ...NOTIFICATION_PREFS } };
  },
  requestEmailResubscribe: async () => ({ state: 'sent', maskedEmail: 'j***@example.com', sentAt: new Date().toISOString() }),
  getCustomerPushStatus: async () => ({ available: !!APP_NOTIFICATIONS, enabled: NOTIFICATION_PREFS.pushEnabled !== false,
    registered: APP_NOTIFICATIONS !== 'missing', fresh: APP_NOTIFICATIONS === 'ready' }),
  updateAccountCreditPreference: async (on) => { CUSTOMER.autoApplyAccountCredit = !!on; return { autoApplyAccountCredit: !!on }; },
  // Under ?properties=saved the card lists one entry per SAVED property
  // (app property scope, PR 3): the primary answers the profile row, the
  // family home inherits it, the rental starts quiet (ruling R1).
  getPropertyNotificationPrefs: async () => (SAVED_PROPERTIES ? { properties: SAVED_ENTRIES.map((e) => ({
    id: e.key, key: e.key, customerId: e.customerId, propertyId: e.propertyId,
    isPrimaryProfile: true, isPrimaryProperty: e.isPrimaryProperty, profileLabel: e.profileLabel, label: e.label,
    relationship: e.relationship, quietByDefault: e.relationship === 'rental_owned' || e.relationship === 'managed_for_client',
    address: e.address,
    preferences: {
      appointmentConfirmation: !(e.relationship === 'rental_owned'), serviceReminder72h: !(e.relationship === 'rental_owned'),
      serviceReminder24h: !(e.relationship === 'rental_owned'), techEnRoute: !(e.relationship === 'rental_owned'),
      techArrived: !(e.relationship === 'rental_owned'), appointmentNotifyPrimary: true,
    },
    contactsShared: true, serviceContact: null, serviceContacts: [], maxServiceContacts: 3,
  })) } : {
    properties: [{
      id: 'cust-demo-1',
      profileLabel: 'Home',
      address: { line1: '1200 Palm Row Ct', city: 'Parrish', state: 'FL', zip: '34219' },
      preferences: {
        appointmentConfirmation: true, serviceReminder72h: true, serviceReminder24h: true,
        techEnRoute: true, techArrived: true, autoFlipEnRoute: true, serviceCompleted: true,
        seasonalTips: true, smsEnabled: true, emailEnabled: true,
        billingEmail: '', billingContactName: '', paymentConfirmationSms: true,
        appointmentNotifyPrimary: false, serviceReportNotifyPrimary: false,
      },
      serviceContact: null,
      serviceContacts: [],
      maxServiceContacts: 3,
    }],
  }),
  updatePropertyNotificationPrefs: async (_customerId, updates) => ({ success: true, preferences: Object.fromEntries(Object.entries(updates).filter(([k]) => k !== 'propertyId')) }),
  getReminderContacts: async () => ({ reminderContacts: [] }),

  // referrals
  getReferrals: async () => ({
    referralCode: 'JORDAN941',
    referralLink: 'https://wavespestcontrol.com/refer/JORDAN941',
    milestoneLevel: 'none',
    nextMilestone: { level: 'advocate', threshold: 3, bonus: 2500, progress: 1, remaining: 2 },
    availableBalance: 0,
    pendingEarnings: 2500,
    totalEarned: 5000,
    totalPaidOut: 0,
    stats: { totalReferrals: 2, converted: 1, pending: 1, totalClicks: 9 },
    referrals: [
      { id: 'ref-1', name: 'Casey T.', phone: '(941) •••-0144', status: 'credited', rewardAmount: 25, rewardStatus: 'earned', createdAt: new Date(addDays(-70)).toISOString(), convertedAt: new Date(addDays(-58)).toISOString() },
      { id: 'ref-2', name: 'Morgan L.', phone: '(941) •••-0172', status: 'pending', rewardAmount: 0, rewardStatus: 'pending', createdAt: new Date(addDays(-12)).toISOString(), convertedAt: null },
    ],
    rewardPerReferral: 25,
  }),
  getReferralStats: async () => ({ totalReferrals: 2, totalConverted: 1, totalEarned: 5000, availableBalance: 0, referralCode: 'JORDAN941', referralLink: 'https://wavespestcontrol.com/refer/JORDAN941', milestoneLevel: 'none', enrolled: true }),
  submitReferral: async () => ({ success: true }),
  sendReferralEmailInvite: async () => ({ success: true }),

  // satisfaction / requests / documents
  getGoogleReviewCard: async () => ({ card: null }),
  getRequests: async () => ({ requests: [], total: 0 }),
  // Pest visit frequency (see FREQUENCY_MODE above). Nothing is written.
  getPestFrequency: async () => {
    if (!FREQUENCY_MODE) return { available: false };
    if (FREQUENCY_MODE === 'monthly') return { available: true, current: FREQUENCY_PLANS.monthly, options: [] };
    return { available: true, current: FREQUENCY_PLANS.quarterly, options: [FREQUENCY_PLANS.bimonthly, FREQUENCY_PLANS.monthly] };
  },
  previewPestFrequency: async ({ frequency }) => {
    if (FREQUENCY_MODE === 'unavailable') {
      throw Object.assign(new Error('This change is not available online for this plan.'), { status: 409, code: 'FREQUENCY_CHANGE_UNAVAILABLE' });
    }
    return frequencyOutcome(frequency);
  },
  confirmPestFrequency: async ({ frequency }) => ({ success: true, ...frequencyOutcome(frequency) }),
  // Portal messages: one customer question and two Waves answers, no network.
  getPortalMessages: async () => ({ messages: PREVIEW_MESSAGES, hasMore: false, unread: 0 }),
  getPortalMessagesUnread: async () => ({ count: 0 }),
  sendPortalMessage: async (body) => ({ message: { id: `msg-demo-${Date.now()}`, from: 'you', body, createdAt: new Date().toISOString() } }),
  markPortalMessagesRead: async () => ({ unread: 0 }),
  createRequest: async (data) => (data?.category === 'cancellation'
    ? { success: true, cancellation: { processed: true, visitsPulled: 2, confirmation: 'sms', confirmationChannels: ['sms', 'email'], effectiveDate: day(0), scope: data.families || 'account' } }
    : { success: true }),
  // Cancel-flow v2 (GATE_CANCEL_FLOW_V2) — demo impact for the Silver persona
  // (pest + lawn). Throw { status: 404 } here to eyeball the H0 fallback.
  cancelResolutionPreview: async (body = {}) => {
    const all = [
      { key: 'pest_control', label: 'Pest Control', monthlyRate: 49, perAppRate: 147, upcomingVisits: 1, nextVisitDate: day(5), prepay: null },
      { key: 'lawn_care', label: 'Lawn Care', monthlyRate: 89, perAppRate: 129, upcomingVisits: 1, nextVisitDate: day(12), prepay: null },
    ];
    const cancelling = Array.isArray(body.families) && body.families.length ? body.families : all.map((f) => f.key);
    const remaining = all.filter((f) => !cancelling.includes(f.key));
    const impact = {
      families: all,
      tierBefore: 'Silver', tierAfter: remaining.length ? 'Bronze' : null,
      tierDiscountBefore: 10, tierDiscountAfter: remaining.length ? 5 : 0,
      accountMonthlyBefore: 138, accountMonthlyAfter: remaining.reduce((s, f) => s + f.monthlyRate, 0),
      remaining: remaining.map((f) => ({ key: f.key, label: f.label, monthlyBefore: f.monthlyRate, monthlyAfter: Math.round(f.monthlyRate * 1.05 * 100) / 100 })),
      visitsCancelled: all.filter((f) => cancelling.includes(f.key)).reduce((s, f) => s + f.upcomingVisits, 0),
      nextVisitCancelled: day(5),
      lateCancelFee: 0, openBalance: 0, payUrl: null, prepay: null,
      autopayOn: true, termiteRental: false, effectiveDate: day(0), billingMode: 'per_application',
    };
    if (!body.reason) return { kind: 'none', reasonCode: null, scope: cancelling, impact };
    if (body.reason === 'billing_issue') return { kind: 'hard_stop', reasonCode: body.reason, reviewType: 'billing', scope: cancelling, impact };
    if (body.reason === 'away') {
      return { kind: 'card', reasonCode: body.reason, scope: cancelling, impact, card: { templateId: 'away_hold', headline: 'Hold your plan while you are away', body: 'Pick the date you are back and we pause billing and visits until then. Nothing else changes.', action: { type: 'hold', holdMaxDays: 180, family: 'my plan' } } };
    }
    if (body.reason === 'price') {
      return { kind: 'card', reasonCode: body.reason, scope: cancelling, impact, card: { templateId: 'price_offer', headline: 'One offer, no strings', body: 'Stay and take 15% off your next two charges for Lawn Care — nothing else changes, no term, and you can still cancel any time.', action: { type: 'retention_offer', percentOff: 15, charges: 2, capAmount: 75, family: 'Lawn Care' } } };
    }
    return { kind: 'none', reasonCode: body.reason, scope: cancelling, impact };
  },
  cancelResolutionAccept: async (body) => ({
    ok: true,
    receipt: {
      reference: 'CR-DEMO-1042',
      actionType: body.templateId === 'away_hold' ? 'hold' : 'retention_offer',
      summary: body.templateId === 'away_hold'
        ? `Your plan is on hold until ${body.params?.resumeDate || 'the date you picked'}.`
        : '15% off your next two Lawn Care charges is applied.',
      effects: ['No visits are scheduled while on hold.', 'AutoPay stays on; nothing is charged until service resumes.'],
      confirmationChannels: ['sms', 'email'],
    },
  }),
  queryCustomerPricing: async () => ({}),
  getDocuments: async () => ({ documents: {}, total: 0 }),
  getProgramGuide: async (serviceLine) => ({
    available: true,
    serviceLine,
    content: {
      serviceLine,
      title: serviceLine === 'lawn_care' ? 'Your Waves Lawn Care Program Overview' : 'Your Waves Pest Control Program Overview',
      intro: serviceLine === 'lawn_care'
        ? 'Your seasonal Southwest Florida lawn care guide. What each visit applies is decided on site from turf conditions, weather, product labels, and local rules.'
        : 'Your seasonal Southwest Florida pest control guide. What each visit applies is decided on site from what we find, the weather, and product labels.',
      property: {
        addressSummary: '1200 Palm Row Ct, Parrish',
        turfType: null,
        programLabel: serviceLine === 'lawn_care' ? 'Year-round, set to your lawn' : 'One program for every home',
      },
      season: { month: 12, monthName: 'Dec' },
      sections: [
        {
          key: 'program_year',
          title: 'Your Year At A Glance',
          body: 'Tap any season to see what to watch for and one thing to do at home.',
          bullets: [],
          visual: {
            type: 'months',
            labels: {},
            limitLabel: null,
            months: [
              { month: 1, label: 'Winter', name: 'Winter', main: [], asNeeded: [], limited: false, open: true, visit: 'Cool-season pest or turf monitoring based on property conditions.', atHome: 'Check irrigation timing and keep mulch pulled back from walls and trunks.' },
              { month: 4, label: 'Spring', name: 'Spring', main: [], asNeeded: [], limited: false, open: false, visit: 'Warmer temperatures increase insect and turf growth activity.', atHome: 'Watch sunny borders and check sprinkler coverage as dry weather warms up.' },
            ],
          },
        },
      ],
      cta: null,
    },
  }),
  shareDocument: async () => ({ shareLink: '#' }),

  // property / preferences
  getPropertyPreferences: async () => ({ preferences: PROPERTY_PREFERENCES }),
  updatePropertyPreferences: async () => ({ preferences: PROPERTY_PREFERENCES, saved: true }),
  getServicePreferences: async () => ({ preferences: { interior_spray: true, exterior_sweep: true } }),
  updateServicePreferences: async () => ({ preferences: { interior_spray: true, exterior_sweep: true } }),
  getStationMap: async () => ({ available: false, reason: 'disabled', programs: {} }),
  getTermiteBond: async () => ({
    available: true,
    bonds: [{
      serviceType: 'Termite Bond (Billed Quarterly | 1-Year Term)',
      termYears: 1,
      startedAt: day(-345),
      renewsAt: day(20),
      status: 'active',
    }],
  }),

  // lawn health
  getLawnHealth: async () => ({
    scores: null, initialScores: null, latestVisit: null, hasLawnCare: false, photos: [], progressSlider: null,
    recommendations: null, seasonalContext: null, mowingHeight: null,
  }),
  getLawnHealthHistory: async () => ({ history: [] }),
  getLawnHealthPhotos: async () => ({ photos: [] }),

  // feed / content
  getWeather: async () => ({
    location: 'Parrish, FL',
    temp: 91, nightTemp: 76, humidity: 74, wind: '8 mph',
    forecast: 'Partly Cloudy',
    detailedForecast: 'Partly cloudy with a chance of afternoon showers.',
    isDaytime: true,
    pestPressure: {
      mosquito: { level: 'HIGH', color: '#E53935', advice: 'Peak mosquito activity — avoid standing water, barrier treatment is critical' },
      fungus: { level: 'MODERATE', color: '#FF9800', advice: 'Moderate fungus risk — water only in early morning' },
      chinch: { level: 'MODERATE', color: '#FF9800', advice: 'Chinch bugs active — watch sunny areas near driveways' },
    },
    updatedAt: new Date().toISOString(),
  }),
  getAlerts: async () => ({ alerts: [] }),
  getBlogPosts: async () => ({ posts: [] }),
  getNewsletterPosts: async () => ({ posts: [] }),
  getExpertPosts: async () => ({ posts: [] }),
  getLocalNews: async () => ({ posts: [] }),
  getFaq: async () => ({ categories: [] }),
  getMonthlyTip: async () => ({
    title: 'Summer Survival Mode',
    tip: 'Your lawn is stressed. Water deeply but less frequently. Mow high (4+ inches). Brown spots during extreme heat are normal summer dormancy for St. Augustine.',
    month: new Date().toLocaleString('en-US', { month: 'long' }),
  }),

  // tracking
  getActiveTracker: async () => ({ tracker: null }),
  getTodayTracker: async () => ({ tracker: null }),

  // portal home recommendations (GATE_PROPERTY_RECOMMENDATIONS) — demo stack:
  // one advice card, the matrix offer for a pest+lawn persona (tree & shrub),
  // one quote-only seasonal note.
  getPropertyRecommendations: async () => ({
    available: true,
    cards: [
      {
        id: 'irrigation_advice', kind: 'advice', priority: 'high',
        title: 'Ease up on irrigation',
        body: `Your recent lawn visits show more rain and sprinkler water than your lawn needs. ${WATERING_COPY.surplusAdvice}`,
        asOf: day(-22),
      },
      {
        id: 'plan_offer', kind: 'offer', priority: 'medium',
        title: 'Tree & Shrub Care',
        body: 'Your plan does not include this yet. The price is based on the property details already on file — no inspection needed.',
        serviceKey: 'tree_shrub', mode: 'priced', relationship: 'add',
        option: { id: 'tree-standard', label: 'Tree & Shrub Care', cadence: '6x per year', perVisit: 84, waveguardTier: 'Gold', confidence: 'high' },
        fingerprint: 'demo-fingerprint', ctaLabel: 'Add Tree & Shrub Care',
      },
      {
        id: 'mosquito_note', kind: 'ask', priority: 'low',
        title: 'Mosquito coverage',
        body: 'Mosquito season is at its peak in Southwest Florida, and your plan does not include mosquito protection. Ask us for a quote if you would like it added.',
        serviceKey: 'mosquito', ctaLabel: 'Ask about mosquito coverage',
      },
    ],
  }),
  requestPropertyRecommendation: async () => ({ success: true }),
  // My Plan "Add a service": tree and shrub is sold at 6 or 4 visits a year.
  oneTapOffers: async () => {
    const choice = (id, cadence, perVisit) => ({
      option: { id, label: 'Tree & Shrub Care', cadence, perVisit, waveguardTier: 'Gold', confidence: 'high' }, fingerprint: `demo-${id}`,
    });
    const choices = [choice('tree-standard', '6 visits/year', 84), choice('tree-four', '4 visits/year', 104.55)];
    const base = { mode: 'priced', relationship: 'add' };
    return { offers: [
      { ...base, serviceKey: 'tree_shrub', label: 'Tree & Shrub Care', ...choices[0], choices },
      { ...base, serviceKey: 'mosquito', label: 'Mosquito Protection', fingerprint: 'demo-mosquito',
        option: { id: 'mosquito-monthly', label: 'Monthly mosquito program', cadence: '12 visits/year', perVisit: 71.25, waveguardTier: 'Gold' } },
    ] };
  },

  // property alerts (GATE_PROPERTY_ALERTS) — recent advisories from the
  // daily sweep.
  getPropertyAlerts: async () => ({
    available: true,
    alerts: [
      {
        id: 'al-1', ruleKey: 'rain_skip_irrigation',
        title: 'Heavy rain in your area',
        body: 'Your service area received about 2.1" of rain in the last 3 days. We recommend skipping your next irrigation cycle.',
        firedAt: new Date().toISOString(),
      },
      {
        id: 'al-2', ruleKey: 'lawn_inspection_reassurance',
        title: 'Chinch bug conditions: elevated',
        body: 'Summer heat favors chinch bug activity in Southwest Florida lawns. Your lawn was inspected 9 days ago — no chinch bug activity was found.',
        firedAt: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      },
    ],
  }),

  // misc / catch-alls — PortalPage also calls api.request directly
  // ('/tracking/maps-key', '/ai/chat', AuthProvider's '/auth/logout').
  request: async (path) => {
    if (String(path).startsWith('/tracking/maps-key')) return { key: '' };
    return {};
  },
  fetchRaw: async () => ({ ok: false, status: 404, blob: async () => new Blob(), text: async () => '' }),
  deleteAccount: async () => ({ success: true }),
  getBadges: async () => ({ badges: [] }),
  notifyBadge: async () => ({ success: true }),
});

ReactDOM.createRoot(document.getElementById('root')).render(
  <BrowserRouter>
    <AuthProvider>
      <PortalPage />
      {/* The confirm/alert host App.jsx mounts — without it every
          showCustomerConfirm() (Remove, Turn off Auto Pay) hangs forever. */}
      <CustomerDialogHost />
    </AuthProvider>
  </BrowserRouter>,
);
