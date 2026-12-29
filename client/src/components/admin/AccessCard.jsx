// admin-ui-standard: v1
// Settings > Account > Access (owner "Yes." 2026-12-28): what Claude reaches in the portal, and the iPhones that take
// commands from the glasses. The owner's login only; for anyone else the server says no and the card stays away.
import { useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDate, formatETDateTime } from "../../lib/timezone";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import useKeptRead from "../../hooks/useKeptRead";
import { HoldUntilFresh } from "../../hooks/usePhoneListReturn";
import { ActionFeedback, Button, Card, CardBody, CardHeader, CardTitle, CloseButton, Input, Switch } from "../ui";

const DAY = { month: "short", day: "numeric", year: "numeric" };
const MOMENT = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
const NOT_SAVED = "That was not saved. Try again.";

async function call(path, options) {
  const response = await adminFetch(path, options);
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  return response.json();
}

function Line({ label, children }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-4">
      <span className="min-w-0 text-ink-primary">{label}</span>
      {children}
    </div>
  );
}

function NewKey({ value, onClose }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setFailed(false);
    } catch { setFailed(true); }
  };
  return (
    <div className="space-y-3 py-2">
      <div className="flex items-center gap-2">
        <Input readOnly type={failed ? "text" : "password"} autoComplete="off" value={value} aria-label="Claude key" onFocus={(event) => event.target.select()} />
        <CloseButton onClick={onClose} />
      </div>
      <p className="m-0 text-ink-primary">Copy it now. It will not be shown again.</p>
      {failed && <ActionFeedback error>This browser did not copy it. Select it and copy it by hand.</ActionFeedback>}
      <Button variant="primary" className="w-full sm:w-auto" onClick={copy}>{copied ? "Copied" : "Copy"}</Button>
    </div>
  );
}

function ClaudeKey({ keyInfo, busy, onMake, onDelete }) {
  if (!keyInfo) return <Button variant="primary" className="my-2 w-full sm:w-auto" disabled={busy} onClick={onMake}>Create</Button>;
  return (
    <>
      <Line label="Key ends"><span className="font-medium text-ink-primary">{formatETDate(keyInfo.endsAt, DAY)}</span></Line>
      {keyInfo.lastUsedAt && <Line label="Last used"><span className="font-medium text-ink-primary">{formatETDateTime(keyInfo.lastUsedAt, MOMENT)}</span></Line>}
      <div className="flex gap-2 py-2">
        <Button variant="primary" disabled={busy} onClick={onMake}>Renew</Button>
        <Button variant="ghost" disabled={busy} onClick={onDelete}>Delete</Button>
      </div>
    </>
  );
}

