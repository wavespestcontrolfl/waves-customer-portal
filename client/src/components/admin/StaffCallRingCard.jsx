import { useState, useEffect } from "react";
import { Badge, Card, CardBody, Switch } from "../../components/ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function staffRingHeaders() {
  return {
    Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
    "Content-Type": "application/json",
  };
}

async function parseJsonOrThrow(r) {
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(body?.error || `HTTP ${r.status}`);
  return body;
}

function staffRingSummary(staffList) {
  if (staffList.length === 0) return "No staff forwarding numbers configured.";
  const activeNames = staffList.filter((m) => m.enabled).map((m) => m.label);
  const pausedNames = staffList.filter((m) => !m.enabled).map((m) => m.label);
  if (pausedNames.length === 0) return `Ringing now: ${activeNames.join(" + ")}`;
  return `Ringing now: ${activeNames.join(" + ")} only · ${pausedNames.join(", ")} paused`;
}

function staffRowHint(member, lockedLast) {
  if (lockedLast) return "Always on while other phones are paused";
  if (member.enabled) return "Receives incoming calls and weekday CALL text rings";
  return "Paused — skipped on incoming calls and weekday CALL text rings";
}

function StaffCallRingRow({ member, busy, onToggle }) {
  const lockedLast = member.enabled && !member.canToggleOff;
  return (
    <div
      data-testid={`staff-ring-row-${member.phoneLast4}`}
      className="grid grid-cols-[1fr_auto] gap-3 p-3 items-center"
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-14 font-medium text-ink-primary truncate">{member.label}</span>
          {member.phoneLast4 && (
            <span className="text-14 text-ink-tertiary tabular-nums">···{member.phoneLast4}</span>
          )}
          <Badge tone={member.enabled ? "strong" : "neutral"}>
            {member.enabled ? "On" : "Paused"}
          </Badge>
        </div>
        <div className="text-14 text-ink-tertiary mt-0.5 leading-relaxed">
          {staffRowHint(member, lockedLast)}
        </div>
      </div>
      <Switch
        aria-label={`Ring ${member.label} on incoming calls`}
        checked={!!member.enabled}
        disabled={busy || lockedLast}
        onChange={(next) => onToggle(member, next)}
      />
    </div>
  );
}

export default function StaffCallRingCard({ onToast } = {}) {
  const [staffRing, setStaffRing] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [savingPhone, setSavingPhone] = useState(null);
  const [localToast, setLocalToast] = useState("");

  const notify = (msg) => {
    if (onToast) return onToast(msg);
    setLocalToast(msg);
    setTimeout(() => setLocalToast(""), 2500);
  };

  useEffect(() => {
    fetch(`${API_BASE}/admin/settings/call-routing/staff-ring`, { headers: staffRingHeaders() })
      .then(parseJsonOrThrow)
      .then(setStaffRing)
      .catch((e) => setError(e.message || "Couldn't load staff call ring settings."))
      .finally(() => setLoading(false));
  }, []);

  const toggleStaffPhone = async (member, nextEnabled) => {
    setSavingPhone(member.phone);
    setError("");
    try {
      const r = await fetch(`${API_BASE}/admin/settings/call-routing/staff-ring`, {
        method: "PUT",
        headers: staffRingHeaders(),
        body: JSON.stringify({ phone: member.phone, enabled: nextEnabled }),
      }).then(parseJsonOrThrow);
      setStaffRing(r);
      notify(nextEnabled ? `${member.label} turned on for calls` : `${member.label} paused for calls`);
    } catch (e) {
      setError(e.message || "Couldn't update staff call ring.");
    } finally {
      setSavingPhone(null);
    }
  };

  const staffList = staffRing?.staff || [];
  const pausedCount = staffList.filter((m) => !m.enabled).length;

  return (
    <Card id="staff_call_ring">
      <CardBody>
        <div className="mb-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="text-16 font-medium text-ink-primary">Incoming call ring</div>
            {staffRing && staffList.length > 0 && (
              <Badge tone={pausedCount === 0 ? "strong" : "neutral"}>{pausedCount === 0 ? "All on" : `${pausedCount} paused`}</Badge>
            )}
          </div>
          <div className="text-14 text-ink-tertiary mt-1">
            Turn a phone off while traveling or in a dead zone. Changes save right away, and at least one phone stays on.
          </div>
        </div>
        {loading && !staffRing ? (
          <div className="text-14 text-ink-tertiary py-2">Loading staff phones…</div>
        ) : (
          <>
            {staffRing && <div data-testid="staff-ring-status" className="p-3 mb-3 bg-zinc-50 border-hairline rounded-md text-14 text-ink-primary font-medium">{staffRingSummary(staffList)}</div>}
            {error && <div role="alert" className="p-3 mb-3 bg-zinc-50 border-hairline rounded-md text-14 text-alert-fg">{error}</div>}
            {staffList.length > 0 && (
              <div className="bg-white border-hairline rounded-md divide-y divide-zinc-200">
                {staffList.map((member) => (
                  <StaffCallRingRow key={member.phone} member={member} busy={savingPhone !== null} onToggle={toggleStaffPhone} />
                ))}
              </div>
            )}
          </>
        )}
      </CardBody>
      {localToast && <div className="fixed bottom-20 md:bottom-6 right-4 md:right-6 px-4 py-2.5 bg-zinc-900 text-white rounded-md text-13 font-medium shadow-lg z-[300]">{localToast}</div>}
    </Card>
  );
}
