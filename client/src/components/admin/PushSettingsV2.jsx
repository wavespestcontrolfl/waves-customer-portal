// admin-ui-standard: v1
// Notification settings (the bell's gear, both staff roles). Office and Tech lanes, one row per alert: Ring, List or Off,
// saved on the tap, and one switch for all of them (owner 2026-12-24). No text explains a control here (owner 2026-12-24). The server decides what each login sees and may set (services/alert-choices.js).
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Switch, UiSurface, cn } from "../ui";
import AdminSectionNav from "./AdminSectionNav";
import AlertSoundButton from "./AlertSoundButton";
import { ensurePushSubscription } from "../../lib/push-subscribe.js";
import { isWavesAdminApp } from "../../native/platform";
import SpokenAlertsCard from "./SpokenAlertsCard";
import GlassesCommandsCard from "./GlassesCommandsCard";
import GlassesAlertsCard from "./GlassesAlertsCard";
import { requestReason } from "../../lib/requestReason";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const LEVEL_NAMES = { ring: "Ring", list: "List", off: "Off", all: "All", main: "Main" };

async function alertSettings(options) {
  const response = await fetch(`${API_BASE}/admin/push/alert-settings`, {
    ...options,
    headers: { Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`, "Content-Type": "application/json" },
  });
  if (!response.ok) throw new Error(requestReason("", response.status, options.method));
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
      <span className="min-w-0 flex-1 text-14 font-medium text-ink-primary [overflow-wrap:anywhere]">{row.name}</span>
      {plays && <AlertSoundButton sound={row.sound} alertName={row.name} />}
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
      <AlertList rows={section.alerts} disabled={saving} onPick={onPick} />
      {section.groups.length > 0 && (
        <>
          <h3 className="text-16 font-semibold text-ink-primary">Bell only</h3>
          <AlertList rows={section.groups} disabled={saving} onPick={onPick} />
        </>
      )}
    </>
  );
}

// Each part decides for itself whether this phone and login have it. With none of them, the title stays away too.
function WavesVision({ spoken }) {
  return (
    <div className="[&:not(:has(section))]:hidden">
      <h3 className="text-16 font-semibold text-ink-primary">Waves Vision</h3>
      {spoken && <SpokenAlertsCard />}
      <GlassesCommandsCard />
      <GlassesAlertsCard />
    </div>
  );
}

export default function PushSettingsV2() {
  const [lanes, setLanes] = useState(null);
  const [on, setOn] = useState(true);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const savedTimer = useRef(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const settings = await alertSettings();
      setOn(settings.on);
      setLanes(settings.lanes);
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
  const save = async (row, level, show) => {
    setSaving(true);
    setError("");
    setSaved(false);
    show();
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

  const pick = (row, level) => save(row, level, () => setLanes((current) => withLevel(current, row.id, level)));
  // Turning on also signs this browser up; Waves Admin (the iPhone app) signs itself up. The sign-up starts in the tap itself,
  // before the save: Safari shows its permission question only then. A browser that says no keeps the rest on.
  const turnAll = async (next) => {
    const signUp = next && !isWavesAdminApp() ? ensurePushSubscription({ apiBase: API_BASE }).then(() => "", (err) => err.message) : "";
    await save({ id: "all", name: "all alerts" }, next ? "ring" : "off", () => setOn(next));
    const refused = await signUp;
    if (refused) setError(refused);
  };

  return (
    <UiSurface id="notifications" density="touch" className="space-y-3 text-ui-body text-ink-primary">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <h2 className="text-18 font-semibold text-ink-primary">Notifications</h2>
        {lanes && <Switch aria-label="All notifications" checked={on} disabled={saving} onChange={turnAll} />}
      </div>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {failed && <ActionFeedback error onRetry={load}>Could not load your alerts.</ActionFeedback>}
      {!lanes && !failed && <p role="status" className="text-14 text-ink-secondary">Loading</p>}
      <WavesVision spoken={Boolean(lanes) && on} />
      {lanes && on && <AlertLanes lanes={lanes} saving={saving} onPick={pick} />}
      {saved && (
        <div role="status" className="pointer-events-none fixed bottom-[var(--admin-float-bottom,140px)] right-4 z-[300] rounded-md bg-[var(--text-primary)] px-4 py-2.5 text-14 font-medium text-[color:var(--surface-primary)] shadow-lg">Saved</div>
      )}
    </UiSurface>
  );
}
