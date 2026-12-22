// admin-ui-standard: v1
import { Badge, Button, Card, CardBody, Textarea } from "../../components/ui";
import { categoryLabel } from "./SmsTemplateList";
import { SmsTemplateVariants } from "./SmsTemplateVariants";

function variableNames(value) {
  try {
    const names = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(names) ? names : [];
  } catch {
    return [];
  }
}

export function SmsTemplateEditor({ template: t, draft, error, saving, deleting, onDraft, onSave, onDelete, variants }) {
  const names = variableNames(t.variables);
  const unsaved = draft !== undefined && draft !== t.body;
  return (
    <Card>
      <CardBody className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-16 font-medium text-ink-primary">{t.name}</h3>
          <Badge tone="neutral">{categoryLabel(t.category)}</Badge>
          {t.is_internal ? <Badge tone="neutral">Internal</Badge> : null}
          {t.is_active ? null : <Badge tone="neutral">Off</Badge>}
        </div>
        <Textarea aria-label={`${t.name} text`} rows={7} value={draft ?? t.body ?? ""} onChange={(e) => onDraft(e.target.value)} />
        {error ? <div role="alert" className="text-14 text-alert-fg">{error}</div> : null}
        {names.length ? (
          <div className="flex flex-wrap gap-1">
            {names.map((name) => (
              <span key={name} className="rounded-xs border-hairline border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-14 text-ink-tertiary">
                {`{${name}}`}
              </span>
            ))}
          </div>
        ) : null}
        <div className="flex items-center gap-2">
          <Button variant="primary" onClick={onSave} disabled={saving || !unsaved}>{saving ? "Saving…" : "Save"}</Button>
          {unsaved ? <Button variant="ghost" onClick={() => onDraft(undefined)}>Undo changes</Button> : null}
          {onDelete ? <Button variant="ghost" aria-label={`Delete ${t.name}`} onClick={onDelete} disabled={deleting}>Delete</Button> : null}
        </div>
        <SmsTemplateVariants templateKey={t.template_key} {...variants} />
      </CardBody>
    </Card>
  );
}
