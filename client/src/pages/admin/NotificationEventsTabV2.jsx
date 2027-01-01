// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionFeedback, Badge, Button, Card, SearchInput } from "../../components/ui";
import { categoryLabel, matchesSearch } from "./SmsTemplateList";
import { notDone, requestReason } from "../../lib/requestReason";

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
      const err = new Error(requestReason(data?.error, r.status, options.method));
      err.status = r.status;
      err.body = data;
      throw err;
    }
    return data;
  });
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

const openTemplate = (key) => hashTo({ tab: "templates", ...(key && { key }) });

// One row for each message an automation sends: texts first, then emails.
const messagesOf = (event) => [
  ...event.sms_templates.map((t) => ({
    id: `text-${t.id}`, key: t.template_key, name: t.name, kind: "Text", on: t.is_active !== false,
    detail: t.body, tab: "templates", editor: "Text templates",
  })),
  ...event.email_templates.map((t) => ({
    id: `email-${t.id}`, key: t.template_key, name: t.name, kind: "Email", on: t.status === "active",
    tab: "email_templates", editor: "Email templates",
  })),
];

function searchFields(event) {
  return [
    event.name, event.event_key, event.description, event.fires_when, event.audience,
    ...messagesOf(event).flatMap((m) => [m.name, m.key, m.detail]),
  ];
}

function LinkedMessage({ message }) {
  return (
    <li>
      <button
        type="button"
        aria-label={`Open ${message.name} in ${message.editor}, ${message.on ? "On" : "Off"}`}
        onClick={() => hashTo({ tab: message.tab, key: message.key })}
        className="block min-h-14 w-full px-4 py-2 text-left hover:bg-zinc-50 u-focus-ring"
      >
        <span className="flex flex-wrap items-center gap-2 text-14 font-medium text-ink-primary">
          {message.name}
          <Badge tone="neutral">{message.kind}</Badge>
          <Badge tone={message.on ? "neutral" : "strong"}>{message.on ? "On" : "Off"}</Badge>
        </span>
        {message.detail ? <span className="mt-0.5 block truncate text-14 text-ink-secondary">{message.detail}</span> : null}
      </button>
    </li>
  );
}

function Trigger({ event }) {
  const messages = messagesOf(event);
  const when = event.fires_when || event.description;
  const needsText = !event.sms_templates.length && event.channels_expected?.includes("sms");
  return (
    <Card>
      <div className="px-4 py-3 text-14">
        <h3 className="flex flex-wrap items-center gap-2 text-16 font-medium text-ink-primary">
          {event.name || event.event_key}
          {event.audience ? <Badge tone="neutral">{categoryLabel(event.audience)}</Badge> : null}
        </h3>
        {when ? <p className="m-0 mt-1 text-ink-secondary">{when}</p> : null}
        {needsText ? <p className="m-0 mt-1 text-ink-secondary">No text is linked to this trigger.</p> : null}
      </div>
      {messages.length ? (
        <ul className="m-0 list-none divide-x-0 divide-y divide-solid divide-zinc-200 border-t border-hairline border-zinc-200 p-0">
          {messages.map((m) => <LinkedMessage key={m.id} message={m} />)}
        </ul>
      ) : null}
    </Card>
  );
}

function TriggerList({ triggers, unlinked }) {
  const [search, setSearch] = useState("");
  const found = triggers.filter((event) => matchesSearch(search, searchFields(event)));
  return (
    <div className="flex flex-col gap-3">
      <SearchInput aria-label="Search automations" value={search} onChange={(e) => setSearch(e.target.value)} />
      <div role="status" className="text-14 text-ink-secondary empty:hidden">
        {search.trim() ? `${found.length} of ${triggers.length} automations` : null}
      </div>
      {triggers.length ? null : <p className="m-0 text-14 text-ink-secondary">No automations</p>}
      {found.length || !triggers.length ? null : (
        <div className="flex flex-col items-start gap-2 text-14 text-ink-secondary">
          No automation matches this search.
          <Button variant="ghost" size="sm" onClick={() => setSearch("")}>Clear</Button>
        </div>
      )}
      {found.map((event) => <Trigger key={event.event_key} event={event} />)}
      {unlinked ? (
        <div className="flex flex-col items-start gap-2 text-14 text-ink-secondary">
          {unlinked} more texts are not linked to an automation here.
          <Button size="sm" onClick={() => openTemplate()}>Open Text templates</Button>
        </div>
      ) : null}
    </div>
  );
}

// What sends a message on its own, and which texts and emails it can send. Wording
// and On/Off are changed in Text templates and Email templates only.
export default function NotificationEventsTabV2() {
  const [events, setEvents] = useState(null);
  const [loadError, setLoadError] = useState("");
  const loadSeqRef = useRef(0);

  const loadEvents = useCallback(() => {
    const seq = ++loadSeqRef.current;
    setLoadError("");
    return adminFetch("/admin/notification-events")
      .then((d) => {
        if (seq === loadSeqRef.current) setEvents((d.events || []).map((e) => ({ ...e, sms_templates: e.sms_templates || [], email_templates: e.email_templates || [] })));
      })
      .catch((e) => {
        if (seq === loadSeqRef.current) setLoadError(e.message || "The answer could not be read.");
      });
  }, []);

  useEffect(() => {
    loadEvents();
    return () => { loadSeqRef.current += 1; };
  }, [loadEvents]);

  if (loadError) {
    return <ActionFeedback error onRetry={loadEvents}>{notDone("Automations could not load", loadError)}</ActionFeedback>;
  }
  if (!events) {
    return <div role="status" className="p-10 text-center text-14 text-ink-secondary">Loading automations…</div>;
  }
  const isBucket = (event) => event.event_key?.startsWith("__");
  return (
    <TriggerList
      triggers={events.filter((event) => !isBucket(event))}
      unlinked={events.filter(isBucket).reduce((n, event) => n + event.sms_templates.length, 0)}
    />
  );
}