function ClaudeAccess({ access, setAccess, ask }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [newKey, setNewKey] = useState("");
  // A switch shows what the server has, never what was only tapped.
  const run = async (change) => {
    setBusy(true);
    setError("");
    try { await change(); } catch { setError(NOT_SAVED); }
    setBusy(false);
  };
  const save = (body) => run(async () => setAccess(await call("/admin/claude-access", { method: "PUT", body })));
  const turnArea = (id, on) => save({ areasOff: access.areas.filter((area) => (area.id === id ? !on : !area.on)).map((area) => area.id) });
  const turnAsking = async (asksFirst) => {
    if (!asksFirst && !(await ask("Let Claude make changes without asking you? That includes charges, refunds, deletes and messages to customers.", { confirmLabel: "Allow" }))) return;
    await save({ asksFirst });
  };
  const makeKey = async () => {
    if (access.key && !(await ask("Make a new Claude key? The one Claude uses now stops working.", { confirmLabel: "Renew" }))) return;
    await run(async () => {
      const made = await call("/admin/claude-access/key", { method: "POST" });
      setAccess(made.access);
      setNewKey(made.key);
    });
  };
  const deleteKey = async () => {
    if (!(await ask("Delete the Claude key? It stops working right away.", { confirmLabel: "Delete" }))) return;
    await run(async () => {
      setAccess(await call("/admin/claude-access/key", { method: "DELETE" }));
      setNewKey("");
    });
  };
  return (
    <section aria-label="Claude">
      <Line label={<strong className="font-semibold">Claude</strong>}>
        <Switch aria-label="Claude" checked={access.on} disabled={busy} onChange={(on) => save({ on })} />
      </Line>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {newKey ? <NewKey key={newKey} value={newKey} onClose={() => setNewKey("")} />
        : <ClaudeKey keyInfo={access.key} busy={busy} onMake={makeKey} onDelete={deleteKey} />}
      <div className="border-t border-hairline border-zinc-200 pt-2">
        <Line label="Make changes">
          <Switch aria-label="Make changes" checked={access.changes} disabled={busy || !access.on} onChange={(changes) => save({ changes })} />
        </Line>
        <Line label="Ask me first">
          <Switch aria-label="Ask me first" checked={access.asksFirst} disabled={busy || !access.on || !access.changes} onChange={turnAsking} />
        </Line>
        {access.areas.map(({ id, label, on }) => (
          <Line key={id} label={label}>
            <Switch aria-label={label} checked={on} disabled={busy || !access.on} onChange={(next) => turnArea(id, next)} />
          </Line>
        ))}
      </div>
    </section>
  );
}

function GlassesAccess({ phones, setPhones }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!phones.length) return null;
  const turnOff = async (id) => {
    setBusy(true);
    setError("");
    try {
      const response = await adminFetch(`/admin/glasses/passes/${id}`, { method: "DELETE" });
      if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
      setPhones(phones.filter((phone) => phone.id !== id));
    } catch { setError(NOT_SAVED); }
    setBusy(false);
  };
  return (
    <section aria-label="Glasses" className="mt-3 border-t border-hairline border-zinc-200 pt-3">
      <strong className="font-semibold text-ink-primary">Glasses</strong>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {phones.map((phone) => (
        <Line key={phone.id} label={`${phone.thisPhone ? "This iPhone" : "iPhone"}, since ${formatETDate(phone.since, DAY)}`}>
          <Button variant="ghost" className="shrink-0 whitespace-nowrap" disabled={busy} onClick={() => turnOff(phone.id)}>Turn off</Button>
        </Line>
      ))}
    </section>
  );
}

const ANY_WIDTH = { anyWidth: true };
const REFUSED = { phones: [404], access: [403] }; // no glasses here; not the owner's login
const failedRead = (read, refused) => Boolean(read.error) && !refused.includes(read.error.status);

export default function AccessCard() {
  const { ask, dialog } = useAdminDialogs("access");
  const reach = useKeptRead("settings:claude-access", () => call("/admin/claude-access"), ANY_WIDTH);
  const access = reach.value;
  const passes = useKeptRead("settings:glasses-passes", async () => (await call("/admin/glasses/passes")).phones, { ...ANY_WIDTH, enabled: Boolean(access) });
  const failed = failedRead(reach, REFUSED.access) || failedRead(passes, REFUSED.phones);
  const load = () => { if (reach.error) void reach.reread(); if (passes.error) void passes.reread(); };
  const phones = passes.value || [];

  if (!access && !failed) return null;
  return (
    <Card data-swipe-free>
      {dialog}
      <CardHeader><CardTitle>Access</CardTitle></CardHeader>
      <CardBody>
        {failed && <ActionFeedback error onRetry={load}>Could not load all of Access.</ActionFeedback>}
        <HoldUntilFresh held={!reach.known}>
          {access && <ClaudeAccess access={access} setAccess={(next) => reach.change(() => next)} ask={ask} />}
        </HoldUntilFresh>
        <HoldUntilFresh held={!passes.known}>
          <GlassesAccess phones={phones} setPhones={(next) => passes.change(() => next)} />
        </HoldUntilFresh>
      </CardBody>
    </Card>
  );
}
