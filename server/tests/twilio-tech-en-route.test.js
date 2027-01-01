jest.mock("twilio", () => jest.fn());
jest.mock("../config", () => ({
  twilio: {
    accountSid: "sid",
    authToken: "token",
    phoneNumber: "+15550000000",
  },
}));
jest.mock("../models/db", () => jest.fn());
jest.mock("../services/logger", () => ({
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
}));
jest.mock("../routes/admin-sms-templates", () => ({
  getTemplate: jest.fn(),
}));
jest.mock("../services/short-url", () => ({
  shortenOrPassthrough: jest.fn(),
}));
jest.mock("../services/customer-contact", () => ({
  getAppointmentContacts: jest.fn(),
  getPrimaryContact: jest.requireActual("../services/customer-contact").getPrimaryContact,
  isServiceContactRole: jest.requireActual("../services/customer-contact").isServiceContactRole,
  firstNameFrom: jest.requireActual("../services/customer-contact").firstNameFrom,
  // Real implementation: the en-route fallback consults it to avoid re-adding
  // a holder who explicitly opted out (codex #2992 P1).
  prefsUnavailable: jest.requireActual("../services/customer-contact").prefsUnavailable,
  enRouteTrackerVarsForContact: jest.requireActual("../services/customer-contact").enRouteTrackerVarsForContact,
}));
// Opt-in hold is exercised by its own suite — pass-through here so these
// en-route cases test the send legs, not the hold.
jest.mock("../services/recipient-optin", () => ({
  filterRecipientsByOptin: jest.fn(async (contacts) => contacts),
}));
jest.mock("../services/messaging/send-customer-message", () => ({
  sendCustomerMessage: jest.fn(),
}));
jest.mock("../services/appointment-email", () => ({
  sendTechEnRouteEmail: jest.fn(async () => ({ ok: true })),
  sendTechArrivedEmail: jest.fn(async () => ({ ok: true })),
}));
jest.mock("../services/appointment-reminders", () => ({
  alertNoReachableChannel: jest.fn(async () => ({})),
  // Channel resolution defaults to the prefs row the sender loaded — tests set
  // en_route_channel / tech_arrived_channel directly on that row.
  resolveChannelPrefsRow: jest.fn(async (customerId, prefs) => prefs),
  buildServiceLabel: jest.fn(async (scheduledServiceId, parentName) => parentName || "service"),
  apptChannel: (value) => (value === "email" || value === "both" ? value : "sms"),
  // callback_number_needed hold (owner ruling 2026-09-25) — false by
  // default so every pre-existing test below is unaffected; the dedicated
  // describe block overrides it per test.
  callbackNumberHoldActiveForVisit: jest.fn(async () => false),
}));

const db = require("../models/db");
const smsTemplates = require("../routes/admin-sms-templates");
const { shortenOrPassthrough } = require("../services/short-url");
const { getAppointmentContacts } = require("../services/customer-contact");
const { filterRecipientsByOptin } = require("../services/recipient-optin");
const {
  sendCustomerMessage,
} = require("../services/messaging/send-customer-message");
const AppointmentEmail = require("../services/appointment-email");
const AppointmentReminders = require("../services/appointment-reminders");
const TwilioService = require("../services/twilio");

function firstQuery(row) {
  return {
    where: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(row),
  };
}

function joinedFirstQuery(row) {
  return {
    where: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(row),
  };
}

function selectQuery(rows) {
  return {
    where: jest.fn().mockReturnThis(),
    select: jest.fn().mockResolvedValue(rows),
  };
}

