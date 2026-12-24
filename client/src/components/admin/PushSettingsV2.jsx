// admin-ui-standard: v1
// Notification settings (Today → More, both staff roles). Office and Tech lanes, one row per alert: Ring, List or Off,
// saved on the tap (owner 2026-12-24). The server decides what each login sees and may set (services/alert-choices.js).
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Button, Switch, UiSurface, cn } from "../ui";
import AdminSectionNav from "./AdminSectionNav";
import AlertSoundButton from "./AlertSoundButton";
import { ensurePushSubscription, disablePush, isPushEnabled, sendTestPush } from "../../lib/push-subscribe.js";
import { isWavesAdminApp } from "../../native/platform";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const LEVEL_NAMES = { ring: "Ring", list: "List", off: "Off", all: "All", main: "Main" };

async function alertSettings(options) {
  const response = await fetch(`${API_BASE}/admin/push/alert-settings`, {
    ...options,
    headers: { Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`, "Content-Type": "application/json" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function SectionRow({ label, items, active, onPick, sub = false }) {
  return (
    <AdminSectionNav workspace items={items.map((item) => ({ key: item.name }))} active={active} label={label} className={cn("ui-workspace-nav", sub && "ui-workspace-subnav")}>
      {items.map(({ name }) => (
        <button key={name} type="button" aria-current={active === name ? "page" : undefined} onClick={() => onPick(name)} className="ui-workspace-nav-action u-focus-ring">
          {name}
        </button>
      ))}
    </AdminSectionNav>
  );
}

function LevelPicker({ row, disabled, onPick }) {
  return (
    <div role="radiogroup" aria-label={row.name} className="flex shrink-0 rounded-md bg-[var(--surface-hover)] p-0.5">
      {row.options.map((level) => (
        <label key={level} className={cn(
          "flex h-11 w-12 cursor-pointer items-center justify-center rounded-sm text-14 focus-within:outline focus-within:outline-2 focus-within:outline-[var(--waves-ocean)]",
          row.level === level ? "bg-[var(--waves-ocean)] font-medium text-[color:var(--surface-primary)]" : "text-ink-secondary",
        )}>
          <input type="radio" className="sr-only" name={`alert-${row.id}`} checked={row.level === level} disabled={disabled} onChange={() => onPick(row, level)} />
          {LEVEL_NAMES[level]}
        </label>
      ))}
    </div>
  );
}

function AlertRow({ row, disabled, onPick }) {
  const plays = row.sound && row.level === "ring";
  return (
    <li className="flex min-h-[60px] items-center gap-2 border-0 border-b border-solid border-[color:var(--border-default)] py-2 last:border-b-0">
      {plays && <AlertSoundButton sound={row.sound} alertName={row.name} />}
      {!plays && !row.about && <span className="w-11 shrink-0" />}
      <span className="min-w-0 flex-1 text-14 font-medium text-ink-primary [overflow-wrap:anywhere]">
        {row.name}
        {row.about && <span className="block text-14 font-normal text-ink-secondary first-letter:uppercase">{row.about}</span>}
      </span>
      <LevelPicker row={row} disabled={disabled} onPick={onPick} />
    </li>
  );
}

function AlertList({ rows, disabled, onPick }) {
  return (
    <ul className="m-0 list-none p-0">
      {rows.map((row) => <AlertRow key={row.id} row={row} disabled={disabled} onPick={onPick} />)}
    </ul>
  );
}

// Waves Admin (the iPhone app) registers its own notifications at sign-in; the browser switch cannot run there.
function DeviceCard({ onError }) {
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const inApp = isWavesAdminApp();
  useEffect(() => { isPushEnabled({ apiBase: API_BASE, verifyServer: true }).then(setOn); }, []);

  const run = async (work) => {
    setBusy(true);
    setNote("");
    onError("");
    try {
      await work();
    } catch (err) {
      onError(err.message || "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const toggle = (next) => run(async () => {
    await (next ? ensurePushSubscription : disablePush)({ apiBase: API_BASE });
    setOn(next);
  });
  const test = () => run(async () => {
    const result = await sendTestPush({ apiBase: API_BASE });
    setNote(result.sent ? "Sent" : "No phone or browser is set up to get alerts.");
  });

  return (
    <div className="flex flex-wrap items-center gap-3">
        <span className="min-w-0 flex-1 text-14 font-medium text-ink-primary">
          {inApp ? "This iPhone" : "This device"}
          {inApp && <span className="block font-normal text-ink-secondary">On and off is in iPhone Settings, Waves Admin, Notifications.</span>}
        </span>
        {note && <span role="status" className="text-14 text-ink-secondary">{note}</span>}
        <Button variant="primary" onClick={test} disabled={busy}>Test</Button>
        {!inApp && <Switch aria-label="Notifications on this device" checked={on} disabled={busy} onChange={toggle} />}
    </div>
  );
}

const withLevel = (lanes, id, level) => lanes.map((lane) => ({
  ...lane,
  sections: lane.sections.map((section) => ({
    ...section,
    alerts: section.alerts.map((row) => (row.id === id ? { ...row, level } : row)),
    groups: section.groups.map((row) => (row.id === id ? { ...row, level } : row)),
  })),
}));
const named = (items, name) => items.find((item) => item.name === name) || items[0];

function AlertLanes({ lanes, saving, onPick }) {
  const [laneName, setLaneName] = useState("");
  const [sectionName, setSectionName] = useState("");
  const lane = named(lanes, laneName);
  const section = named(lane.sections, sectionName);
  return (
    <>
      <div>
        {lanes.length > 1 && <SectionRow label="Alerts for" items={lanes} active={lane.name} onPick={setLaneName} />}
        <SectionRow label="Alert sections" sub={lanes.length > 1} items={lane.sections} active={section.name} onPick={setSectionName} />
      </div>
      <p className="text-14 text-ink-secondary">Ring: sound and banner. List: waits quietly in the bell. Off: nothing.</p>
      <AlertList rows={section.alerts} disabled={saving} onPick={onPick} />
      {section.groups.length > 0 && (
        <>
          <h3 className="text-16 font-semibold text-ink-primary">Bell only</h3>
          <p className="text-14 text-ink-secondary">No sound. All: every alert. Main: only the important ones.</p>
          <AlertList rows={section.groups} disabled={saving} onPick={onPick} />
        </>
      )}
    </>
  );
}

export default function PushSettingsV2() {
  const [lanes, setLanes] = useState(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const savedTimer = useRef(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setLanes((await alertSettings()).lanes);
    } catch {
      setLanes(null);
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
    return () => clearTimeout(savedTimer.current);
  }, [load]);

  // The tap shows at once. A save that fails, or never answered, reads the settings again, so the screen shows what holds.
  const pick = async (row, level) => {
    setSaving(true);
    setError("");
    setSaved(false);
    setLanes((current) => withLevel(current, row.id, level));
    try {
      await alertSettings({ method: "PUT", body: JSON.stringify({ id: row.id, level }) });
      setSaved(true);
      clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setSaved(false), 1500);
    } catch {
      setError(`Could not confirm the change to ${row.name}. This is what is saved now.`);
      await load();
    } finally {
      setSaving(false);
    }
  };

  return (
    <UiSurface id="notifications" density="touch" className="space-y-3 text-ui-body text-ink-primary">
      <h2 className="text-18 font-semibold text-ink-primary">Notifications</h2>
      <DeviceCard onError={setError} />
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {failed && <ActionFeedback error onRetry={load}>Could not load your alerts.</ActionFeedback>}
      {!lanes && !failed && <p role="status" className="text-14 text-ink-secondary">Loading</p>}
      {lanes && <AlertLanes lanes={lanes} saving={saving} onPick={pick} />}
      {saved && (
        <div role="status" className="pointer-events-none fixed bottom-[var(--admin-float-bottom,140px)] right-4 z-[300] rounded-md bg-[var(--text-primary)] px-4 py-2.5 text-14 font-medium text-[color:var(--surface-primary)] shadow-lg">Saved</div>
      )}
    </UiSurface>
  );
}
