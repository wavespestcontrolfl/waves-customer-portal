// admin-ui-standard: v1
import { useRowDialogs } from "../../hooks/useRowDialogs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  Switch,
  Textarea,
  cn,
} from "../../components/ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(data?.error || `HTTP ${r.status}`);
      err.status = r.status;
      err.body = data;
      throw err;
    }
    return data;
  });
}

function asArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function canDeleteSmsTemplate(template) {
  if (template?.can_delete !== undefined) return template.can_delete === true;
  return template?.category === "custom";
}

function hashTo(params) {
  if (typeof window === "undefined") return;
  const nextHash = `#${new URLSearchParams(params).toString()}`;
  if (window.location.hash === nextHash) {
    window.dispatchEvent(new Event("hashchange"));
    return;
  }
  window.location.hash = nextHash;
}

function updateSmsRows(events, id, updater) {
  return events.map((event) => ({
    ...event,
    sms_templates: (event.sms_templates || []).map((template) =>
      template.id === id ? updater(template) : template,
    ),
  }));
}

function removeSmsRows(events, id) {
  return events.map((event) => ({
    ...event,
    sms_templates: (event.sms_templates || []).filter((template) => template.id !== id),
  }));
}

function Variables({ variables }) {
  const rows = asArray(variables);
  if (!rows.length) return null;
  return (
    <div className="mt-2 flex gap-1 flex-wrap">
      {rows.map((v) => (
        <span
          key={v}
          className="text-14 px-1.5 py-0.5 rounded-xs bg-zinc-50 text-ink-tertiary border-hairline border-zinc-200 font-mono"
        >
          {`{${v}}`}
        </span>
      ))}
    </div>
  );
}

function SmsCard({
  template,
  draft,
  pending,
  showDelete,
  onDraft,
  onToggle,
  onSave,
  onDelete,
  readOnly,
}) {
  return (
    <Card id={`sms-template-${template.template_key}`}>
      <CardBody className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="text-14 font-medium text-zinc-900 truncate">{template.name}</div>
              <Badge tone="neutral" className="capitalize">{template.category || "sms"}</Badge>
            </div>
            <div className="mt-1 text-14 text-ink-tertiary font-mono truncate">
              {template.template_key}
            </div>
          </div>
          <Switch
            checked={template.is_active !== false}
            disabled={pending || readOnly}
            aria-label={`${template.is_active !== false ? "Disable" : "Enable"} ${template.name}`}
            onChange={onToggle}
          />
        </div>

        <Textarea
          rows={5}
          aria-label={`${template.name} text`}
          value={draft}
          disabled={pending || readOnly}
          onChange={(e) => onDraft(e.target.value)}
        />
        <Variables variables={template.variables} />

        {/* Owner-only (ADMIN-BUG-R39): the server's write routes are
            requireAdmin, so Save/Delete would just 403 for a technician —
            match the staff-wide tab's email half, which already hides its
            template-management controls from non-admin. */}
        <div className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
          {!readOnly ? (
            <Button variant="primary" size="sm" disabled={pending} onClick={onSave}>
              Save
            </Button>
          ) : null}
          <Button
            size="sm"
            onClick={() => hashTo({ tab: "templates", key: template.template_key })}
          >
            Open in Text templates
          </Button>
          {showDelete && !readOnly ? (
            <Button variant="ghost" size="sm" disabled={pending} onClick={onDelete}>
              Delete
            </Button>
          ) : null}
        </div>
      </CardBody>
    </Card>
  );
}