describe("TwilioService.sendTechEnRoute", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PUBLIC_PORTAL_URL = "https://portal.wavespestcontrol.com";
    delete process.env.CLIENT_URL;
  });

  test("renders the editable SMS template with a branded short tracking link", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_en_route: true, sms_enabled: true }),
    );

    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    shortenOrPassthrough.mockResolvedValue(
      "https://portal.wavespestcontrol.com/l/abc23",
    );
    smsTemplates.getTemplate.mockResolvedValue(
      "Hello Sam! Bryan is on the way.\n\nTrack live: https://portal.wavespestcontrol.com/l/abc23\n\nQuestions or requests? Reply to this message. Reply STOP to opt out.",
    );
    sendCustomerMessage.mockResolvedValue({ sent: true });

    const result = await TwilioService.sendTechEnRoute(
      "cust-1",
      "Bryan",
      null,
      "track-token",
      { scheduledServiceId: "svc-9" },
    );

    expect(shortenOrPassthrough).toHaveBeenCalledWith(
      "https://portal.wavespestcontrol.com/track/track-token",
      expect.objectContaining({
        kind: "tracking",
        entityType: "scheduled_services",
        customerId: "cust-1",
      }),
    );
    expect(smsTemplates.getTemplate).toHaveBeenCalledWith(
      "tech_en_route",
      {
        first_name: "Sam",
        tech_name: "Bryan",
        eta_line: "",
        track_clause:
          "Track live: https://portal.wavespestcontrol.com/l/abc23\n\n",
        track_url: "https://portal.wavespestcontrol.com/l/abc23",
      },
      { workflow: "tech_en_route", entity_type: "customer", entity_id: "cust-1" },
    );
    expect(sendCustomerMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "+15551112222",
        body: "Hello Sam! Bryan is on the way.\n\nTrack live: https://portal.wavespestcontrol.com/l/abc23\n\nQuestions or requests? Reply to this message. Reply STOP to opt out.",
        purpose: "tech_en_route",
        // The visit id rides to the push sink so an App-delivered en-route
        // push deep-links to the visit's house (GitHub codex #4207 r11 P1).
        appointmentId: "svc-9",
      }),
    );
    expect(result.success).toBe(true);
  });

  test("greets a full-name service contact by first name only", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Chris", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_en_route: true, sms_enabled: true }),
    );

    // Distinct on-location service contact whose stored name is a full name.
    getAppointmentContacts.mockReturnValue([
      { phone: "+15553334444", name: "Rhonda Whitney", role: "service_contact" },
    ]);
    shortenOrPassthrough.mockResolvedValue(
      "https://portal.wavespestcontrol.com/l/abc23",
    );
    smsTemplates.getTemplate.mockResolvedValue(
      "Hello Rhonda! Bryan is on the way.",
    );
    sendCustomerMessage.mockResolvedValue({ sent: true });

    const result = await TwilioService.sendTechEnRoute(
      "cust-1",
      "Bryan",
      null,
      "track-token",
    );

    // {first_name} slot is the first token, not the stored "Rhonda Whitney".
    expect(smsTemplates.getTemplate).toHaveBeenCalledWith(
      "tech_en_route",
      expect.objectContaining({ first_name: "Rhonda" }),
      { workflow: "tech_en_route", entity_type: "customer", entity_id: "cust-1" },
    );
    expect(sendCustomerMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: "+15553334444", purpose: "tech_en_route" }),
    );
    expect(result.success).toBe(true);
  });

  test("cached landline en-route falls back to email, and alerts when email is missing", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", line_type: "landline" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_en_route: true, sms_enabled: true }),
    );

    // Primary phone is the only contact and is a cached landline → SMS is skipped.
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    AppointmentEmail.sendTechEnRouteEmail.mockResolvedValueOnce({ ok: false, skipped: true, reason: "missing_email" });

    const result = await TwilioService.sendTechEnRoute("cust-1", "Bryan", 20, null);

    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(AppointmentEmail.sendTechEnRouteEmail).toHaveBeenCalledTimes(1);
    expect(AppointmentReminders.alertNoReachableChannel).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: "cust-1", kind: "en_route" }),
    );
    expect(result.success).toBe(false);
  });

  test("email channel sends the en-route email and skips SMS", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_en_route: true, sms_enabled: true, en_route_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    shortenOrPassthrough.mockResolvedValue("https://portal.wavespestcontrol.com/l/abc23");
    AppointmentEmail.sendTechEnRouteEmail.mockResolvedValueOnce({ ok: true });

    const result = await TwilioService.sendTechEnRoute("cust-1", "Bryan", 20, "track-token");

    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(AppointmentEmail.sendTechEnRouteEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "cust-1",
        trackUrl: "https://portal.wavespestcontrol.com/l/abc23",
        idempotencyKey: "appointment.en_route:track-token",
      }),
    );
    expect(AppointmentReminders.alertNoReachableChannel).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
  });

  test("email channel falls back to SMS when no usable email exists", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_en_route: true, sms_enabled: true, en_route_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    shortenOrPassthrough.mockResolvedValue("https://portal.wavespestcontrol.com/l/abc23");
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam! Bryan is on the way.");
    AppointmentEmail.sendTechEnRouteEmail.mockResolvedValueOnce({ ok: false, skipped: true, reason: "missing_email" });
    sendCustomerMessage.mockResolvedValue({ sent: true });

    const result = await TwilioService.sendTechEnRoute("cust-1", "Bryan", null, "track-token");

    expect(AppointmentEmail.sendTechEnRouteEmail).toHaveBeenCalledTimes(1);
    expect(sendCustomerMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: "+15551112222", purpose: "tech_en_route" }),
    );
    expect(AppointmentReminders.alertNoReachableChannel).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
  });

  test("both channel sends SMS and email", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_en_route: true, sms_enabled: true, en_route_channel: "both" }),
    );
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    shortenOrPassthrough.mockResolvedValue("https://portal.wavespestcontrol.com/l/abc23");
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam! Bryan is on the way.");
    sendCustomerMessage.mockResolvedValue({ sent: true });
    AppointmentEmail.sendTechEnRouteEmail.mockResolvedValueOnce({ ok: true });

    const result = await TwilioService.sendTechEnRoute("cust-1", "Bryan", null, "track-token");

    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(AppointmentEmail.sendTechEnRouteEmail).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
  });

  test("email channel still delivers when texting is disabled (legacy sms_enabled gate lifted)", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_en_route: true, sms_enabled: false, en_route_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    shortenOrPassthrough.mockResolvedValue("https://portal.wavespestcontrol.com/l/abc23");
    AppointmentEmail.sendTechEnRouteEmail.mockResolvedValueOnce({ ok: true });

    const result = await TwilioService.sendTechEnRoute("cust-1", "Bryan", null, "track-token");

    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
  });

  test("sms channel with texting disabled still sends nothing (legacy gate preserved)", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_en_route: true, sms_enabled: false }),
    );

    const result = await TwilioService.sendTechEnRoute("cust-1", "Bryan", null, "track-token");

    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(AppointmentEmail.sendTechEnRouteEmail).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  test("sendTechArrived gates on the tech_arrived pref and uses arrival copy", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: true }),
    );

    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    smsTemplates.getTemplate.mockResolvedValue(
      "Hello Sam! Bryan has arrived at your property for your scheduled service.\n\nQuestions or requests? Reply to this message. Reply STOP to opt out.",
    );
    sendCustomerMessage.mockResolvedValue({ sent: true });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan");

    expect(smsTemplates.getTemplate).toHaveBeenCalledWith(
      "tech_arrived",
      {
        first_name: "Sam",
        tech_name: "Bryan",
        service_type: "service",
      },
      { workflow: "tech_arrived", entity_type: "customer", entity_id: "cust-1" },
    );
    expect(sendCustomerMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "+15551112222",
        body: expect.stringContaining("has arrived at your property"),
        purpose: "tech_arrived",
        metadata: {
          original_message_type: "tech_arrived",
          appointment_progress_event: "tech_arrived",
          useCustomerChannel: true,
          templateKey: "tech_arrived",
        },
      }),
    );
    expect(sendCustomerMessage.mock.calls[0][0].body).not.toContain(
      "on the way",
    );
    expect(result.success).toBe(true);
  });

  test("sendTechArrived skips when the tech_arrived pref is off", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: false, sms_enabled: true }),
    );

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan");

    // Opt-out is deterministic local suppression, not a retryable miss: the
    // caller keeps its arrival guard stamped so a later signal can't re-fire.
    expect(result).toMatchObject({ success: false, suppressed: true, reason: "opt_out" });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test("sendTechArrived reports suppressed when every send is blocked terminally (DNC/non-mobile)", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: true }),
    );
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam! Bryan has arrived.");
    // Manual-DNC / wrong-number suppression — blocked and NOT retryable.
    sendCustomerMessage.mockResolvedValue({
      sent: false,
      blocked: true,
      code: "SUPPRESSED_WRONG_NUMBER",
      retryable: false,
    });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan");

    // Deterministic terminal block — retrying can't help, so the arrival is
    // handled and the caller must keep its guard stamped.
    expect(result).toMatchObject({ success: false, suppressed: true, reason: "blocked" });
  });

  test("sendTechArrived stays retryable (not suppressed) on a transient miss", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: true }),
    );
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam! Bryan has arrived.");
    // A transient provider failure is explicitly retryable.
    sendCustomerMessage.mockResolvedValue({
      sent: false,
      blocked: false,
      code: "PROVIDER_FAILURE",
      retryable: true,
    });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan");

    // A retryable miss must NOT be marked suppressed — the caller releases the
    // guard so a later signal can try again once the failure clears.
    expect(result.success).toBe(false);
    expect(result.suppressed).toBeFalsy();
  });

  test("sendTechArrived email channel sends the arrival email and skips SMS", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: true, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: true });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(AppointmentEmail.sendTechArrivedEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "cust-1",
        scheduledServiceId: "job-9",
        occurrence: "job-9",
      }),
    );
    expect(result).toMatchObject({ success: true, emailSent: true });
  });

  test("sendTechArrived scopes the arrival email to the appointment occurrence (row + date)", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: true, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([{ phone: "+15551112222", name: "Sam", role: "primary" }]);
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: true });

    await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9", scheduledDate: "2026-09-11", scheduledWindowStart: "13:00:00", arrivedAt: "2026-09-11T13:07:12.000Z" });

    // A live reschedule reuses the scheduled_services row, so the key must
    // change with the date, the window AND this arrival's arrived_at (a
    // lifecycle rewind back to the same slot is still a new arrival) — while
    // retries of the same arrival keep the same key and dedupe.
    expect(AppointmentEmail.sendTechArrivedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ occurrence: "job-9:2026-09-11T13:00:2026-09-11T13:07:12.000Z" }),
    );
  });

  test("sendTechArrived treats an archived template (rollback kill switch) as handled, not retryable", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: null, email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([]);
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: false, error: "email template appointment.tech_arrived is archived", code: "EMAIL_TEMPLATE_DISABLED" });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(result).toMatchObject({ success: false, suppressed: true, reason: "blocked" });
  });

  test("sendTechArrived stays retryable when one arrival-email recipient is suppressed and another failed transiently", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: null, email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([]);
    // Mixed fan-out: appointment-email keeps both facts.
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: false, blocked: true, reason: "suppressed", error: "provider timeout" });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(result.success).toBe(false);
    expect(result.suppressed).toBeFalsy();
  });

  test("sendTechArrived rings the no-channel staff alert when neither leg can reach an Email customer", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: null }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([]);
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: false, blocked: true, reason: "suppressed" });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(result).toMatchObject({ success: false, suppressed: true, reason: "blocked" });
    expect(AppointmentReminders.alertNoReachableChannel).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: "cust-1", kind: "tech_arrived", scheduledServiceId: "job-9", emailReason: "suppressed" }),
    );
  });

  test("sendTechArrived does NOT page staff when the customer opted out of email and no SMS leg exists", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: null, email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, email_enabled: false, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([]);

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(AppointmentEmail.sendTechArrivedEmail).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, suppressed: true, reason: "blocked" });
    expect(AppointmentReminders.alertNoReachableChannel).not.toHaveBeenCalled();
  });

  test("sendTechArrived does NOT page staff when the arrival template is disabled (rollback kill switch)", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: null, email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, tech_arrived_channel: "both" }),
    );
    getAppointmentContacts.mockReturnValue([]);
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: false, code: "EMAIL_TEMPLATE_DISABLED", error: "template archived" });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(result).toMatchObject({ success: false, suppressed: true, reason: "blocked" });
    expect(AppointmentReminders.alertNoReachableChannel).not.toHaveBeenCalled();
  });

  test("sendTechArrived both channel: a disabled SMS leg with held contacts does not make a delivered email retryable", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, tech_arrived_channel: "both" }),
    );
    // A non-empty list the opt-in hold empties — but texting is OFF, so the
    // SMS leg is permanently absent, not transiently held.
    getAppointmentContacts.mockReturnValue([{ phone: "+15551112222", name: "Sam", role: "primary" }]);
    filterRecipientsByOptin.mockResolvedValueOnce([]);
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: true });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, emailSent: true });
  });

  test("sendTechArrived honours the portal-wide email opt-out: email channel falls back to SMS", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: true, email_enabled: false, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([{ phone: "+15551112222", name: "Sam", role: "primary" }]);
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam! Bryan has arrived.");
    sendCustomerMessage.mockResolvedValue({ sent: true });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(AppointmentEmail.sendTechArrivedEmail).not.toHaveBeenCalled();
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({ purpose: "tech_arrived" }));
    expect(result.success).toBe(true);
  });

  test("sendTechArrived honours the email opt-out with no SMS leg: handled, not retried", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: null, email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, email_enabled: false, tech_arrived_channel: "both" }),
    );
    getAppointmentContacts.mockReturnValue([]);

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(AppointmentEmail.sendTechArrivedEmail).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, suppressed: true, reason: "blocked" });
  });

  test("sendTechArrived keeps a quiet-hours hold terminal even when the email leg fails transiently", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: true, tech_arrived_channel: "both" }),
    );
    getAppointmentContacts.mockReturnValue([{ phone: "+15551112222", name: "Sam", role: "primary" }]);
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam! Bryan has arrived.");
    sendCustomerMessage.mockResolvedValue({ sent: false, code: "QUIET_HOURS_HOLD", retryable: true });
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: false, error: "provider timeout" });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    // "Has arrived" is only true at arrival time — a released guard would let
    // the next morning's GPS signal text it hours late.
    expect(result).toMatchObject({ success: false, suppressed: true, reason: "send_window_hold" });
  });

  test("sendTechArrived email channel falls back to SMS when no usable email exists", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: true, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam! Bryan has arrived.");
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: false, skipped: true, reason: "missing_email" });
    sendCustomerMessage.mockResolvedValue({ sent: true });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(sendCustomerMessage).toHaveBeenCalledWith(
      expect.objectContaining({ to: "+15551112222", purpose: "tech_arrived" }),
    );
    expect(result.success).toBe(true);
  });

  test("sendTechArrived email channel with a deterministic email miss and no SMS leg is suppressed", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: null }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([]);
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: false, skipped: true, reason: "missing_email" });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    // No email on file and no SMS leg — retrying can't change either, so the
    // arrival is handled and the caller keeps its guard stamped.
    expect(result).toMatchObject({ success: false, suppressed: true, reason: "blocked" });
  });

  test("sendTechArrived email channel stays retryable on a transient email error", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: null }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, tech_arrived_channel: "email" }),
    );
    getAppointmentContacts.mockReturnValue([]);
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: false, error: "provider timeout" });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    // Transient provider failure — release the guard so a later signal retries.
    expect(result.success).toBe(false);
    expect(result.suppressed).toBeFalsy();
  });

  test("sendTechArrived both channel succeeds when either leg lands", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: true, tech_arrived_channel: "both" }),
    );
    getAppointmentContacts.mockReturnValue([
      { phone: "+15551112222", name: "Sam", role: "primary" },
    ]);
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam! Bryan has arrived.");
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, retryable: false });
    AppointmentEmail.sendTechArrivedEmail.mockResolvedValueOnce({ ok: true });

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(AppointmentEmail.sendTechArrivedEmail).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, emailSent: true });
  });

  test("sendTechArrived sms channel with SMS disabled is suppressed", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }),
    ).mockReturnValueOnce(
      firstQuery({ tech_arrived: true, sms_enabled: false, tech_arrived_channel: "sms" }),
    );

    const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-9" });

    expect(AppointmentEmail.sendTechArrivedEmail).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, suppressed: true, reason: "sms_disabled" });
  });

  // callback_number_needed hold (owner ruling 2026-09-25): a caller who
  // disclaimed the inbound ANI as not their own, with no spoken callback,
  // must never receive the en-route/arrival text on that number — reach
  // them by email instead when one is on file.
  describe("callback_number_needed hold (disclaimed caller ID)", () => {
    test("en-route: SMS is never attempted while the visit is held; the email fallback carries the notice", async () => {
      AppointmentReminders.callbackNumberHoldActiveForVisit.mockResolvedValueOnce(true);
      db.mockReturnValueOnce(
        firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551110000", email: "sam@example.com" }),
      ).mockReturnValueOnce(
        firstQuery({ tech_en_route: true, sms_enabled: true }),
      );
      getAppointmentContacts.mockReturnValue([
        { phone: "+15551110000", name: "Sam", role: "primary" },
      ]);

      const result = await TwilioService.sendTechEnRoute("cust-1", "Bryan", null, "track-token", { scheduledServiceId: "svc-held" });

      expect(AppointmentReminders.callbackNumberHoldActiveForVisit).toHaveBeenCalledWith("svc-held");
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(AppointmentEmail.sendTechEnRouteEmail).toHaveBeenCalledTimes(1);
      expect(result.emailSent).toBe(true);
      // codex round-2 P2: an accepted email fallback under this hold is a
      // DEFINITIVE handled notice — reporting success:false here made
      // track-transitions treat it as retryable and could re-fire a stale
      // "on the way" text once the hold cleared.
      expect(result.success).toBe(true);
    });

    test("arrival: SMS is never attempted while the visit is held; the email fallback carries the notice", async () => {
      AppointmentReminders.callbackNumberHoldActiveForVisit.mockResolvedValueOnce(true);
      db.mockReturnValueOnce(
        firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551110000", email: "sam@example.com" }),
      ).mockReturnValueOnce(
        firstQuery({ tech_arrived: true, sms_enabled: true, tech_arrived_channel: "sms" }),
      );
      getAppointmentContacts.mockReturnValue([
        { phone: "+15551110000", name: "Sam", role: "primary" },
      ]);

      const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-held" });

      expect(AppointmentReminders.callbackNumberHoldActiveForVisit).toHaveBeenCalledWith("job-held");
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(AppointmentEmail.sendTechArrivedEmail).toHaveBeenCalledTimes(1);
      expect(result.emailSent).toBe(true);
      // codex round-2 P2 — see the en-route twin above.
      expect(result.success).toBe(true);
    });

    // Codex round 7 P2: an App-push en-route/arrival never dials the held
    // number, so the hold must not suppress it — only the account holder's
    // App leg proceeds (no other contact is texted on a held visit), and
    // when that leg's SMS fallback is refused at the send boundary
    // (CALLBACK_NUMBER_HOLD) the email fallback carries the notice.
    describe("App-push channel under the hold (round 7 P2)", () => {
      const realApptChannel = AppointmentReminders.apptChannel;
      beforeEach(() => {
        AppointmentReminders.apptChannel = (value) => (value === "push" ? "push" : realApptChannel(value));
        smsTemplates.getTemplate.mockResolvedValue("Your tech is on the way.");
        shortenOrPassthrough.mockResolvedValue("https://portal.wavespestcontrol.com/l/abc23");
      });
      afterEach(() => { AppointmentReminders.apptChannel = realApptChannel; });

      const HOLDER = { phone: "+15551110000", name: "Sam", role: "primary" };
      const OTHER = { phone: "+15551119999", name: "Rhonda Whitney", role: "service_contact" };

      test("en-route: the holder's App push is delivered, no other contact is texted, no email", async () => {
        AppointmentReminders.callbackNumberHoldActiveForVisit.mockResolvedValueOnce(true);
        db.mockReturnValueOnce(
          firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551110000", email: "sam@example.com" }),
        ).mockReturnValueOnce(
          firstQuery({ tech_en_route: true, sms_enabled: true, en_route_channel: "push" }),
        );
        getAppointmentContacts.mockReturnValue([HOLDER, OTHER]);
        sendCustomerMessage.mockResolvedValue({ sent: true, channel: "push" });

        const result = await TwilioService.sendTechEnRoute("cust-1", "Bryan", null, "track-token", { scheduledServiceId: "svc-held" });

        expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
        expect(sendCustomerMessage.mock.calls[0][0]).toMatchObject({
          to: "+15551110000", metadata: expect.objectContaining({ useCustomerChannel: true }),
        });
        expect(AppointmentEmail.sendTechEnRouteEmail).not.toHaveBeenCalled();
        expect(result.success).toBe(true);
      });

      test("en-route: App unavailable → SMS fallback refused at the boundary → email carries the notice", async () => {
        AppointmentReminders.callbackNumberHoldActiveForVisit.mockResolvedValueOnce(true);
        db.mockReturnValueOnce(
          firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551110000", email: "sam@example.com" }),
        ).mockReturnValueOnce(
          firstQuery({ tech_en_route: true, sms_enabled: true, en_route_channel: "push" }),
        );
        getAppointmentContacts.mockReturnValue([HOLDER]);
        sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, code: "CALLBACK_NUMBER_HOLD", retryable: true, requestedChannel: "push" });

        const result = await TwilioService.sendTechEnRoute("cust-1", "Bryan", null, "track-token", { scheduledServiceId: "svc-held" });

        expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
        expect(AppointmentEmail.sendTechEnRouteEmail).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ success: true, emailSent: true });
      });

      test("arrival: the holder's App push is delivered, no other contact is texted, no email", async () => {
        AppointmentReminders.callbackNumberHoldActiveForVisit.mockResolvedValueOnce(true);
        db.mockReturnValueOnce(
          firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551110000", email: "sam@example.com" }),
        ).mockReturnValueOnce(
          firstQuery({ tech_arrived: true, sms_enabled: true, tech_arrived_channel: "push" }),
        );
        getAppointmentContacts.mockReturnValue([HOLDER, OTHER]);
        sendCustomerMessage.mockResolvedValue({ sent: true, channel: "push" });

        const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-held" });

        expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
        expect(sendCustomerMessage.mock.calls[0][0]).toMatchObject({ to: "+15551110000" });
        expect(AppointmentEmail.sendTechArrivedEmail).not.toHaveBeenCalled();
        expect(result.success).toBe(true);
      });

      test("arrival: App unavailable → SMS fallback refused at the boundary → email carries the notice", async () => {
        AppointmentReminders.callbackNumberHoldActiveForVisit.mockResolvedValueOnce(true);
        db.mockReturnValueOnce(
          firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551110000", email: "sam@example.com" }),
        ).mockReturnValueOnce(
          firstQuery({ tech_arrived: true, sms_enabled: true, tech_arrived_channel: "push" }),
        );
        getAppointmentContacts.mockReturnValue([HOLDER]);
        sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, code: "CALLBACK_NUMBER_HOLD", retryable: true, requestedChannel: "push" });

        const result = await TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "job-held" });

        expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
        expect(AppointmentEmail.sendTechArrivedEmail).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ success: true, emailSent: true });
      });

      test("a held SMS-channel visit is unchanged: nothing is sent to any contact", async () => {
        AppointmentReminders.callbackNumberHoldActiveForVisit.mockResolvedValueOnce(true);
        db.mockReturnValueOnce(
          firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551110000", email: "sam@example.com" }),
        ).mockReturnValueOnce(
          firstQuery({ tech_en_route: true, sms_enabled: true, en_route_channel: "sms" }),
        );
        getAppointmentContacts.mockReturnValue([HOLDER, OTHER]);

        await TwilioService.sendTechEnRoute("cust-1", "Bryan", null, "track-token", { scheduledServiceId: "svc-held" });

        expect(sendCustomerMessage).not.toHaveBeenCalled();
        expect(AppointmentEmail.sendTechEnRouteEmail).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe.each([
  ["on the way", "GATE_EN_ROUTE_TEXT_AND_EMAIL", "tech_en_route", "en_route_channel", "sendTechEnRouteEmail",
    () => TwilioService.sendTechEnRoute("cust-1", "Bryan", 12, "track-token", { scheduledServiceId: "svc-9", notificationEventKey: "trip-2" })],
  ["arrived", "GATE_TECH_ARRIVED_TEXT_AND_EMAIL", "tech_arrived", "tech_arrived_channel", "sendTechArrivedEmail",
    () => TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "svc-9" })],
])("%s: an untouched Text default sends text and email", (_name, gate, toggle, column, emailSender, send) => {
  const GATES = ["GATE_EN_ROUTE_TEXT_AND_EMAIL", "GATE_TECH_ARRIVED_TEXT_AND_EMAIL"];
  const saved = Object.fromEntries(GATES.map((g) => [g, process.env[g]]));

  async function legsSent(prefs = {}, channelRow = null) {
    db.mockReturnValueOnce(firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222", email: "sam@example.com" }))
      .mockReturnValueOnce(firstQuery({ [toggle]: true, sms_enabled: true, [column]: "sms", ...prefs }));
    if (channelRow) AppointmentReminders.resolveChannelPrefsRow.mockResolvedValueOnce(channelRow);
    await send();
    return { texts: sendCustomerMessage.mock.calls.length, emails: AppointmentEmail[emailSender].mock.calls.length };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
    GATES.forEach((g) => delete process.env[g]);
    getAppointmentContacts.mockReturnValue([{ phone: "+15551112222", name: "Sam", role: "primary" }]);
    shortenOrPassthrough.mockResolvedValue("https://portal.wavespestcontrol.com/l/abc23");
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam!");
    sendCustomerMessage.mockResolvedValue({ sent: true });
  });
  afterEach(() => {
    GATES.forEach((g) => { if (saved[g] === undefined) delete process.env[g]; else process.env[g] = saved[g]; });
  });

  test("switched off, or only the other notice switched on: one text, no email", async () => {
    GATES.filter((g) => g !== gate).forEach((g) => { process.env[g] = "true"; });
    expect(await legsSent()).toEqual({ texts: 1, emails: 0 });
  });

  test("switched on: one text and one email", async () => {
    process.env[gate] = "true";
    expect(await legsSent()).toEqual({ texts: 1, emails: 1 });
  });

  test.each([
    ["picked Text", { [`${column}_explicit`]: true }, null],
    ["turned emails off", { email_enabled: false }, null],
    ["the account owner turned emails off", {}, { [column]: "sms", email_enabled: false }],
    ["no email on file", {}, { [column]: "sms", __hasAccountEmail: false }],
    ["settings could not be read", {}, { __prefsUnavailable: true }],
    ["picked the app while app alerts are off", { [column]: "push" }, null],
  ])("switched on, but %s: one text, no email", async (_why, prefs, channelRow) => {
    process.env[gate] = "true";
    expect(await legsSent(prefs, channelRow)).toEqual({ texts: 1, emails: 0 });
  });

  test("switched on, but texts are off: nothing new is sent", async () => {
    process.env[gate] = "true";
    expect(await legsSent({ sms_enabled: false })).toEqual({ texts: 0, emails: 0 });
  });
});

