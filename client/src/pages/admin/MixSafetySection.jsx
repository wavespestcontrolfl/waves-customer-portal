// admin-ui-standard: v1
// Services -> Mixing -> Safety (owner 2026-11-27): which products can share a tank. One rule names two products,
// or a product and a product group. Every answer is a warning only: nothing here blocks a visit or a product.
// Server: server/routes/admin-product-mix-rules.js + server/services/product-mix-rules.js.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Checkbox,
  Field,
  Input,
  SearchInput,
  Select,
  Tab,
  TabList,
  TabPanel,
  Tabs,
} from "../../components/ui";
import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { adminFetch } from "../../lib/adminFetch";
import { matchesAllCatalogTokens, tokenizeCatalogText } from "../../lib/catalog-search";
import { changedFields } from "../../lib/formChanges";
import { OpenRecord } from "./service-library/CatalogTab";
import SaveActions from "./service-library/SaveActions";
import { NEW } from "./service-library/useOpenService";

const REASON_MAX = 200;
const TANK_MAX = 5;

export const VERDICT_TEXT = {
  ok: { label: "Yes", tone: "neutral" },
  caution: { label: "Caution", tone: "warn" },
  never: { label: "Never", tone: "alert" },
  unknown: { label: "No rule", tone: "neutral" },
};

const EMPTY_FORM = {
  id: null,
  productAId: "",
  mode: "product",
  productBId: "",
  groupB: "",
  verdict: "caution",
  reason: "",
  source: "owner",
  jarTestRequired: false,
};

// The Source column shows a plain word; the stored text (file, migration or card quote) stays in the cell's title.
// A label quote reads "Label", a catalog compatibility note reads "Catalog" (it is not a verified label direction),
// a field-guide limits quote reads "Field guide" (its limits mix label text and Waves rules), a Waves card or safety
// rule reads "Waves rule", and a short source someone typed in the form shows as typed.
export function sourceLabel(source) {
  const text = String(source || "").trim();
  if (!text) return "—";
  if (/^owner$/i.test(text)) return "Owner";
  if (/^(card|card rule|waves rule)$/i.test(text)) return "Waves rule";
  const technical = /\.(json|js|md)\b|migration|safety_rules|card lines?\b|^Catalog row/i.test(text);
  if (!technical) return text;
  if (/^Catalog row/i.test(text)) return "Catalog";
  // The field guide file's limits, or the tree & shrub visit field guide on the card (the TriTek and SuffOil-X oil rules).
  if (/field-guide\.json .* limits:|\bvisit field guide\b/i.test(text)) return "Field guide";
  // Only a quote that states what the label says reads "Label"; a mere mention ("not on the label") is not.
  if (/\b(the label (says|states|bars|bans|requires)|specimen label|label:)/i.test(text)) return "Label";
  if (/safety_rules|card lines?\b/i.test(text)) return "Waves rule";
  // A file or migration source this does not recognize: say so plainly; the stored text stays in the title.
  return "Other (see note)";
}

async function readJson(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || "Request failed"), { status: response.status, data });
  return data;
}

function VerdictBadge({ verdict }) {
  const shown = VERDICT_TEXT[verdict] || VERDICT_TEXT.unknown;
  return <Badge tone={shown.tone}>{shown.label}</Badge>;
}

// Both sides of a rule in words: "Celsius WG + Group: Fertilizer".
const pairName = (rule) =>
  `${rule.productAName || "Unknown product"} + ${rule.productBId ? rule.productBName || "Unknown product" : `Group: ${rule.groupLabel || rule.groupB}`}`;

// Search covers what a row shows: both sides, the verdict, Jar test first, the reason and the source word.
const ruleWords = (rule) =>
  tokenizeCatalogText(
    [pairName(rule), VERDICT_TEXT[rule.verdict]?.label, rule.jarTestRequired && "Jar test first", rule.reason, sourceLabel(rule.source)]
      .filter(Boolean)
      .join(" "),
  );