function EventSection({
  event,
  smsDrafts,
  pending,
  onSmsDraft,
  onSmsToggle,
  onSmsSave,
  isAdminRole,
}) {
  const expectedSms = event.channels_expected?.includes("sms");
  const smsTemplates = event.sms_templates || [];

  return (
    <section className="border-b border-hairline border-zinc-200 pb-5 last:border-b-0 last:pb-0">
      <div className="mb-3 flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-16 font-medium text-zinc-900">{event.name || event.event_key}</h3>
            {event.audience ? <Badge tone="neutral">{event.audience}</Badge> : null}
            {event.fires_when ? <Badge tone="neutral">{event.fires_when}</Badge> : null}
          </div>
          {event.description ? (
            <div className="mt-1 text-14 text-ink-secondary">{event.description}</div>
          ) : null}
          {event.source ? (
            <div className="mt-1 text-14 text-ink-tertiary">Source: {event.source}</div>
          ) : null}
        </div>
        <div className="text-14 text-ink-tertiary font-mono">{event.event_key}</div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
        <div className="space-y-3">
          {smsTemplates.map((template) => (
            <SmsCard
              key={template.id}
              template={template}
              draft={smsDrafts[template.id] ?? template.body ?? ""}
              pending={!!pending[`sms:${template.id}`]}
              onDraft={(next) => onSmsDraft(template.id, next)}
              onToggle={(next) => onSmsToggle(template, next)}
              onSave={() => onSmsSave(template)}
              readOnly={!isAdminRole}
            />
          ))}
          {!smsTemplates.length && expectedSms ? (
            <div className="text-14 text-ink-secondary">No SMS template is mapped to this event.</div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function SmsOnlyBucket({ event, smsDrafts, pending, onSmsDraft, onSmsToggle, onSmsSave, onSmsDelete, isAdminRole }) {
  const rows = event.sms_templates || [];
  return (
    <details className="rounded-md border-hairline border-zinc-200 bg-white">
      <summary className="min-h-11 cursor-pointer px-4 py-3 text-14 font-medium text-zinc-900">
        {event.name} ({rows.length})
      </summary>
      <div className="border-t border-hairline border-zinc-200 p-4">
        {rows.length ? (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
            {rows.map((template) => (
              <SmsCard
                key={template.id}
                template={template}
                draft={smsDrafts[template.id] ?? template.body ?? ""}
                pending={!!pending[`sms:${template.id}`] || !!pending[`delete-sms:${template.id}`]}
                showDelete={canDeleteSmsTemplate(template)}
                onDraft={(next) => onSmsDraft(template.id, next)}
                onToggle={(next) => onSmsToggle(template, next)}
                onSave={() => onSmsSave(template)}
                onDelete={() => onSmsDelete(template)}
                readOnly={!isAdminRole}
              />
            ))}
          </div>
        ) : (
          <div className="text-14 text-ink-secondary">No channel-only SMS templates.</div>
        )}
      </div>
    </details>
  );
}

export default function NotificationEventsTabV2({ isAdminRole }) {
  const [events, setEvents] = useState([]);
  const [loadError, setLoadError] = useState("");
  const [smsDrafts, setSmsDrafts] = useState({});
  const [pending, setPending] = useState({});
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState("");
  const loadSeqRef = useRef(0);

  const markPending = (key, value) => setPending((prev) => ({ ...prev, [key]: value }));

  const loadEvents = useCallback(() => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError("");
    return adminFetch("/admin/notification-events")
      .then((d) => {
        if (seq !== loadSeqRef.current) return;
        const nextEvents = d.events || [];
        setEvents(nextEvents);
        setSmsDrafts(Object.fromEntries(
          nextEvents.flatMap((event) =>
            (event.sms_templates || []).map((template) => [template.id, template.body || ""]),
          ),
        ));
      })
      .catch((e) => {
        if (seq === loadSeqRef.current) setLoadError(e.message || "Request failed");
      })
      .finally(() => {
        if (seq === loadSeqRef.current) setLoading(false);
      });
  }, []);

  useEffect(() => {
    loadEvents();
    return () => { loadSeqRef.current += 1; };
  }, [loadEvents]);

  const regularEvents = useMemo(
    () => events.filter((event) => !event.event_key?.startsWith("__")),
    [events],
  );
  const smsOnlyEvent = events.find((event) => event.event_key === "__sms_only__");
  const { ask, dialog } = useRowDialogs(isAdminRole ? smsOnlyEvent?.sms_templates || [] : []);

  // One field at a time: a switch never saves unsaved text, and Save never moves the switch.
  const updateSms = async (template, change, done, failed) => {
    const key = `sms:${template.id}`;
    markPending(key, true);
    setToast("");
    try {
      await adminFetch(`/admin/sms-templates/${encodeURIComponent(template.id)}`, {
        method: "PUT",
        body: JSON.stringify(change),
      });
      setEvents((prev) => updateSmsRows(prev, template.id, (row) => ({ ...row, ...change })));
      setToast(`${template.name} ${done}`);
    } catch (e) {
      // Unsaved text stays in smsDrafts, so staff can fix it or try again without retyping.
      setToast(`SMS ${failed} failed: ${e.message}`);
    } finally {
      markPending(key, false);
    }
  };
  const saveSms = (template) => updateSms(template, { body: smsDrafts[template.id] ?? template.body ?? "" }, "saved", "save");
  const toggleSms = (template, next) => updateSms(template, { is_active: next }, next ? "turned on" : "turned off", "switch");

  const deleteSms = async (template) => {
    if (!(await ask(template, "Delete this SMS template? This can't be undone.", { confirmLabel: "Delete template" }))) return;
    const key = `delete-sms:${template.id}`;
    markPending(key, true);
    setToast("");
    try {
      await adminFetch(`/admin/sms-templates/${template.id}`, { method: "DELETE" });
      setEvents((prev) => removeSmsRows(prev, template.id));
      setSmsDrafts((prev) => {
        const next = { ...prev };
        delete next[template.id];
        return next;
      });
      setToast(`${template.name} deleted`);
    } catch (e) {
      setToast(`SMS delete failed: ${e.message}`);
    } finally {
      markPending(key, false);
    }
  };

  if (loading) {
    return <div className="p-10 text-center text-14 text-ink-secondary">Loading automations…</div>;
  }
  if (loadError) {
    return <ActionFeedback error onRetry={loadEvents}>Automations could not load: {loadError}</ActionFeedback>;
  }

  return (
    <div className="space-y-5">
      {dialog}
      {toast ? <ActionFeedback error={toast.includes(" failed: ")}>{toast}</ActionFeedback> : null}

      <div className="space-y-5">
        {regularEvents.map((event) => (
          <EventSection
            key={event.event_key}
            event={event}
            smsDrafts={smsDrafts}
            pending={pending}
            onSmsDraft={(id, next) => setSmsDrafts((prev) => ({ ...prev, [id]: next }))}
            onSmsToggle={toggleSms}
            onSmsSave={saveSms}
            isAdminRole={isAdminRole}
          />
        ))}
      </div>

      <div className={cn("space-y-3", regularEvents.length && "pt-2")}>
        {smsOnlyEvent ? (
          <SmsOnlyBucket
            event={smsOnlyEvent}
            smsDrafts={smsDrafts}
            pending={pending}
            onSmsDraft={(id, next) => setSmsDrafts((prev) => ({ ...prev, [id]: next }))}
            onSmsToggle={toggleSms}
            onSmsSave={saveSms}
            onSmsDelete={deleteSms}
            isAdminRole={isAdminRole}
          />
        ) : null}
      </div>
    </div>
  );
}
