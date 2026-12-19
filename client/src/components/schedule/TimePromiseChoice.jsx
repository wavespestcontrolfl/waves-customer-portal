import { useEffect, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { dayScriptApplies, ASKED_TIME_LABEL } from "./dayOnlyPromise";
import { AskedTimeBoxLegacy } from "./DayOnlyPromiseLegacy";
import { isCollectivePreview } from "./seriesMove";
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
const PICK_PROMPT = "Select one option above before saving.";

export function isCreateGuardEnabled() {
  return loadStaffOfflinePass(getAdminAuthToken())?.saveTimePromiseGuardEnabled === true;
}

export function moveTimePromiseBlocked({ service, moveNotifyOffered, picked }) {
  return service?.saveTimePromiseGuard === true && Boolean(moveNotifyOffered) && !picked;
}

export function rescheduleTimePromiseBlocked({ service, picked }) {
  return service?.saveTimePromiseGuard === true && !picked;
}

export function buildRescheduleTimePromiseProps({ service, sending, picked, setPicked }) {
  const blocked = rescheduleTimePromiseBlocked({ service, picked });
  return {
    picked,
    onPicked: () => setPicked(true),
    actionDisabled: Boolean(sending) || blocked,
  };
}

export function submitRescheduleBlocked(alreadySending, service, picked) {
  return Boolean(alreadySending) || rescheduleTimePromiseBlocked({ service, picked });
}

export function createTimePromiseBlocked({ sendSms, timeChosen, newCallerBookMode, picked }) {
  return isCreateGuardEnabled() && !newCallerBookMode && Boolean(timeChosen) && Boolean(sendSms) && !picked;
}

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
    serviceType: c.serviceType || "", comboMove: c.comboMove || undefined,
    date: sliceStr(s.date, 10),
    originalDate: sliceStr(s.originalDate, 10) || undefined,
    windowStart: sliceStr(s.start, 5),
    timePromiseMode: choice === "agreed_time" ? "agreed_time" : "day_only",
    reminder24hOn: s.reminder24hOn,
  };
}

