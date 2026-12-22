// admin-ui-standard: v1
import { Badge, Button, Card, CardBody, SearchInput, Switch, cn } from "../../components/ui";

const plain = (value) => String(value || "").toLowerCase().replace(/[-_]+/g, " ");

export function categoryLabel(category) {
  const label = plain(category) || "other";
  return label[0].toUpperCase() + label.slice(1);
}

// Every word must appear in the name, category, key or wording.
function matches(template, search) {
  const text = plain([template.name, template.category, template.template_key, template.body].join(" "));
  return plain(search).split(/\s+/).every((word) => text.includes(word));
}

function byCategory(templates) {
  const groups = new Map();
  for (const t of templates) {
    if (!groups.has(t.category)) groups.set(t.category, []);
    groups.get(t.category).push(t);
  }
  return [...groups];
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

export function SmsTemplateList({ templates, search, onSearch, selectedId, isUnsaved, togglingIds, onSelect, onToggle }) {
  const found = templates.filter((t) => matches(t, search));
  return (
    <div className="flex flex-col gap-3">
      <SearchInput aria-label="Search text templates" value={search} onChange={(e) => onSearch(e.target.value)} />
      <div role="status" className="text-14 text-ink-secondary">
        {search.trim() ? `${found.length} of ${templates.length}` : templates.length} text templates
      </div>
      {found.length ? null : (
        <div className="flex flex-col items-start gap-2 text-14 text-ink-secondary">
          No text template matches this search.
          <Button variant="ghost" size="sm" onClick={() => onSearch("")}>Clear search</Button>
        </div>
      )}
      {byCategory(found).map(([category, rows]) => (
        <section key={category} aria-label={categoryLabel(category)}>
          <h3 className="mb-1 text-14 font-medium text-ink-primary">
            {categoryLabel(category)} <span className="font-normal text-ink-tertiary">{rows.length}</span>
          </h3>
          <Card>
            <ul className="divide-y divide-zinc-200">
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
            </ul>
          </Card>
        </section>
      ))}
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

export function SmsTemplateIssues({ issues, onOpen, onRefresh }) {
  return (
    <Card>
      <CardBody>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
          <div className="text-14 font-medium text-ink-primary">Recent template issues</div>
          <Button size="sm" onClick={onRefresh}>Refresh</Button>
        </div>
        <div className="flex flex-col gap-2">
          {issues.map((issue) => {
            const meta = issueMetadata(issue);
            const source = [meta.workflow, meta.entity_type, meta.entity_id].filter(Boolean).join(" · ");
            return (
              <button
                key={issue.id || `${meta.template_key}-${issue.created_at}`}
                type="button"
                onClick={() => onOpen(meta.template_key)}
                className="w-full rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-2 text-left transition-colors hover:bg-zinc-100"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="font-mono text-14 text-ink-primary">{meta.template_key || "unknown_template"}</span>
                  <span className="text-14 text-ink-tertiary">{issueTime(issue.created_at)}</span>
                </div>
                <div className="mt-1 text-14 text-ink-secondary">
                  {meta.event_type || "render_issue"}: {meta.reason || "Template could not render"}
                </div>
                {source ? <div className="mt-1 text-14 text-ink-tertiary">{source}</div> : null}
                {meta.unresolved_placeholders?.length ? (
                  <div className="mt-1 text-14 text-alert-fg">{meta.unresolved_placeholders.map((key) => `{${key}}`).join(", ")}</div>
                ) : null}
              </button>
            );
          })}
        </div>
      </CardBody>
    </Card>
  );
}