// An account holder can turn visit notices off while a service contact still gets the text. The email sender leaves
// that holder out only when told the email was added by the default.
describe("an added email and a holder who turned visit notices off", () => {
  const send = { en_route: () => TwilioService.sendTechEnRoute("cust-1", "Bryan", 12, "t"), arrived: () => TwilioService.sendTechArrived("cust-1", "Bryan", { scheduledServiceId: "svc-9" }) };
  const NOTICES = {
    en_route: ["tech_en_route", "en_route_channel", "GATE_EN_ROUTE_TEXT_AND_EMAIL", "sendTechEnRouteEmail"],
    arrived: ["tech_arrived", "tech_arrived_channel", "GATE_TECH_ARRIVED_TEXT_AND_EMAIL", "sendTechArrivedEmail"],
  };
  afterEach(() => { delete process.env.GATE_EN_ROUTE_TEXT_AND_EMAIL; delete process.env.GATE_TECH_ARRIVED_TEXT_AND_EMAIL; });

  test.each([
    ["en_route", "added, text landed", "sms", true, true],
    ["en_route", "added, text failed: the email backup stays", "sms", false, false],
    ["en_route", "picked Text & Email", "both", true, false],
    ["arrived", "added, text landed", "sms", true, true],
    ["arrived", "added, text failed: there never was a backup", "sms", false, true],
    ["arrived", "picked Text & Email", "both", true, false],
  ])("%s, %s", async (notice, _case, stored, textLands, leavesHolderOut) => {
    const [toggle, column, gate, emailSender] = NOTICES[notice];
    jest.clearAllMocks();
    db.mockReset();
    process.env[gate] = "true";
    getAppointmentContacts.mockReturnValue([{ phone: "+15551112222", name: "Sam", role: "primary" }]);
    smsTemplates.getTemplate.mockResolvedValue("Hello Sam!");
    sendCustomerMessage.mockResolvedValue({ sent: textLands });
    db.mockReturnValueOnce(firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }))
      .mockReturnValueOnce(firstQuery({ [toggle]: true, sms_enabled: true, [column]: stored, appointment_notify_primary: false }));
    await send[notice]();
    expect(AppointmentEmail[emailSender].mock.calls.map(([args]) => args.skipOptedOutHolderFallback)).toEqual([leavesHolderOut]);
  });
});

