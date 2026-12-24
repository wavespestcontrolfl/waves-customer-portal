// Spoken alerts in the glasses (server spoken-alert-push.js): the on/off switch and today's list, each alert with what
// the iPhone did with it and a "Not useful" button. Shown only to a staff member whose iPhone can speak.
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Switch } from "../ui";
import { adminFetch } from "../../lib/adminFetch";
import { formatETTime } from "../../lib/timezone";
import { RECEIPTS_SAVED_EVENT } from "../../native/wavesAdminPush";

const TOPIC = {
  way_in: "getting in", bill: "a bill or a price", pet: "a pet", work: "the work", time: "the time", about_photo: "a photo",
};
const HOUSE = { pet: "pets", way_in: "the way in", parking: "parking", promise: "a promise", house_note: "the house" };
const OUTCOME = {
  sending: "Sent to the phone",
  sent: "Sent to the phone, no answer yet",
  spoken: "Spoken",
  repeat: "Already heard",
  not_sent: "Not sent, Apple refused it",
  expired: "Not spoken, it came too late",
  driving: "Not spoken, the truck was moving",
  no_motion: "Not spoken, the phone could not tell if you were parked",
  no_glasses: "Not spoken, the glasses were not connected",
  busy: "Not spoken, you were on a call or recording",
};

const PHRASE = {
  text: (code) => (code === "photo" ? "a photo" : `text${TOPIC[code] ? ` about ${TOPIC[code]}` : ""}`),
  call: () => "missed call",
  report: () => "report not sent",
  house: (code) => HOUSE[code] || "house note",
};

// One line per customer: "Jane Doe: text about getting in, notes on pets, parking".
function linesOf(items) {
  const byName = new Map();
  for (const { kind, code, name } of items) {
    const who = name || "A customer";
    const said = byName.get(who) || [];
    const phrase = PHRASE[kind]?.(code) || kind;
    byName.set(who, [...said, kind === "house" && !said.some((one) => one.startsWith("notes on ")) ? `notes on ${phrase}` : phrase]);
  }
  return [...byName].map(([who, phrases]) => `${who}: ${phrases.join(", ")}`);
}

function saved(response) {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function SpokenRow({ alert, busy, onMark }) {
  return (
    <li className="py-3 border-0 border-t border-solid border-[color:var(--border-default)] text-14 text-ink-primary">
      <div className="text-ink-secondary">{formatETTime(alert.at)} · {OUTCOME[alert.outcome] || alert.outcome}</div>
      {linesOf(alert.items).map((line) => <div key={line} className="[overflow-wrap:anywhere]">{line}</div>)}
      {alert.outcome === "spoken" && (
        <div className="mt-2 flex items-center gap-3">
          {alert.notUseful && <span>Marked not useful</span>}
          <Button variant="primary" disabled={busy} onClick={() => onMark(alert)}>{alert.notUseful ? "Undo" : "Not useful"}</Button>
        </div>
      )}
    </li>
  );
}

export default function SpokenAlertsCard() {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Only the latest read counts: an older one can arrive after a save and would put the old value back.
  const reads = useRef(0);
  const load = useCallback(async () => {
    const mine = reads.current += 1;
    const next = await saved(await adminFetch("/admin/push/spoken"));
    if (mine === reads.current) setState(next);
  }, []);
  // A card that cannot load stays away; the rest of the settings page works without it.
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible") load().catch(() => {}); };
    refresh();
    window.addEventListener(RECEIPTS_SAVED_EVENT, refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener(RECEIPTS_SAVED_EVENT, refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  // The switch and the button show what the server saved, never what was only tapped. `apply` puts the saved value on
  // the screen at once, so a reload that fails afterwards cannot leave the old one there.
  const save = async (send, apply) => {
    setBusy(true);
    setError("");
    try {
      await saved(await send());
      setState(apply);
      load().catch(() => {});
    } catch {
      setError("That was not saved. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const turn = (on) => save(() => adminFetch("/admin/push/spoken", { method: "PUT", body: { on } }), (now) => ({ ...now, on }));
  const mark = ({ id, notUseful }) => save(
    () => adminFetch(`/admin/push/spoken/${id}/not-useful`, { method: "PUT", body: { notUseful: !notUseful } }),
    (now) => ({ ...now, today: now.today.map((alert) => (alert.id === id ? { ...alert, notUseful: !notUseful } : alert)) }),
  );

  if (!state?.available) return null;
  return (
    <section aria-label="Spoken alerts" className="p-3 mb-4 bg-[var(--surface-hover)] border-hairline border-[color:var(--border-default)] rounded-md">
      <div className="flex items-center justify-between gap-3">
        <div className="text-14 font-medium text-ink-primary">Spoken alerts in the glasses</div>
        <Switch aria-label="Spoken alerts in the glasses" checked={state.on} disabled={busy}
          className="aria-checked:!bg-[var(--waves-ocean)] aria-checked:[&>span]:!bg-[var(--surface-primary)]"
          onChange={turn} />
      </div>
      <p className="text-14 text-ink-secondary mt-1">
        Texts and missed calls from today&apos;s customers, house notes and open reports. Only while the truck is parked.
      </p>
      {error && <p role="alert" className="mt-2 text-14 text-alert-fg">{error}</p>}
      {(state.on || state.today.length > 0) && <div className="mt-3 text-14 font-medium text-ink-primary">Today</div>}
      {state.on && !state.today.length && <p className="mt-1 text-14 text-ink-secondary">Nothing yet.</p>}
      <ul className="mt-2 p-0 list-none">{state.today.map((alert) => (
        <SpokenRow key={alert.id} alert={alert} busy={busy} onMark={mark} />
      ))}</ul>
    </section>
  );
}
