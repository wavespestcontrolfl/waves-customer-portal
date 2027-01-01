// admin-ui-standard: v1
// Settings > Account > Access (owner "Yes." 2026-12-28): what Claude reaches in the portal, and the iPhones that take
// commands from the glasses. The owner's login only; for anyone else the server says no and the card stays away.
import { useState } from "react";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDate, formatETDateTime } from "../../lib/timezone";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import useKeptRead from "../../hooks/useKeptRead";
import { HoldUntilFresh } from "../../hooks/usePhoneListReturn";
import { BrandLogo } from "./BrandLogo";
import { ActionFeedback, Button, Card, CardBody, CardHeader, CardTitle, CloseButton, Input, Switch } from "../ui";
import { requestReason } from "../../lib/requestReason";

const DAY = { month: "short", day: "numeric", year: "numeric" };
const MOMENT = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
const NOT_SAVED = "That was not saved. Try again.";
const NAME_TAKEN = "A key with that name exists. Renew it, or use another name.";

// Each connection's logos, from public/integrations and public/brands.
export const CONNECTION_LOGOS = {
  ai: ["/integrations/claude.svg", "/integrations/openai.svg", "/integrations/google-gemini.png"],
  app_stores: ["/integrations/apple.svg", "/integrations/google-play.png"],
  apify: ["/integrations/apify.svg"],
  bank: ["/integrations/plaid.png", "/integrations/mercury.png"],
  bouncie: ["/integrations/bouncie.png"],
  cloudflare: ["/integrations/cloudflare.svg"],
  dataforseo: ["/integrations/dataforseo.png"],
  github: ["/integrations/github.svg"],
  gmail: ["/integrations/gmail.svg"],
  gmail_postmaster: ["/integrations/gmail.svg"],
  google_ads: ["/integrations/google-ads.svg"],
  google_analytics: ["/integrations/google-analytics.svg"],
  google_business: ["/integrations/google-business-profile.svg"],
  growthbook: ["/integrations/growthbook.png"],
  indexnow: ["/integrations/indexnow.png"],
  linkedin: ["/integrations/linkedin.png"],
  local_services: ["/integrations/google-ads.svg"],
  meta: ["/integrations/meta.svg"],
  railway: ["/integrations/railway.png"],
  sam_gov: ["/integrations/sam-gov.ico"],
  search_console: ["/integrations/google-search-console.svg"],
  sendgrid: ["/integrations/sendgrid.png"],
  sentry: ["/integrations/sentry.ico"],
  sticker_mule: ["/brands/sticker-mule.png"],
  stripe: ["/integrations/stripe.svg"],
  twilio: ["/integrations/twilio.png"],
  youtube: ["/integrations/youtube.svg"],
  zernio: ["/brands/zernio.png"],
};

async function call(path, options) {
  const response = await adminFetch(path, options);
  if (!response.ok) throw Object.assign(new Error(requestReason("", response.status, options?.method)), { status: response.status });
  return response.json();
}

function Line({ label, logos = [], children }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-4">
      <span className="flex min-w-0 items-center gap-2 text-ink-primary">
        {logos.map((logo) => <BrandLogo key={logo} logo={logo} name={label} size="md" />)}
        <span className="min-w-0">{label}</span>
      </span>
      {children}
    </div>
  );
}

const Switches = ({ list = [], logosOf, disabled, onTurn }) => list.map(({ id, label, on }) => (
  <Line key={id} label={label} logos={logosOf?.(id)}>
    <Switch aria-label={label} checked={on} disabled={disabled} onChange={(next) => onTurn(id, next)} />
  </Line>
));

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

function ClaudeKey({ keyInfo, busy, onRenew, onDelete }) {
  return (
    <div role="group" aria-label={keyInfo.name} className="border-t border-hairline border-zinc-200 py-2">
      <Line label={<span className="break-words font-medium">{keyInfo.name}</span>}><span className="shrink-0 text-ink-primary">{keyInfo.endsAt ? `Ends ${formatETDate(keyInfo.endsAt, DAY)}` : "No end date"}</span></Line>
      {keyInfo.cardsOnly && <Line label="Can only ask" />}
      {keyInfo.lastUsedAt && <Line label="Last used"><span className="text-ink-primary">{formatETDateTime(keyInfo.lastUsedAt, MOMENT)}</span></Line>}
      <div className="flex gap-2 py-2">
        <Button variant="primary" disabled={busy} onClick={() => onRenew(keyInfo)}>Renew</Button>
        <Button variant="ghost" disabled={busy} onClick={() => onDelete(keyInfo)}>Delete</Button>
      </div>
    </div>
  );
}

