import { useEffect, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { dayScriptApplies, ASKED_TIME_LABEL } from "./dayOnlyPromise";
import { AskedTimeBoxLegacy } from "./DayOnlyPromiseLegacy";
import { getAdminAuthToken, loadStaffOfflinePass } from "../../lib/adminAuth";
import { Checkbox, Field, Select } from "../ui";

const MOVE_CHOICES = [
  { value: "none", label: "Don\u2019t text \u2014 I already told them", hint: "Skips the move text. Day-before reminder still goes out." },
  { value: "agreed_time", label: "Text the agreed time & lock it", hint: "Includes this arrival window and locks this visit from auto-dispatch." },
  { value: "day_only", label: "Text the day only (flexible window)", hint: "Tells the customer we\u2019ll text their arrival window the day before." },
];

const CREATE_CHOICES = [
  { value: "agreed_time", label: "Agreed time \u2014 include it & lock it", hint: "Confirmation text names this arrival window and locks this visit from auto-dispatch." },
  { value: "day_only", label: "Day only \u2014 flexible window", hint: "Confirmation text names the day only; arrival window goes out the day before." },
];

const DAY_OVERRIDE_HINT = "Visit is today, tomorrow, or on the same day, so the text will include the arrival window.";

function firstWord(name) {
  return String(name || "").trim().split(/\s+/)[0] || "";
}

function sliceStr(val, len) {
  return val ? String(val).slice(0, len) : "";
}

function buildPreviewPayload(mode, choice, slot = {}, ctx = {}) {
  const s = slot || {};
  const c = ctx || {};
  return {
    kind: mode,
    serviceId: c.serviceId || null,
    customerId: c.customerId || null,
    firstName: c.firstName || "",
    serviceType: c.serviceType || "",
    date: sliceStr(s.date, 10),
    originalDate: sliceStr(s.originalDate, 10) || undefined,
    windowStart: sliceStr(s.start, 5),
    timePromiseMode: choice === "agreed_time" ? "agreed_time" : "day_only",
    reminder24hOn: s.reminder24hOn,
  };
}

function useSmsPreview(enabled, payload) {
  const [state, setState] = useState({ body: null, loading: false });
  const key = enabled && payload.date && payload.windowStart ? JSON.stringify(payload) : "";

  useEffect(() => {
    if (!key) {
      setState({ body: null, loading: false });
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setState((prev) => ({ ...prev, loading: true }));
      adminFetch("/admin/schedule/sms-preview", { method: "POST", body: key })
        .then((res) => !cancelled && setState({ body: res?.body || null, loading: false }))
        .catch(() => !cancelled && setState({ body: null, loading: false }));
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key]);

  return state;
}

function ChoiceRow({ idPrefix, opt, selected, disabled, note, onSelect }) {
  return (
    <label
      htmlFor={`${idPrefix}-${opt.value}`}
      style={{
        display: "flex", alignItems: "flex-start", gap: 10, padding: "10px 12px", minHeight: 44,
        borderRadius: 6, border: selected ? "1.5px solid #18181B" : "1px solid #E4E4E7",
        background: selected ? "#FFFFFF" : "#FAFAFA", cursor: disabled ? "default" : "pointer",
      }}
    >
      <input
        id={`${idPrefix}-${opt.value}`}
        type="radio"
        name={`${idPrefix}-choice`}
        value={opt.value}
        checked={selected}
        disabled={disabled}
        onChange={onSelect}
        style={{ width: 18, height: 18, marginTop: 2, accentColor: "#18181B", flexShrink: 0 }}
      />
      <span style={{ minWidth: 0 }}>
        <span style={{ display: "block", fontSize: 14, fontWeight: 500, color: "#18181B" }}>{opt.label}</span>
        <span style={{ display: "block", fontSize: 13, color: "#71717A", marginTop: 2, lineHeight: 1.35 }}>{note}</span>
      </span>
    </label>
  );
}

function PreviewBox({ idPrefix, loading, body }) {
  return (
    <div
      data-testid={`${idPrefix}-preview`}
      style={{ marginTop: 10, padding: "10px 12px", borderRadius: 6, border: "1px solid #E4E4E7", background: "#FFFFFF" }}
    >
      <div style={{ fontSize: 12, fontWeight: 600, color: "#71717A", textTransform: "uppercase", letterSpacing: "0.03em", marginBottom: 4 }}>
        Outgoing text preview
      </div>
      {loading ? (
        <div style={{ fontSize: 14, color: "#71717A" }}>Loading exact text...</div>
      ) : body ? (
        <div style={{ fontSize: 14, color: "#18181B", whiteSpace: "pre-line", lineHeight: 1.45, overflowWrap: "anywhere" }}>{body}</div>
      ) : (
        <div style={{ fontSize: 14, color: "#71717A" }}>Pick a date and time to preview the outgoing text.</div>
      )}
    </div>
  );
}

export default function TimePromiseChoice({
  idPrefix = "time-promise",
  mode = "move",
  choice,
  onChoice,
  disabled = false,
  slot = null,
  previewContext = null,
}) {
  const isCreate = mode === "create";
  const options = isCreate ? CREATE_CHOICES : MOVE_CHOICES;
  const showPreview = isCreate || choice === "agreed_time" || choice === "day_only";
  const dayApplies = slot ? dayScriptApplies(slot) : true;
  const preview = useSmsPreview(showPreview, buildPreviewPayload(mode, choice, slot, previewContext));

  return (
    <fieldset
      data-testid={`${idPrefix}-group`}
      style={{ border: "1px solid #E4E4E7", borderRadius: 8, padding: 12, margin: "0 0 14px 0", background: "#FAFAFA" }}
    >
      <legend style={{ fontSize: 14, fontWeight: 600, color: "#18181B", padding: "0 4px" }}>
        {isCreate ? "Time promise in confirmation text" : "Did we agree on a time? (outgoing text)"}
      </legend>
      <div style={{ display: "grid", gap: 8, marginTop: 6 }}>
        {options.map((opt) => (
          <ChoiceRow
            key={opt.value}
            idPrefix={idPrefix}
            opt={opt}
            selected={choice === opt.value}
            disabled={disabled}
            note={opt.value === "day_only" && !dayApplies ? DAY_OVERRIDE_HINT : opt.hint}
            onSelect={() => onChoice?.(opt.value)}
          />
        ))}
      </div>
      {showPreview && <PreviewBox idPrefix={idPrefix} loading={preview.loading} body={preview.body} />}
    </fieldset>
  );
}

function applyMoveChoice(next, setNotificationType, setCustomerAskedTime) {
  if (next === "none") {
    setNotificationType("none");
    return;
  }
  setNotificationType("sms");
  setCustomerAskedTime(next === "agreed_time");
}

function previewContextForService(service, serviceTypeOverride) {
  return {
    serviceId: service.id,
    customerId: service.customerId || service.customer_id,
    firstName: firstWord(service.customerName),
    serviceType: serviceTypeOverride || service.serviceType,
  };
}

export function EditMoveNotificationSection({
  service, form, seriesPreview, reminder24hOn, notificationType, setNotificationType,
  customerAskedTime, setCustomerAskedTime, saving, colors, labelStyle, inputStyle,
}) {
  const slot = { date: form.scheduledDate, start: form.windowStart, reminder24hOn, originalDate: service.scheduledDate };
  if (service.saveTimePromiseGuard === true) {
    const mode = seriesPreview?.preview?.willMoveSeries ? "series_move" : "move";
    const choice = notificationType !== "sms" ? "none" : (customerAskedTime ? "agreed_time" : "day_only");
    return (
      <TimePromiseChoice
        idPrefix="edit-appt-time-promise"
        mode={mode}
        choice={choice}
        onChoice={(next) => applyMoveChoice(next, setNotificationType, setCustomerAskedTime)}
        disabled={saving}
        slot={slot}
        previewContext={previewContextForService(service, form.serviceType)}
      />
    );
  }
  return (
    <>
      <AskedTimeBoxLegacy id="edit-appt-asked-time" checked={customerAskedTime} onChange={setCustomerAskedTime} disabled={saving} colors={colors} style={{ marginBottom: 14 }} slot={slot} />
      <div style={{ marginBottom: 14 }}>
        <label style={labelStyle}>Client booking notifications</label>
        <select value={notificationType} onChange={(e) => setNotificationType(e.target.value)} className="font-medium" style={inputStyle}>
          <option value="none">Don&rsquo;t send a notification</option>
          <option value="sms">Text message</option>
        </select>
        <div style={{ fontSize: 12, color: colors.muted, marginTop: 6 }}>
          This save moves the appointment. This controls the immediate reschedule text; automated reminders will follow the new appointment time.
        </div>
      </div>
    </>
  );
}

export function RescheduleNotificationSection({
  service, notificationType, setNotificationType, customerAskedTime, setCustomerAskedTime,
  sending, showManual, manualDate, manualTime, options,
}) {
  if (service.saveTimePromiseGuard === true) {
    const choice = notificationType !== "sms" ? "none" : (customerAskedTime ? "agreed_time" : "day_only");
    const picked = showManual && manualDate;
    const slot = {
      date: picked ? manualDate : (options?.[0]?.date || ""),
      start: picked ? manualTime : (options?.[0]?.suggestedWindow?.start || ""),
      originalDate: service.scheduledDate,
      reminder24hOn: service.reminder24hOn,
    };
    return (
      <TimePromiseChoice
        idPrefix="reschedule-time-promise"
        mode={service.isRecurring ? "series_move" : "move"}
        choice={choice}
        onChoice={(next) => applyMoveChoice(next, setNotificationType, setCustomerAskedTime)}
        disabled={sending}
        slot={slot}
        previewContext={previewContextForService(service)}
      />
    );
  }
  return (
    <>
      <Field label="Client booking notifications" help="This controls the immediate reschedule text. Automated reminders will follow the new appointment time.">
        <Select value={notificationType} onChange={(event) => setNotificationType(event.target.value)} disabled={sending}>
          <option value="none">Don&rsquo;t send a notification</option>
          <option value="sms">Text message</option>
        </Select>
      </Field>
      <div>
        <Checkbox
          id="reschedule-asked-time"
          label={ASKED_TIME_LABEL}
          checked={customerAskedTime === true}
          onChange={(event) => setCustomerAskedTime?.(event.target.checked)}
          disabled={sending}
        />
      </div>
    </>
  );
}

export function CreateTimePromiseSection({ checked, onChange, disabled, colors, slot, customer, services }) {
  const guarded = loadStaffOfflinePass(getAdminAuthToken())?.saveTimePromiseGuardEnabled === true;
  if (!guarded) {
    return <AskedTimeBoxLegacy id="new-appt-asked-time" checked={checked} onChange={onChange} disabled={disabled} colors={colors} slot={slot} />;
  }
  return (
    <TimePromiseChoice
      idPrefix="new-appt-time-promise"
      mode="create"
      choice={checked ? "agreed_time" : "day_only"}
      onChoice={(next) => onChange(next === "agreed_time")}
      disabled={disabled}
      slot={slot}
      previewContext={{
        customerId: customer?.id || null,
        firstName: customer?.first_name || firstWord(customer?.name),
        serviceType: services?.[0]?.name || "",
      }}
    />
  );
}
