// admin-ui-standard: v1
import { useEffect, useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Badge, Button, Card, SearchInput, Switch, cn } from "../../components/ui";
import { byName } from "../../lib/by-name";
import { HoldUntilFresh, PhoneListLoading } from "../../hooks/usePhoneListReturn";

const plain = (value) => String(value || "").toLowerCase().replace(/[-_]+/g, " ");

export function categoryLabel(category) {
  const label = plain(category) || "other";
  return label[0].toUpperCase() + label.slice(1);
}

// Every word must appear in one of the fields.
export function matchesSearch(search, fields) {
  const text = plain(fields.join(" "));
  return plain(search).split(/\s+/).every((word) => text.includes(word));
}

// The groups in the order a customer meets them, A to Z inside each. A category not listed here still shows, after these.
const GROUP_ORDER = ["leads", "estimates", "appointments", "visits", "billing", "plans", "marketing", "hiring"];
const SWITCHED_OFF = "Switched off";

function byGroup(templates, groupOf) {
  const others = [...new Set(templates.map(groupOf))].filter((name) => name !== SWITCHED_OFF).sort();
  return [...new Set([...GROUP_ORDER.map(categoryLabel), ...others, SWITCHED_OFF])]
    .map((name) => [name, templates.filter((t) => groupOf(t) === name).sort(byName)])
    .filter(([, rows]) => rows.length);
}

function TemplateRow({ template: t, selected, unsaved, toggling, onSelect, onToggle }) {
  return (
    <li id={`sms-template-row-${t.template_key}`} className={cn("flex items-center gap-3 px-4", selected && "bg-zinc-100")}>
      <button
        type="button"
        aria-label={`Open ${t.name}`}
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect(t)}
        className="min-h-14 min-w-0 flex-1 py-2 text-left"
      >
        <span className="flex flex-wrap items-center gap-2 text-14 font-medium text-ink-primary">
          {t.name}
          {t.is_internal ? <Badge tone="neutral">Internal</Badge> : null}
          {unsaved ? <Badge tone="strong">Not saved</Badge> : null}
        </span>
        <span className="mt-0.5 block truncate text-14 text-ink-secondary">{t.body}</span>
      </button>
      <Switch
        aria-label={`${t.is_active ? "Disable" : "Enable"} ${t.name}`}
        checked={t.is_active}
        disabled={toggling}
        onChange={() => onToggle(t)}
      />
    </li>
  );
}

function TemplateGroup({ name, open, onOpenChange, children }) {
  return (
    <details
      open={open}
      onToggle={(e) => onOpenChange?.(name, e.currentTarget.open)}
      className="group border-0 border-b border-solid border-zinc-200 last:border-b-0"
    >
      <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-3 px-4 text-16 font-medium text-ink-primary u-focus-ring [&::-webkit-details-marker]:hidden">
        {name}
        <ChevronDown size={18} aria-hidden="true" className="shrink-0 text-ink-secondary group-open:rotate-180" />
      </summary>
      <ul className="divide-y divide-zinc-200 border-0 border-t border-solid border-zinc-200">{children}</ul>
    </details>
  );
}

export function SmsTemplateList({ templates, loading, held, search, onSearch, selectedId, isUnsaved, togglingIds, onSelect, onToggle }) {
  const [openGroups, setOpenGroups] = useState({});
  // As the screen opened: a text switched off by mistake stays in place, one tap from being switched back on.
  // "Opened" is the server's first answer: until then (`held`) the rows are the last copy.
  const offAtOpen = useMemo(() => new Set(templates.filter((t) => !t.is_active).map((t) => t.id)), [held]);
  const groupOf = (t) => (offAtOpen.has(t.id) ? SWITCHED_OFF : categoryLabel(t.category));
  const setGroupOpen = (name, open) => setOpenGroups((prev) => (Boolean(prev[name]) === open ? prev : { ...prev, [name]: open }));
  const selected = templates.find((t) => t.id === selectedId);
  const selectedGroup = selected && groupOf(selected);
  // A template opened from a link or a problem opens its group too, so Back lands on its row.
  useEffect(() => {
    if (selectedGroup) setOpenGroups((prev) => ({ ...prev, [selectedGroup]: true }));
  }, [selectedId, selectedGroup]);

  const searching = Boolean(search.trim());
  const found = templates.filter((t) => matchesSearch(search, [t.name, t.category, t.template_key, t.body]));
  return (
    <div className="flex flex-col gap-3">
      <SearchInput aria-label="Search text templates" value={search} onChange={(e) => onSearch(e.target.value)} />
      {loading ? <PhoneListLoading>Loading templates…</PhoneListLoading> : found.length ? (
        <HoldUntilFresh held={held}><Card className="overflow-hidden">
          {byGroup(found, groupOf).map(([name, rows]) => (
            // A search opens every match without changing which groups were open before it.
            <TemplateGroup
              key={searching ? `search:${name}` : name}
              name={name}
              open={searching || Boolean(openGroups[name])}
              onOpenChange={searching ? undefined : setGroupOpen}
            >
              {rows.map((t) => (
                <TemplateRow
                  key={t.id}
                  template={t}
                  selected={t.id === selectedId}
                  unsaved={isUnsaved(t)}
                  toggling={Boolean(togglingIds[t.id])}
                  onSelect={onSelect}
                  onToggle={onToggle}
                />
              ))}
            </TemplateGroup>
          ))}
        </Card></HoldUntilFresh>
      ) : (
        <div role="status" className="flex flex-col items-start gap-2 text-14 text-ink-secondary">
          No text template matches this search.
          <Button variant="ghost" size="sm" onClick={() => onSearch("")}>Clear</Button>
        </div>
      )}
    </div>
  );
}

function issueMetadata(issue = {}) {
  const value = issue.metadata || {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function issueTime(value) {
  const date = new Date(value || NaN);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// Says what went wrong with the template, never that nothing was sent: some senders fall back to stock wording.
function issueReason(meta) {
  const missing = Array.isArray(meta.unresolved_placeholders) ? meta.unresolved_placeholders : [];
  if (missing.length) return `Could not fill in the ${missing.map(plain).join(", ")}`;
  if (meta.event_type === "missing_template") return "This template no longer exists";
  if (meta.event_type === "missing_required_placeholder") return "The text is missing a part it needs";
  return "The text could not be prepared";
}

export function SmsTemplateIssues({ issues, onOpen }) {
  return (
    <section aria-label="Needs fixing">
      <h3 className="mb-1 text-14 font-medium text-ink-primary">Needs fixing</h3>
      <Card>
        <ul className="divide-y divide-zinc-200">
          {issues.map((issue) => {
            const meta = issueMetadata(issue);
            return (
              <li key={issue.id} className="flex">
                <button type="button" onClick={() => onOpen(meta.template_key)} className="min-h-14 min-w-0 flex-1 px-4 py-2 text-left">
                  <span className="flex items-center justify-between gap-3 text-14 font-medium text-ink-primary">
                    <span className="min-w-0 [overflow-wrap:anywhere]">{issue.template_name || categoryLabel(meta.template_key)}</span>
                    <span className="shrink-0 font-normal text-ink-tertiary">{issueTime(issue.created_at)}</span>
                  </span>
                  <span className="mt-0.5 block text-14 text-alert-fg">{issueReason(meta)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </Card>
    </section>
  );
}