const formOf = (rule) => ({
  id: rule.id,
  productAId: rule.productAId,
  productAName: rule.productAName,
  productBName: rule.productBName,
  mode: rule.productBId ? "product" : "group",
  productBId: rule.productBId || "",
  groupB: rule.groupB || "",
  verdict: rule.verdict,
  reason: rule.reason,
  source: rule.source || "",
  jarTestRequired: rule.jarTestRequired,
  version: rule.version,
});

// A list to pick from, and a name search over it. A rule's product that left the catalog keeps its name in the list.
function ProductPicker({ label, value, name, onChange, products, disabled }) {
  const [filter, setFilter] = useState("");
  const shown = useMemo(() => {
    const words = filter.trim().toLowerCase();
    const list = words ? products.filter((p) => p.name.toLowerCase().includes(words) || p.id === value) : products;
    return value && !products.some((p) => p.id === value) ? [{ id: value, name: name || "Unknown product" }, ...list] : list;
  }, [filter, products, value, name]);
  return (
    <div className="grid gap-1">
      <Field label={label}>
        <Select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
          <option value="">Pick a product</option>
          {shown.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </Select>
      </Field>
      <SearchInput aria-label={`Search ${label}`} value={filter} onChange={(event) => setFilter(event.target.value)} />
    </div>
  );
}

function RuleForm({ form, setForm, products, groups, children }) {
  const set = (patch) => setForm((prev) => ({ ...prev, ...patch }));
  return (
    <>
      <CardHeader><CardTitle>{form.id ? "Edit rule" : "Add a rule"}</CardTitle></CardHeader>
      <CardBody className="grid gap-3">
        <div className="grid gap-3 md:grid-cols-2">
          <ProductPicker label="Product" value={form.productAId} name={form.productAName} onChange={(v) => set({ productAId: v })} products={products} />
          <div className="grid gap-1">
            <Field label="Mixed with">
              <Select value={form.mode} onChange={(event) => set({ mode: event.target.value })}>
                <option value="product">Another product</option>
                <option value="group">A product group</option>
              </Select>
            </Field>
            {form.mode === "product" ? (
              <ProductPicker label="Second product" value={form.productBId} name={form.productBName} onChange={(v) => set({ productBId: v })} products={products} />
            ) : (
              <Field label="Product group">
                <Select value={form.groupB} onChange={(event) => set({ groupB: event.target.value })}>
                  <option value="">Pick a group</option>
                  {groups.map((g) => (
                    <option key={g.key} value={g.key}>{g.label}</option>
                  ))}
                </Select>
              </Field>
            )}
          </div>
        </div>
        <div className="grid gap-3 md:grid-cols-[160px_1fr]">
          <Field label="Can mix?" help="A warning only. It never blocks a product.">
            <Select value={form.verdict} onChange={(event) => set({ verdict: event.target.value })}>
              <option value="ok">Yes</option>
              <option value="caution">Caution</option>
              <option value="never">Never</option>
            </Select>
          </Field>
          <Field label="Reason (the tech reads this)" help={`${form.reason.length} of ${REASON_MAX} characters`}>
            <Input maxLength={REASON_MAX} value={form.reason} onChange={(event) => set({ reason: event.target.value })} />
          </Field>
        </div>
        <Field label="Source (label section, card rule, or owner)">
          <Input value={form.source} onChange={(event) => set({ source: event.target.value })} />
        </Field>
        <Checkbox
          id="mix-rule-jar-test"
          label="Jar test first"
          checked={form.jarTestRequired}
          onChange={(event) => set({ jarTestRequired: event.target.checked })}
        />
        {children}
      </CardBody>
    </>
  );
}

// The products for one tank, 2 to 5. A product picked from the list goes into the tank at once; its X takes it out.
function TankCheck({ products }) {
  const [tank, setTank] = useState([]);
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  // Every change to the tank clears the answer and outdates a check still running.
  const lastRequest = useRef(0);
  const nameOf = (id) => products.find((p) => p.id === id)?.name || "Unknown product";

  async function checkTank() {
    const request = lastRequest.current + 1;
    lastRequest.current = request;
    setChecking(true);
    setError("");
    // An answer from an earlier check never stays on screen while this one runs or after it fails.
    setResult(null);
    try {
      const ids = tank.join(",");
      const data = await readJson(await adminFetch(`/admin/product-mix-rules/check?productIds=${encodeURIComponent(ids)}`));
      // A later request, or a changed tank, wins over this answer.
      if (lastRequest.current === request) setResult(data);
    } catch {
      if (lastRequest.current === request) setError("Check failed. Try again.");
    } finally {
      if (lastRequest.current === request) setChecking(false);
    }
  }

  function change(next) {
    lastRequest.current += 1;
    setChecking(false);
    setError("");
    setResult(null);
    setTank(next);
  }

  return (
    <Card>
      <CardBody className="grid gap-3">
        <p className="text-14 text-ink-secondary">Pick 2 to {TANK_MAX} products. You see the answer for each pair. It is a warning only.</p>
        <ProductPicker label="Tank products" value="" disabled={tank.length >= TANK_MAX} onChange={(id) => change([...tank, id])}
          products={products.filter((p) => !tank.includes(p.id))} />
        {tank.length > 0 && (
          <ul aria-label="In the tank" className="m-0 grid list-none gap-1 p-0">
            {tank.map((id) => (
              <li key={id} className="flex min-h-11 items-center justify-between gap-2 text-16">
                {nameOf(id)}
                <Button variant="ghost" aria-label={`Take ${nameOf(id)} out of the tank`} onClick={() => change(tank.filter((item) => item !== id))}>
                  <X size={20} strokeWidth={1.8} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <Button className="justify-self-start" onClick={checkTank} loading={checking} disabled={checking || tank.length < 2}>Check</Button>
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        {result && (
          <ul className="m-0 grid list-none gap-2 p-0" aria-label="Tank check result">
            {result.pairs.map((pair) => (
              <li key={`${pair.productAId}-${pair.productBId}`} className="rounded-sm border-hairline border-zinc-200 p-3">
                <div className="flex flex-wrap items-center gap-2 text-14 font-medium">
                  <span>{pair.productAName || nameOf(pair.productAId)} + {pair.productBName || nameOf(pair.productBId)}</span>
                  <VerdictBadge verdict={pair.verdict} />
                  {pair.jarTestRequired && <Badge tone="warn">Jar test first</Badge>}
                </div>
                <div className="mt-1 text-14 text-zinc-700">{pair.reason}</div>
                {pair.entries.length > 1 && (
                  <ul className="mt-1 list-disc pl-5 text-14 text-ink-secondary">
                    {/* The server lists the headline entry first; the rest are every other match, once. */}
                    {pair.entries.slice(1).map((entry, i) => (
                      // An older catalog note under a pair rule carries no verdict of its own.
                      <li key={i}>{entry.verdict ? `${VERDICT_TEXT[entry.verdict]?.label || entry.verdict}: ` : ""}{entry.reason}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

function RuleRow({ rule, onOpen }) {
  return (
    <button
      type="button"
      id={`rule-${rule.id}`}
      onClick={() => onOpen(rule.id)}
      className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left hover:bg-[var(--surface-hover)] u-focus-ring"
    >
      <span className="grid min-w-0 flex-1 gap-1">
        <span className="text-16 font-medium text-ink-primary">{pairName(rule)}</span>
        <span className="flex flex-wrap items-center gap-1">
          <VerdictBadge verdict={rule.verdict} />
          {rule.jarTestRequired && <Badge tone="warn">Jar test first</Badge>}
        </span>
        <span className="text-14 text-ink-secondary">{rule.reason}</span>
        <span className="text-14 text-ink-secondary" title={rule.source || undefined}>{sourceLabel(rule.source)}</span>
      </span>
      <ChevronRight size={20} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-ink-secondary" />
    </button>
  );
}

// One list of rules at every width. A row opens its rule.
function RuleList({ rules, loading, error, onRetry, query, onQuery, onOpen, returnTo }) {
  const words = tokenizeCatalogText(query);
  const found = rules.filter((rule) => matchesAllCatalogTokens(ruleWords(rule), words));
  // Back from a rule: the list shows the same row again, not its top.
  useEffect(() => {
    const row = document.getElementById(`rule-${returnTo}`);
    row?.scrollIntoView?.({ block: "center", behavior: "instant" });
    row?.focus({ preventScroll: true });
  }, []);
  return (
    <section aria-label="Mix safety rules" className="grid gap-4">
      <SearchInput value={query} onChange={(event) => onQuery(event.target.value)} aria-label="Search mix rules" />
      {error && <ActionFeedback error onRetry={onRetry}>{error}</ActionFeedback>}
      {!error && !found.length && (
        <p className="m-0 py-8 text-center text-14 text-ink-secondary" role="status">
          {loading ? "Loading mix rules…" : rules.length ? "No rules found" : "No rules yet."}
        </p>
      )}
      {found.length > 0 && (
        <Card className="divide-y divide-hairline divide-zinc-200 overflow-hidden">
          {found.map((rule) => (
            <RuleRow key={rule.id} rule={rule} onOpen={onOpen} />
          ))}
        </Card>
      )}
    </section>
  );
}

// A move within this tab keeps the open form (useOpenService asks). Old links read ?tab=protocols&protocolTab=mix-safety.
export const staysOnMixSafety = ({ searchParams: p }) =>
  (p.get("tab") === "protocols" ? p.get("protocolTab") : p.get("tab")) === "mix-safety";

// The rules and the tank check, or the open rule in their place. While a rule saves, the page's lock holds all of it.
export default function MixSafetySection({ opened, saving, setSaving, onNotice }) {
  const { openId, open, replace, close } = opened;
  const [view, setView] = useState("rules");
  const [rules, setRules] = useState([]);
  const [products, setProducts] = useState([]);
  const [groups, setGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [query, setQuery] = useState("");
  // The rule as it was read when its form opened; null for a new one.
  const [editing, setEditing] = useState(null);
  const [saved, setSaved] = useState(EMPTY_FORM);
  const [form, setForm] = useState(EMPTY_FORM);
  const [error, setError] = useState("");
  const [outdated, setOutdated] = useState(false);
  const [pending, setPending] = useState(false);
  // Add rule on a pair that already has an active rule: the server answers 409 with that rule; offer to edit it.
  const [existing, setExisting] = useState(null);
  // The form opens on what the link names. An open form keeps its rule and typing when a newer list lacks it.
  const named = [...rules, editing].find((rule) => rule?.id === openId);
  const formOpen = openId === NEW || Boolean(named);
  // The copy on screen. Remove asks about it: an answer after it was replaced or left does nothing.
  const shown = formOpen ? editing : null;
  const { ask, dialog } = useAdminDialogs(shown);
  const unsaved = formOpen && Object.keys(changedFields(saved, form)).length > 0;
  useUnsavedLeaveGuard(unsaved, undefined, { samePageKeepsWork: staysOnMixSafety });

  async function loadRules() {
    setLoading(true);
    setLoadError("");
    try {
      const data = await readJson(await adminFetch("/admin/product-mix-rules"));
      setRules(data.rules || []);
      setProducts(data.products || []);
      setGroups(data.groups || []);
      return data.rules || [];
    } catch (err) {
      setLoadError(err.message || "Could not load the mix rules");
      return null;
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { loadRules(); }, []);
  // A link to a rule the list does not have opens the list. A list that did not load keeps the link.
  useEffect(() => {
    if (openId && !formOpen && !loading && !loadError) close();
  }, [openId, formOpen, loading, loadError]);

  function openForm(rule) {
    const values = rule ? formOf(rule) : EMPTY_FORM;
    setEditing(rule);
    setSaved(values);
    setForm(values);
    setError("");
    setOutdated(false);
    setExisting(null);
  }

  useLayoutEffect(() => {
    if (formOpen) openForm(named ?? null);
  }, [openId, formOpen]);

  // A finished save or removal goes back to the list, so leaving asks nothing.
  async function finish(message) {
    onNotice(message);
    await loadRules();
    setSaved(form);
    close();
  }

  async function saveRule() {
    setSaving(true);
    setError("");
    setExisting(null);
    const body = {
      productAId: form.productAId,
      productBId: form.mode === "product" ? form.productBId : null,
      groupB: form.mode === "group" ? form.groupB : null,
      verdict: form.verdict,
      reason: form.reason,
      source: form.source,
      jarTestRequired: form.jarTestRequired,
      // An edit carries the version it was loaded at; the server answers 409 record_changed when the rule changed
      // since.
      ...(form.id ? { version: form.version } : {}),
    };
    try {
      await readJson(await (form.id
        ? adminFetch(`/admin/product-mix-rules/${form.id}`, { method: "PUT", body })
        : adminFetch("/admin/product-mix-rules", { method: "POST", body })));
      await finish("Rule saved");
    } catch (err) {
      setError(err.message || "Could not save the rule");
      setOutdated(err.data?.code === "record_changed");
      // Edit that rule opens the server's copy of that pair's rule. The list reads it again for its product names.
      const current = !form.id && err.status === 409 ? err.data?.rule : null;
      if (current) {
        setExisting(current);
        setRules((list) => [...list.filter((rule) => rule.id !== current.id), current]);
        loadRules();
      }
    } finally {
      setSaving(false);
    }
  }

  async function removeRule(rule) {
    if (!(await ask(`Remove the rule for ${pairName(rule)}?`, { confirmLabel: "Remove" }))) return;
    setSaving(true);
    setError("");
    try {
      await readJson(await adminFetch(`/admin/product-mix-rules/${rule.id}?version=${rule.version}`, { method: "DELETE" }));
      await finish("Rule removed");
    } catch (err) {
      setError(err.message || "Could not remove the rule");
      setOutdated(err.data?.code === "record_changed");
    } finally {
      setSaving(false);
    }
  }

  const openCopy = useRef(null);
  openCopy.current = shown;
  async function loadLatest() {
    setPending(true);
    const rows = await loadRules();
    setPending(false);
    // The form may have been closed while the list was read.
    if (openCopy.current !== editing) return;
    const latest = rows?.find((rule) => rule.id === editing.id);
    if (!latest) return setError(rows ? "This rule was removed. Add it again to bring it back." : "The latest values did not load. Try again.");
    openForm(latest);
    onNotice("Latest values loaded");
  }

  // On a phone the last row and the last button scroll clear of the lowest 140 px (tab bar, Safari).
  return (
    <fieldset disabled={saving} className="m-0 grid min-w-0 gap-4 border-0 p-0 pb-36 md:pb-0">
      <Tabs variant="section" value={formOpen ? "form" : view} onValueChange={setView}>
        {!formOpen && (
          <TabList scrollable aria-label="Mix safety tools">
            <Tab value="rules">Rules</Tab>
            <Tab value="tank">Tank check</Tab>
          </TabList>
        )}
        <TabPanel value="rules">
          <RuleList
            rules={rules}
            loading={loading}
            error={loadError}
            onRetry={loadRules}
            query={query}
            onQuery={setQuery}
            onOpen={open}
            returnTo={editing?.id}
          />
        </TabPanel>
        <TabPanel value="tank" keepMounted>
          <TankCheck products={products} />
        </TabPanel>
        {formOpen && (
          <OpenRecord key={openId} onBack={close}>
            <RuleForm form={form} setForm={setForm} products={products} groups={groups}>
              {error && <ActionFeedback error>{error}</ActionFeedback>}
              {existing && (
                <div className="flex flex-wrap items-center gap-2 text-14">
                  <span>Current rule: {VERDICT_TEXT[existing.verdict]?.label || existing.verdict}. {existing.reason}</span>
                  <Button variant="ghost" onClick={() => replace(existing.id)}>Edit that rule</Button>
                </div>
              )}
              <SaveActions
                outdated={outdated}
                onLoadLatest={loadLatest}
                label="Save rule"
                onSave={saveRule}
                saving={saving || pending}
                disabled={!unsaved}
                onCancel={close}
              />
              {editing && !outdated && (
                <div className="mt-2 border-t border-hairline border-zinc-200 pt-4">
                  {/* A phone does not always focus a tapped button; the question gives focus back to this one. */}
                  <Button variant="ghost" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); removeRule(editing); }}>
                    Remove rule
                  </Button>
                </div>
              )}
            </RuleForm>
          </OpenRecord>
        )}
      </Tabs>
      {dialog}
    </fieldset>
  );
}