function useSmsPreview(enabled, payload) {
  const [state, setState] = useState({ body: null, disabled: false, loading: false });
  const key = enabled && payload.date && payload.windowStart ? JSON.stringify(payload) : "";

  useEffect(() => {
    if (!key) {
      setState({ body: null, disabled: false, loading: false });
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setState((prev) => ({ ...prev, loading: true }));
      adminFetch("/admin/schedule/sms-preview", { method: "POST", body: key })
        .then((res) => !cancelled && setState({ body: res?.body || null, disabled: res?.disabled === true, loading: false }))
        .catch(() => !cancelled && setState({ body: null, disabled: false, loading: false }));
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

function PreviewBox({ idPrefix, loading, body, disabled = false, label = "Outgoing text preview" }) {
  let content = <div style={{ fontSize: 14, color: "#71717A" }}>Pick a date and time to preview the outgoing text.</div>;
  if (loading) content = <div style={{ fontSize: 14, color: "#71717A" }}>Loading exact text...</div>;
  else if (body) content = <div style={{ fontSize: 14, color: "#18181B", whiteSpace: "pre-line", lineHeight: 1.45, overflowWrap: "anywhere" }}>{body}</div>;
  else if (disabled) content = <div style={{ fontSize: 14, color: "#71717A" }}>No outgoing text will send because this SMS template is disabled.</div>;
  return (
    <div
      data-testid={`${idPrefix}-preview`}
      style={{ marginTop: 10, padding: "10px 12px", borderRadius: 6, border: "1px solid #E4E4E7", background: "#FFFFFF" }}
    >
      <div style={{ fontSize: 12, fontWeight: 600, color: "#71717A", textTransform: "uppercase", letterSpacing: "0.03em", marginBottom: 4 }}>
        {label}
      </div>
      {content}
    </div>
  );
}

function SkipTextLockRow({ idPrefix, checked, onChange, disabled }) {
  return (
    <label
      htmlFor={`${idPrefix}-lock`}
      style={{
        display: "flex", alignItems: "center", gap: 8, marginTop: 8, padding: "8px 10px",
        borderRadius: 6, border: "1px solid #E4E4E7", background: "#FFFFFF", cursor: disabled ? "default" : "pointer",
      }}
    >
      <input
        id={`${idPrefix}-lock`}
        type="checkbox"
        checked={Boolean(checked)}
        disabled={disabled}
        onChange={(e) => onChange?.(e.target.checked)}
        style={{ width: 16, height: 16, accentColor: "#18181B", flexShrink: 0 }}
      />
      <span style={{ fontSize: 13, color: "#18181B" }}>
        Lock this arrival window from auto-dispatch (we agreed on this time)
      </span>
    </label>
  );
}

function choiceNote(opt, dayApplies) {
  return opt.value === "day_only" && !dayApplies ? DAY_OVERRIDE_HINT : opt.hint;
}

function resolveChoiceFlags(props) {
  const isCreate = props.mode === "create";
  const choice = props.choice;
  return {
    isCreate,
    options: isCreate ? CREATE_CHOICES : MOVE_CHOICES,
    legend: isCreate ? "Time promise in confirmation text" : "Did we agree on a time? (outgoing text)",
    showPreview: !props.hidePreview && (choice === "agreed_time" || choice === "day_only"),
    showSkipLock: !isCreate && choice === "none" && Boolean(props.onLockChange),
    showRequired: Boolean(props.requireSelection) && !choice,
    dayApplies: props.slot ? dayScriptApplies(props.slot) : true,
  };
}

export default function TimePromiseChoice(props) {
  const idPrefix = props.idPrefix || "time-promise";
  const mode = props.mode || "move";
  const { options, legend, showPreview, showSkipLock, showRequired, dayApplies } = resolveChoiceFlags(props);
  const preview = useSmsPreview(showPreview, buildPreviewPayload(mode, props.choice, props.slot, props.previewContext));

  return (
    <fieldset
      data-testid={`${idPrefix}-group`}
      style={{ border: "1px solid #E4E4E7", borderRadius: 8, padding: 12, margin: "0 0 14px 0", background: "#FAFAFA" }}
    >
      <legend style={{ fontSize: 14, fontWeight: 600, color: "#18181B", padding: "0 4px" }}>{legend}</legend>
      <div style={{ display: "grid", gap: 8, marginTop: 6 }}>
        {options.map((opt) => (
          <ChoiceRow
            key={opt.value}
            idPrefix={idPrefix}
            opt={opt}
            selected={props.choice === opt.value}
            disabled={Boolean(props.disabled)}
            note={choiceNote(opt, dayApplies)}
            onSelect={() => props.onChoice?.(opt.value)}
          />
        ))}
      </div>
      {showSkipLock && <SkipTextLockRow idPrefix={idPrefix} checked={props.lockChecked} onChange={props.onLockChange} disabled={props.disabled} />}
      {showRequired && <div data-testid={`${idPrefix}-required`} style={{ fontSize: 13, color: "#52525B", marginTop: 8 }}>{PICK_PROMPT}</div>}
      {showPreview && <PreviewBox idPrefix={idPrefix} loading={preview.loading} body={preview.body} disabled={preview.disabled} />}
    </fieldset>
  );
}

function applyMoveChoice(next, setNotificationType, setCustomerAskedTime, onPicked) {
  onPicked?.();
  if (next === "none") {
    setNotificationType("none");
    setCustomerAskedTime(false);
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
  customerAskedTime, setCustomerAskedTime, saving, comboMove, colors, labelStyle, inputStyle,
  picked = true, onPicked = null,
}) {
  const slot = { date: form.scheduledDate, start: form.windowStart, reminder24hOn, originalDate: service.scheduledDate };
  if (service.saveTimePromiseGuard === true) {
    const mode = isCollectivePreview(seriesPreview?.preview) ? "series_move" : "move";
    const resolvedChoice = notificationType !== "sms" ? "none" : (customerAskedTime ? "agreed_time" : "day_only");
    return (
      <TimePromiseChoice
        idPrefix="edit-appt-time-promise"
        mode={mode}
        choice={picked ? resolvedChoice : ""}
        onChoice={(next) => applyMoveChoice(next, setNotificationType, setCustomerAskedTime, onPicked)}
        disabled={saving}
        slot={slot}
        previewContext={{ ...previewContextForService(service, form.serviceType), comboMove }}
        lockChecked={customerAskedTime}
        onLockChange={setCustomerAskedTime}
        requireSelection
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

function resolveSlotInput({ seriesConfirm, option, date, start, service }) {
  if (seriesConfirm?.body) {
    return {
      date: seriesConfirm.body.newDate,
      start: seriesConfirm.body.newWindow?.start || service?.windowStart || "",
      isSeries: isCollectivePreview(seriesConfirm.preview),
    };
  }
  if (option) {
    return { date: option.date, start: option.suggestedWindow?.start || "", isSeries: false };
  }
  return { date, start, isSeries: false };
}

export function RescheduleSlotPreview({
  service, notificationType, customerAskedTime, seriesConfirm = null, option = null, date = "", start = "",
  idPrefix = "reschedule-slot", label = "Outgoing text preview",
}) {
  const svc = service || {};
  const resolved = resolveSlotInput({ seriesConfirm, option, date, start, service: svc });
  const active = svc.saveTimePromiseGuard === true && notificationType === "sms" && Boolean(resolved.date) && Boolean(resolved.start);
  const mode = resolved.isSeries ? "series_move" : "move";
  const choice = customerAskedTime ? "agreed_time" : "day_only";
  const slot = { date: resolved.date, start: resolved.start, originalDate: svc.scheduledDate, reminder24hOn: svc.reminder24hOn };
  const preview = useSmsPreview(active, buildPreviewPayload(mode, choice, slot, previewContextForService(svc)));
  if (!active) return null;
  return <PreviewBox idPrefix={idPrefix} loading={preview.loading} body={preview.body} disabled={preview.disabled} label={label} />;
}

export function RescheduleNotificationSection({
  service, notificationType, setNotificationType, customerAskedTime, setCustomerAskedTime, sending,
  timePromise = null,
}) {
  if (service.saveTimePromiseGuard === true) {
    const picked = timePromise ? timePromise.picked : true;
    const resolvedChoice = notificationType !== "sms" ? "none" : (customerAskedTime ? "agreed_time" : "day_only");
    return (
      <TimePromiseChoice
        idPrefix="reschedule-time-promise"
        mode="move"
        choice={picked ? resolvedChoice : ""}
        onChoice={(next) => applyMoveChoice(next, setNotificationType, setCustomerAskedTime, timePromise?.onPicked)}
        disabled={sending}
        hidePreview
        lockChecked={customerAskedTime}
        onLockChange={setCustomerAskedTime}
        requireSelection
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

function formatCreateServiceLabel(services) {
  const names = [...new Set((Array.isArray(services) ? services : []).map((s) => String(s?.name || "").trim()).filter(Boolean))];
  if (names.length <= 1) return names[0] || "";
  if (names.length === 2) return `${names[0]} & ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
}

function createPreviewContext(customer, services) {
  const c = customer || {};
  return {
    customerId: c.id || null,
    firstName: c.first_name || firstWord(c.name),
    serviceType: formatCreateServiceLabel(services),
  };
}

export function CreateTimePromiseSection({
  checked, onChange, disabled, colors, slot, customer, services, sendSms = true, picked = true, onPicked = null,
}) {
  if (!isCreateGuardEnabled()) {
    return <AskedTimeBoxLegacy id="new-appt-asked-time" checked={checked} onChange={onChange} disabled={disabled} colors={colors} slot={slot} />;
  }
  if (!sendSms) {
    return (
      <div data-testid="new-appt-time-promise-sms-off" style={{ marginBottom: 14 }}>
        <SkipTextLockRow idPrefix="new-appt-time-promise" checked={checked} onChange={onChange} disabled={disabled} />
        <div style={{ fontSize: 12, color: "#71717A", marginTop: 4 }}>
          Confirmation SMS is off — this only controls whether auto-dispatch can move this time.
        </div>
      </div>
    );
  }
  const resolvedChoice = checked ? "agreed_time" : "day_only";
  return (
    <TimePromiseChoice
      idPrefix="new-appt-time-promise"
      mode="create"
      choice={picked ? resolvedChoice : ""}
      onChoice={(next) => { onPicked?.(); onChange(next === "agreed_time"); }}
      disabled={disabled}
      slot={slot}
      requireSelection
      previewContext={createPreviewContext(customer, services)}
    />
  );
}

export function createSaveBlocked({ tierCatalogBlocksSave, sendSms, timeChosen, newCallerBookMode, timePromisePicked }) {
  return Boolean(tierCatalogBlocksSave) || createTimePromiseBlocked({ sendSms, timeChosen, newCallerBookMode, picked: timePromisePicked });
}

export function canSubmitWithTimePromise({
  baseOk, discountSaveBlockedReason, previewConfirming, previewGroupError,
  tierCatalogBlocksSave, sendSms, timeChosen, newCallerBookMode, timePromisePicked,
}) {
  return Boolean(baseOk) && !discountSaveBlockedReason && !previewConfirming && !previewGroupError
    && !createSaveBlocked({ tierCatalogBlocksSave, sendSms, timeChosen, newCallerBookMode, timePromisePicked });
}

export function editMoneyPreviewBlocked({
  timePromiseBlocksSave, moneyPreviewLoading, moneyPreviewFresh, previewErroredForLatest, saveTouchesMoney,
}) {
  return Boolean(timePromiseBlocksSave) || Boolean(moneyPreviewLoading)
    || (!moneyPreviewFresh && !(previewErroredForLatest && !saveTouchesMoney));
}

export function editTakePaymentBlocked({ timePromiseBlocksSave, moneyPreviewLoading, moneyPreviewFresh }) {
  return Boolean(timePromiseBlocksSave) || Boolean(moneyPreviewLoading) || !moneyPreviewFresh;
}
