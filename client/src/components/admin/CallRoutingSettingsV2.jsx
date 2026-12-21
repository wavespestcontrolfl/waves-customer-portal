// admin-ui-standard: v1
// client/src/components/admin/CallRoutingSettingsV2.jsx
// Communications → Call Routing tab. Controls the bilingual AI voice backstop.
//   GET  /admin/settings/call-routing         { config, defaults, gateEnabled }
//   GET  /admin/settings/call-routing/status   live "what a call does right now"
//   PUT  /admin/settings/call-routing          { config }
//   POST /admin/settings/call-routing/reset
//
// The env gate (GATE_VOICE_AI_AGENT) is the hard master switch and is shown
// read-only here — these toggles only tune behavior WHEN the gate is on.
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useState, useEffect } from "react";
import { ActionFeedback, Badge, Button, Card, CardBody, Input, Switch } from "../../components/ui";
import StaffCallRingCard from "./StaffCallRingCard";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
    ...options,
  }).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  });
}

const DAYS = [
  { i: 0, label: "Su" }, { i: 1, label: "Mo" }, { i: 2, label: "Tu" },
  { i: 3, label: "We" }, { i: 4, label: "Th" }, { i: 5, label: "Fr" }, { i: 6, label: "Sa" },
];

const MODE_LABEL = {
  disabled: "Off. Every call routes normally, with no AI.",
  no_endpoint: "No agent endpoint set. Calls route normally until you add one.",
  answers_first: "AI answers first right now.",
  backstop_on_no_answer: "AI answers calls no one picks up. Staff ring first.",
  normal_only: "AI off. Unanswered calls go to voicemail.",
};

