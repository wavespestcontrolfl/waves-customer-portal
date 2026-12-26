// The alerts the Waves Admin app raises for the glasses: one switch each, saved on this iPhone. Only in an app that has them.
import { useEffect, useState } from "react";
import { Switch } from "../ui";
import { glassesAlerts } from "../../native/wavesAdminGlasses";

const ALERTS = [
  ["battery", "Low battery"], ["heat", "Too hot"], ["charge", "Off and not charging"],
  ["lastStop", "Charge after the last stop"], ["update", "Update needed"], ["leftBehind", "Left behind"],
];

export default function GlassesAlertsCard() {
  const [alerts, setAlerts] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { glassesAlerts().then(setAlerts).catch(() => {}); }, []);

  // The switch shows what the iPhone saved, never what was only tapped.
  const turn = async (id, on) => {
    setBusy(true);
    const saved = await glassesAlerts(id, on);
    if (saved) setAlerts(saved);
    setError(saved ? "" : "That was not saved. Try again.");
    setBusy(false);
  };

  if (!alerts) return null;
  return (
    <section aria-label="Waves Vision" className="text-14">
      <h3 className="text-16 font-semibold text-ink-primary">Waves Vision</h3>
      {error && <p role="alert" className="mt-2 text-14 text-alert-fg">{error}</p>}
      {ALERTS.map(([id, name]) => (
        <div key={id} className="flex min-h-11 items-center justify-between gap-3 text-ink-primary">
          <span className="font-medium">{name}</span>
          <Switch aria-label={name} checked={alerts[id] === true} disabled={busy}
            className="aria-checked:!bg-[var(--waves-ocean)] aria-checked:[&>span]:!bg-[var(--surface-primary)]" onChange={(on) => turn(id, on)} />
        </div>
      ))}
    </section>
  );
}
