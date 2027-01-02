// admin-ui-standard: v1
import { useEffect, useRef } from "react";
import { Badge, Button, Card, SearchInput, Switch, cn } from "../../components/ui";
import { byName } from "../../lib/by-name";
import KeptRows from "../../components/admin/KeptRows";
import { categoryLabel, matchesSearch } from "./SmsTemplateList";

const rowId = (key) => `email-template-row-${key}`;

export function showEmailTemplateRow(key) {
  return window.setTimeout(() => document.getElementById(rowId(key))?.scrollIntoView({ block: "center", behavior: "instant" }), 80);
}

function TemplateRow({ template: t, selected, busy, onSelect, onToggleStatus }) {
  const status = String(t.status || "draft").toLowerCase();
  const active = status === "active";
  return (
    <li id={rowId(t.template_key)} className={cn("flex items-center gap-3 px-4", selected && "bg-zinc-100")}>
      <button
        type="button"
        aria-label={`Open ${t.name}`}
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelect(t.template_key)}
        className="min-h-14 min-w-0 flex-1 py-2 text-left"
      >
        <span className="flex flex-wrap items-center gap-2 text-14 font-medium text-ink-primary">
          {t.name}
          {active ? null : <Badge tone="neutral">{categoryLabel(status)}</Badge>}
          {t.draft_count && status !== "draft" ? <Badge tone="strong">Draft waiting</Badge> : null}
        </span>
        <span className="mt-0.5 block truncate text-14 text-ink-secondary">{t.description || categoryLabel(t.purpose)}</span>
      </button>
      <Switch
        checked={active}
        disabled={busy}
        aria-label={`${active ? "Disable" : "Enable"} ${t.name}`}
        onChange={(next) => onToggleStatus(t, next)}
      />
    </li>
  );
}

// A view's rows: the last ones at once, locked until the server has answered. A failed read says so above the card, so
// here it shows no row and no "none" that nobody read.
export function ViewRows({ read, what, held = !read.known, children }) {
  if (read.error && !read.known) return null;
  return <KeptRows read={{ ...read, error: null }} what={what} held={held}>{children}</KeptRows>;
}

export function EmailTemplateList({ read, templates, search, onSearch, selectedKey, busy, onSelect, onToggleStatus }) {
  const found = templates.filter((t) => matchesSearch(search, [t.name, t.template_key, t.mode, t.purpose, t.description]));
  return (
    <div className="flex flex-col gap-3">
      <SearchInput aria-label="Search email templates" value={search} onChange={(e) => onSearch(e.target.value)} />
      <ViewRows read={read} what="email templates"><div className="flex flex-col gap-3">
      <div role="status" className="text-14 text-ink-secondary">
        {search.trim() ? `${found.length} of ${templates.length}` : templates.length} email templates
      </div>
      {found.length ? null : (
        <div className="flex flex-col items-start gap-2 text-14 text-ink-secondary">
          No email template matches this search.
          <Button variant="ghost" size="sm" onClick={() => onSearch("")}>Clear</Button>
        </div>
      )}
      {["service", "marketing"].map((mode) => {
        const rows = found.filter((t) => (t.mode === "marketing" ? "marketing" : "service") === mode).sort(byName);
        return rows.length ? (
          <section key={mode} aria-label={categoryLabel(mode)}>
            <h3 className="mb-1 text-14 font-medium text-ink-primary">
              {categoryLabel(mode)} <span className="font-normal text-ink-tertiary">{rows.length}</span>
            </h3>
            <Card>
              <ul className="divide-x-0 divide-y divide-solid divide-zinc-200">
                {rows.map((t) => (
                  <TemplateRow
                    key={t.template_key}
                    template={t}
                    selected={t.template_key === selectedKey}
                    busy={busy}
                    onSelect={onSelect}
                    onToggleStatus={onToggleStatus}
                  />
                ))}
              </ul>
            </Card>
          </section>
        ) : null;
      })}
      </div></ViewRows>
    </div>
  );
}

// A phone or tablet shows the list or the template staff opened; a desktop shows both.
export function EmailTemplatePanes({ list, open, selectedKey, onBack, children }) {
  const pane = useRef(null);
  const rowTimer = useRef();
  useEffect(() => () => window.clearTimeout(rowTimer.current), []);
  useEffect(() => {
    if (open) pane.current.scrollIntoView?.({ block: "start", behavior: "instant" });
  }, [open, selectedKey]);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 xl:grid-cols-[minmax(280px,360px)_minmax(0,1fr)]">
      <div className={cn("min-w-0 xl:sticky xl:top-52 xl:max-h-[calc(100vh-14rem)] xl:overflow-y-auto", open && "max-xl:hidden")}>{list}</div>
      <div ref={pane} className={cn("min-w-0 scroll-mt-32 space-y-4 md:scroll-mt-52", !open && "max-xl:hidden")}>
        <Button variant="ghost" className="xl:!hidden" onClick={() => { onBack(); rowTimer.current = showEmailTemplateRow(selectedKey); }}>Back</Button>
        {children}
      </div>
    </div>
  );
}