export default function CallRoutingSettingsV2() {
  const [config, setConfig] = useState(null);
  const { ask, dialog, inform } = useAdminDialogs(config);
  const [gateEnabled, setGateEnabled] = useState(false);
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState("");

  const loadStatus = () => adminFetch("/admin/settings/call-routing/status").then(setStatus).catch(() => setStatus(null));

  useEffect(() => {
    adminFetch("/admin/settings/call-routing")
      .then((r) => {
        setConfig(r.config);
        setGateEnabled(!!r.gateEnabled);
      })
      .catch(() => setConfig(null))
      .finally(() => setLoading(false));
    loadStatus();
  }, []);

  const showToast = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(""), 2500);
  };

  const setField = (key, value) => setConfig((c) => ({ ...c, [key]: value }));
  const setSched = (field, value) => setConfig((c) => ({ ...c, answerFirstSchedule: { ...c.answerFirstSchedule, [field]: value } }));
  const toggleDay = (i) =>
    setConfig((c) => {
      const days = new Set(c.answerFirstSchedule?.openDays || []);
      days.has(i) ? days.delete(i) : days.add(i);
      return { ...c, answerFirstSchedule: { ...c.answerFirstSchedule, openDays: [...days].sort() } };
    });

  const save = async () => {
    setSaving(true);
    try {
      const r = await adminFetch("/admin/settings/call-routing", {
        method: "PUT",
        body: JSON.stringify({ config }),
      });
      setConfig(r.config);
      await loadStatus();
      showToast("Call routing saved");
    } catch (e) {
      await inform("Save failed: " + e.message);
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    if (!(await ask("Reset call routing to defaults?", { confirmLabel: "Reset routing" }))) return;
    setSaving(true);
    try {
      const r = await adminFetch("/admin/settings/call-routing/reset", { method: "POST" });
      setConfig(r.config);
      await loadStatus();
      showToast("Reset to defaults");
    } catch (e) {
      await inform("Reset failed: " + e.message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="space-y-4"><StaffCallRingCard /><Card><CardBody><div className="text-14 text-ink-tertiary">Loading…</div></CardBody></Card></div>;
  if (!config) return <div className="space-y-4"><StaffCallRingCard /><Card><CardBody><ActionFeedback error>Couldn't load call routing settings.</ActionFeedback></CardBody></Card></div>;

  const sched = config.answerFirstSchedule || { enabled: false, startHourET: 18, endHourET: 8, openDays: [] };

  return (
    <div className="space-y-4">
      {dialog}
      <StaffCallRingCard />
      <Card id="call_routing">
      <CardBody>
        <div className="flex justify-between items-center mb-4 gap-3 flex-wrap">
          <div className="text-16 font-medium text-ink-primary">Call routing</div>
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto">
            <Button variant="ghost" size="sm" onClick={reset} disabled={saving}>Reset</Button>
            <Button variant="primary" size="sm" onClick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </div>
        {toast && <ActionFeedback className="mb-4">{toast}</ActionFeedback>}

        <div className="p-3 mb-4 bg-zinc-50 border-hairline border-zinc-200 rounded-md">
          <div className="flex items-center gap-2">
            <span className="text-14 font-medium text-ink-primary">AI voice agent</span>
            <Badge tone={gateEnabled ? "strong" : "neutral"}>{gateEnabled ? "On" : "Off"}</Badge>
          </div>
          {status && <div className="text-14 text-ink-secondary mt-1">{MODE_LABEL[status.effectiveMode]}</div>}
        </div>

        <div className="bg-white border-hairline border-zinc-200 rounded-md divide-y divide-zinc-200">
          <Row label="Agent endpoint" hint="The number or SIP address the AI answers on. Without it, calls route normally.">
            <Input
              type="text"
              aria-label="Agent endpoint"
              value={config.agentEndpoint || ""}
              onChange={(e) => setField("agentEndpoint", e.target.value)}
              placeholder="+19415551234 or sip:agent@…"
              className="w-full md:w-72"
            />
          </Row>

          {/* Ring timeout slider */}
          <Row label="Ring staff before AI answers">
            <div className="flex items-center gap-3">
              <input
                aria-label="Ring staff before AI answers"
                type="range" min={5} max={120} step={5}
                value={config.ringTimeoutSec}
                onChange={(e) => setField("ringTimeoutSec", Number(e.target.value))}
                className="min-h-11 w-40 accent-current text-ink-primary u-focus-ring"
              />
              <span className="text-14 text-ink-secondary tabular-nums w-14">{config.ringTimeoutSec}s</span>
            </div>
          </Row>

          {/* No-answer backstop */}
          <Row inline label="Backstop unanswered calls" hint="The AI picks up when no one answers in time, instead of voicemail.">
            <Switch aria-label="Backstop unanswered calls" checked={!!config.noAnswerBackstopEnabled} onChange={(v) => setField("noAnswerBackstopEnabled", v)} />
          </Row>

          {/* AI answers first */}
          <Row
            inline
            label="AI answers first (override)"
            hint="The AI picks up every call at once, before staff ring. Leave off to ring staff first."
          >
            <Switch aria-label="AI answers first (override)" checked={!!config.aiAnswersFirst} onChange={(v) => setField("aiAnswersFirst", v)} />
          </Row>

          {/* Nightly answers-first schedule */}
          <Row
            inline
            label="Nightly answers-first schedule"
            hint="The AI answers first only inside the hours below, so after-hours callers skip the ring."
          >
            <Switch aria-label="Nightly answers-first schedule" checked={!!sched.enabled} onChange={(v) => setSched("enabled", v)} />
          </Row>

          {sched.enabled && (
            <div className="p-3 bg-zinc-50">
              <div className="flex items-center gap-2 flex-wrap mb-3">
                <span className="text-14 text-ink-tertiary">From</span>
                <div className="w-20"><Input type="number" min={0} max={23} value={sched.startHourET} aria-label="Start hour, ET"
                  onChange={(e) => setSched("startHourET", Number(e.target.value))} /></div>
                <span className="text-14 text-ink-tertiary">to</span>
                <div className="w-20"><Input type="number" min={0} max={24} value={sched.endHourET} aria-label="End hour, ET"
                  onChange={(e) => setSched("endHourET", Number(e.target.value))} /></div>
                <span className="text-14 text-ink-tertiary">ET</span>
              </div>
              <div className="grid grid-cols-4 gap-1.5 sm:flex sm:flex-wrap sm:items-center">
                <span className="col-span-full text-14 text-ink-tertiary mr-1">Days{ (sched.openDays || []).length === 0 ? " (all)" : "" }:</span>
                {DAYS.map((d) => {
                  const on = (sched.openDays || []).includes(d.i);
                  return (
                    <Button key={d.i} aria-pressed={on} onClick={() => toggleDay(d.i)}
                      className="min-h-11 min-w-11 px-2">
                      {d.label}
                    </Button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Spanish vestibule */}
          <Row
            inline
            label="Spanish menu (press 2)"
            hint="Adds “Para español, oprima dos” to the greeting. Press 2 hands the call to the AI agent in Spanish. Works only while the Spanish menu gate is on."
          >
            <Switch aria-label="Spanish menu (press 2)" checked={!!config.spanishMenuEnabled} onChange={(v) => setField("spanishMenuEnabled", v)} />
          </Row>

          {config.spanishMenuEnabled && (
            <Row label="Spanish voice (optional)" hint="An ElevenLabs voice ID. Blank uses the standard Spanish voice.">
              <Input
                type="text"
                aria-label="Spanish voice (optional)"
                value={config.spanishVoice || ""}
                onChange={(e) => setField("spanishVoice", e.target.value)}
                className="w-full md:w-72"
              />
            </Row>
          )}

          {/* Agent connect timeout */}
          <Row label="Agent answer timeout" hint="If the AI does not pick up in time, the call goes to voicemail.">
            <div className="flex items-center gap-2">
              <div className="w-20"><Input type="number" min={5} max={30} value={config.agentTimeoutSec} aria-label="Agent answer timeout, seconds"
                onChange={(e) => setField("agentTimeoutSec", Number(e.target.value))} /></div>
              <span className="text-14 text-ink-tertiary">s</span>
            </div>
          </Row>
        </div>

      </CardBody>
    </Card>
    </div>
  );
}

// A switch row keeps its switch on the right at every width; other rows stack on a phone.
function Row({ label, hint, children, inline = false }) {
  return (
    <div className={`grid ${inline ? "grid-cols-[1fr_auto] gap-3" : "grid-cols-1 gap-2 md:grid-cols-[1fr_auto]"} md:gap-4 p-3 items-center`}>
      <div>
        <div className="text-14 text-ink-primary">{label}</div>
        {hint && <div className="text-14 text-ink-tertiary mt-0.5 leading-relaxed">{hint}</div>}
      </div>
      <div className="md:justify-self-end">{children}</div>
    </div>
  );
}