test("a moved visit's next trip gets its own on the way email", async () => {
  jest.clearAllMocks();
  db.mockReset();
  getAppointmentContacts.mockReturnValue([{ phone: "+15551112222", name: "Sam", role: "primary" }]);
  smsTemplates.getTemplate.mockResolvedValue("Hello Sam!");
  sendCustomerMessage.mockResolvedValue({ sent: true });
  for (const trip of ["trip-1", "trip-2"]) {
    db.mockReturnValueOnce(firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }))
      .mockReturnValueOnce(firstQuery({ tech_en_route: true, sms_enabled: true, en_route_channel: "both" }));
    await TwilioService.sendTechEnRoute("cust-1", "Bryan", 12, "same-token", { notificationEventKey: trip });
  }
  expect(AppointmentEmail.sendTechEnRouteEmail.mock.calls.map(([args]) => args.idempotencyKey))
    .toEqual(["appointment.en_route:trip-1", "appointment.en_route:trip-2"]);
});

describe("TwilioService.sendServiceReminder", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("renders the standard 24-hour reminder template after legacy template deletion", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      joinedFirstQuery({
        id: "svc-1",
        service_type: "Pest Control",
        window_start: "08:00:00",
        window_end: "10:00:00",
        tech_name: "Bryan",
      }),
    ).mockReturnValueOnce(
      firstQuery({ service_reminder_24h: true, sms_enabled: true }),
    );

    smsTemplates.getTemplate.mockResolvedValue(
      "Hello Sam! Reminder: your Pest Control with Waves is tomorrow at 8:00 AM.",
    );
    sendCustomerMessage.mockResolvedValue({ sent: true });

    const result = await TwilioService.sendServiceReminder("cust-1", "svc-1");

    expect(smsTemplates.getTemplate).toHaveBeenCalledWith(
      "reminder_24h",
      {
        first_name: "Sam",
        service_type: "Pest Control",
        time: "8:00 AM",
        // The 2-hour arrival range the reminder copy now states outright
        // ("...is tomorrow, {window}."). Same unresolved-placeholder contract
        // as the clause vars below: this sender must pass it or getTemplate
        // returns null and the reminder is silently skipped.
        window: "between 8:00 AM and 10:00 AM",
        // No reschedule token resolvable under this mock — the clause var is
        // still passed (empty) so the template renders with clean copy
        // instead of an unresolved {reschedule_line} suppressing the SMS.
        reschedule_line: "",
        // Same contract for the card-hold fee-policy clause (spec Phase 1):
        // ONE_TIME_CARD_HOLD is unset in tests, so the clause is ''.
        card_hold_policy_line: "",
      },
      { workflow: "twilio_reminder_24h", entity_type: "scheduled_service", entity_id: "svc-1" },
    );
    expect(sendCustomerMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "+15551112222",
        body: "Hello Sam! Reminder: your Pest Control with Waves is tomorrow at 8:00 AM.",
        channel: "sms",
        audience: "customer",
        purpose: "appointment_reminder_24h",
        customerId: "cust-1",
        identityTrustLevel: "service_contact_authorized",
        metadata: { original_message_type: "appointment_reminder" },
      }),
    );
    expect(result.sent).toBe(true);
  });
});

