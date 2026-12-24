// Commands from the glasses with the iPhone locked (native/wavesAdminGlassesPass.js): the switch, only in an app that
// takes them, and the other iPhones that have it, on any screen, so a lost one can be shut out.
import { useCallback, useEffect, useState } from "react";
import { Button, Switch } from "../ui";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDate } from "../../lib/timezone";
import { takesGlassesCommands } from "../../native/wavesAdminGlasses";
import { endGlassesPass, renewGlassesPass } from "../../native/wavesAdminGlassesPass";

async function readPhones() {
  const response = await adminFetch("/admin/glasses/passes");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()).phones;
}

export default function GlassesCommandsCard() {
  const [state, setState] = useState(null); // { inApp, phones }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    const [phones, inApp] = await Promise.all([readPhones(), takesGlassesCommands()]);
    setState({ phones, inApp });
  }, []);
  // Not for this login, switched off or not reachable: the card stays away.
  useEffect(() => { load().catch(() => {}); }, [load]);

  // The switch shows what the server has, never what was only tapped.
  const save = async (change) => {
    setBusy(true);
    setError("");
    try {
      const problem = await change();
      await load();
      if (problem) setError(problem);
    } catch {
      setError("That was not saved. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const turn = (on) => save(async () => {
    if (!on) return endGlassesPass();
    return await renewGlassesPass({ on: true }) ? "" : "Sign out and in again, then turn this on.";
  });
  const shutOut = (id) => save(async () => {
    const response = await adminFetch(`/admin/glasses/passes/${id}`, { method: "DELETE" });
    if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
  });

  const others = state?.phones.filter((phone) => !phone.thisPhone) || [];
  if (!state?.inApp && !others.length) return null;
  return (
    <section aria-label="Commands from the glasses" className="p-3 mb-4 bg-[var(--surface-hover)] border-hairline border-[color:var(--border-default)] rounded-md">
      <div className="flex items-center justify-between gap-3">
        <div className="text-14 font-medium text-ink-primary">Commands from the glasses</div>
        {state.inApp && (
          <Switch aria-label="Commands from the glasses" checked={state.phones.some((phone) => phone.thisPhone)} disabled={busy}
            className="aria-checked:!bg-[var(--waves-ocean)] aria-checked:[&>span]:!bg-[var(--surface-primary)]" onChange={turn} />
        )}
      </div>
      {state.inApp && (
        <div className="text-14 text-ink-secondary mt-1">
          Hold the photo button and talk, even with this iPhone locked.
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-14 text-alert-fg">{error}</p>}
      <ul className="m-0 p-0 list-none">{others.map((phone) => (
        <li key={phone.id} className="mt-3 flex items-center justify-between gap-3 text-14 text-ink-primary">
          <span>On {state.inApp ? "another" : "an"} iPhone since {formatETDate(phone.since, { month: "short", day: "numeric", year: undefined })}</span>
          <Button variant="secondary" className="shrink-0 whitespace-nowrap" disabled={busy} onClick={() => shutOut(phone.id)}>Turn off</Button>
        </li>
      ))}</ul>
    </section>
  );
}