function AddKey({ busy, onAdd }) {
  const [name, setName] = useState("");
  const [cardsOnly, setCardsOnly] = useState(false);
  const add = (event) => {
    event.preventDefault();
    if (name.trim()) void onAdd(name.trim(), cardsOnly);
  };
  return (
    <form className="border-t border-hairline border-zinc-200 py-3" onSubmit={add}>
      <label className="block text-ink-primary">
        Key name
        <Input value={name} maxLength={40} autoComplete="off" autoCapitalize="none" onChange={(event) => setName(event.target.value)} />
      </label>
      <Line label="Can only ask">
        <Switch aria-label="Can only ask" checked={cardsOnly} disabled={busy} onChange={setCardsOnly} />
      </Line>
      <Button type="submit" variant="primary" disabled={busy || !name.trim()}>Create</Button>
    </form>
  );
}

// Its own address: a server from before "Can only ask" knows none, so it cannot answer with a full key.
function keysAt(cardsOnly) {
  if (typeof cardsOnly !== "boolean") throw new Error("an older server: what this key may do is not known");
  return cardsOnly ? "asking-keys" : "keys";
}

function ClaudeAccess({ access, setAccess, ask }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [newKey, setNewKey] = useState("");
  // A switch shows what the server has, never what was only tapped.
  const run = async (change) => {
    setBusy(true);
    setError("");
    try { await change(); } catch (failure) { setError(failure.status === 409 ? NAME_TAKEN : NOT_SAVED); }
    setBusy(false);
  };
  const save = (body) => run(async () => setAccess(await call("/admin/claude-access", { method: "PUT", body })));
  const offWith = (list, id, on) => list.filter((one) => (one.id === id ? !on : !one.on)).map((one) => one.id);
  const turnArea = (id, on) => save({ areasOff: offWith(access.areas, id, on) });
  const turnConnection = (id, on) => save({ connectionsOff: offWith(access.connections, id, on) });
  const turnAsking = async (asksFirst) => {
    if (!asksFirst && !(await ask("Let Claude make changes without asking you? That includes charges, refunds, deletes and messages to customers.", { confirmLabel: "Allow" }))) return;
    await save({ asksFirst });
  };
  const showKey = async (path, options) => {
    const made = await call(path, options);
    setAccess(made.access);
    setNewKey(made.key);
  };
  const addKey = (name, cardsOnly) => run(() => showKey(`/admin/claude-access/${keysAt(cardsOnly)}`, { method: "POST", body: { name } }));
  const renewKey = async ({ id, name, cardsOnly }) => {
    if (!(await ask(`Make a new key for ${name}? The one it uses now stops working. Your other keys keep working.`, { confirmLabel: "Renew" }))) return;
    await run(() => showKey(`/admin/claude-access/${keysAt(cardsOnly)}/${id}/renew`, { method: "POST" }));
  };
  const deleteKey = async ({ id, name }) => {
    if (!(await ask(`Delete the key for ${name}? It stops working right away.`, { confirmLabel: "Delete" }))) return;
    await run(async () => setAccess(await call(`/admin/claude-access/keys/${id}`, { method: "DELETE" })));
  };
  return (
    <section aria-label="Claude">
      <Line label={<strong className="font-semibold">Claude</strong>}>
        <Switch aria-label="Claude" checked={access.on} disabled={busy} onChange={(on) => save({ on })} />
      </Line>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {newKey ? <NewKey key={newKey} value={newKey} onClose={() => setNewKey("")} /> : (
        <>
          {access.keys.map((key) => <ClaudeKey key={key.id} keyInfo={key} busy={busy} onRenew={renewKey} onDelete={deleteKey} />)}
          <AddKey busy={busy} onAdd={addKey} />
        </>
      )}
      <div className="border-t border-hairline border-zinc-200 pt-2">
        <Line label="Make changes">
          <Switch aria-label="Make changes" checked={access.changes} disabled={busy || !access.on} onChange={(changes) => save({ changes })} />
        </Line>
        <Line label="Ask me first">
          <Switch aria-label="Ask me first" checked={access.asksFirst} disabled={busy || !access.on || !access.changes} onChange={turnAsking} />
        </Line>
        <Switches list={access.areas} disabled={busy || !access.on} onTurn={turnArea} />
      </div>
      <section aria-label="Connections" className="mt-2 border-t border-hairline border-zinc-200 pt-3">
        <strong className="font-semibold text-ink-primary">Connections</strong>
        <Switches list={access.connections} logosOf={(id) => CONNECTION_LOGOS[id]} disabled={busy || !access.on} onTurn={turnConnection} />
      </section>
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