describe("TwilioService legacy customer SMS helpers", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });


  test("sendServiceCompletedSummary uses the canonical customer send wrapper", async () => {
    db.mockReturnValueOnce(
      firstQuery({ id: "cust-1", first_name: "Sam", phone: "+15551112222" }),
    ).mockReturnValueOnce(
      firstQuery({ service_completed: true, sms_enabled: true }),
    ).mockReturnValueOnce(
      joinedFirstQuery({ id: "record-1", service_type: "Pest Control", tech_name: "Bryan" }),
    ).mockReturnValueOnce(
      selectQuery([{ product_name: "Barrier spray" }]),
    );
    smsTemplates.getTemplate.mockResolvedValue("Service complete body");
    sendCustomerMessage.mockResolvedValue({ sent: true });

    const result = await TwilioService.sendServiceCompletedSummary("cust-1", "record-1");

    expect(smsTemplates.getTemplate).toHaveBeenCalledWith(
      "service_complete",
      // service_type + portal_url joined 2026-07-30: the seeded body needs
      // {portal_url}, and rendering without it suppressed this path entirely.
      // reservice_line joined 2026-08-08 (streamline EXPAND half): supplied at
      // every completion render site before the token lands in the body; ''
      // with the gates dark.
      // past_due_line joined 2026-08-15 ({past_due_line} EXPAND half): this
      // un-billed summary path always supplies '' — the line rides only the
      // with-invoice completion texts, but an unsupplied key would suppress
      // the send if a customized body ever carries the token.
      {
        first_name: "Sam",
        service_type: "Pest Control",
        portal_url: expect.stringContaining("http"),
        reservice_line: "",
        past_due_line: "",
      },
      { workflow: "service_complete", entity_type: "service_record", entity_id: "record-1" },
    );
    expect(sendCustomerMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "+15551112222",
        body: "Service complete body",
        channel: "sms",
        audience: "customer",
        purpose: "service_completion",
        customerId: "cust-1",
        identityTrustLevel: "service_contact_authorized",
        metadata: {
          original_message_type: "service_complete",
          serviceRecordId: "record-1",
          templateKey: "service_complete",
        },
      }),
    );
    expect(result.sent).toBe(true);
  });

});
