// admin-ui-standard: v1
import { ActionFeedback, Badge, Button, Input, Select, Switch, Textarea } from "../../components/ui";

export function variantDraftId(templateKey, variantKey) {
  return `${templateKey}:${variantKey || "__new__"}`;
}

// The one form for a new variant and a saved one. A saved variant keeps its key.
function VariantForm({ draft, savedKey, saving, onField, onSave, onCancel }) {
  return (
    <fieldset disabled={saving} className="m-0 min-w-0 flex-1 border-0 p-0">
      <div className="grid gap-2 md:grid-cols-4">
        <Input
          aria-label="Variant key"
          value={savedKey || draft.variantKey}
          disabled={Boolean(savedKey)}
          onChange={(e) => onField("variantKey", e.target.value)}
          placeholder="variant_key"
        />
        <Input aria-label="Variant name" value={draft.name} onChange={(e) => onField("name", e.target.value)} placeholder="Name" />
        <Input aria-label="Variant weight" type="number" min="0" step="0.1" value={draft.weight} onChange={(e) => onField("weight", e.target.value)} />
        <Select aria-label="Variant status" value={draft.status} onChange={(e) => onField("status", e.target.value)}>
          <option value="active">Active</option>
          <option value="draft">Draft</option>
          <option value="paused">Paused</option>
        </Select>
      </div>
      <Textarea
        className="mt-2"
        aria-label="Variant body"
        value={draft.body}
        onChange={(e) => onField("body", e.target.value)}
        rows={3}
        placeholder="Variant body"
      />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        <label className="flex min-h-11 items-center gap-2 text-14 text-ink-secondary">
          <Switch checked={draft.isControl} onChange={() => onField("isControl", !draft.isControl)} />
          Control
        </label>
        <div className="flex items-center gap-2">
          <Button variant="primary" size="sm" onClick={onSave}>Save Variant</Button>
          <Button variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
        </div>
      </div>
    </fieldset>
  );
}

function VariantSummary({ variant, saving, onEdit, onDelete }) {
  const name = variant.name || variant.variant_key;
  return (
    <>
      <div className="min-w-[220px] flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-14 font-medium text-ink-primary">{name}</span>
          <Badge tone={variant.status === "active" ? "strong" : "neutral"}>{variant.status || "draft"}</Badge>
          {variant.is_control ? <Badge tone="neutral">Control</Badge> : null}
        </div>
        <div className="mt-1 whitespace-pre-wrap text-14 text-ink-secondary">{variant.body}</div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <div className="font-mono text-14 u-nums text-ink-tertiary">w{variant.weight ?? 1}</div>
        <Button size="sm" onClick={onEdit}>Edit</Button>
        <Button variant="ghost" size="sm" aria-label={`Delete ${name}`} onClick={onDelete} disabled={saving}>Delete</Button>
      </div>
    </>
  );
}

// `state` and `actions` live in the templates tab, so a variant draft outlives its closed editor.
export function SmsTemplateVariants({ templateKey, state, actions }) {
  const saving = Boolean(state.saving);
  const loaded = state.byKey[templateKey];
  const variants = loaded || [];
  const loadError = state.loadErrors[templateKey];

  const row = (variant) => {
    const savedKey = variant?.variant_key;
    const id = variantDraftId(templateKey, savedKey);
    return (
      <div key={variant?.id || id} className="flex flex-wrap items-start justify-between gap-3 rounded-xs border-hairline border-zinc-200 bg-white p-2">
        {state.editing[id] ? (
          <VariantForm
            draft={state.drafts[id]}
            savedKey={savedKey}
            saving={saving}
            onField={(field, value) => actions.setField(id, field, value)}
            onSave={() => actions.save(templateKey, savedKey)}
            onCancel={() => actions.cancel(id)}
          />
        ) : (
          <VariantSummary
            variant={variant}
            saving={saving}
            onEdit={() => actions.edit(templateKey, variant)}
            onDelete={() => actions.remove(templateKey, variant)}
          />
        )}
        {state.errors[id] ? <div role="alert" className="w-full text-14 text-alert-fg">{state.errors[id]}</div> : null}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-2 rounded-xs border-hairline border-zinc-200 bg-zinc-50 p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="text-14 font-medium text-ink-primary">Variants</div>
        <div className="flex items-center gap-2">
          {state.loadingKey === templateKey ? <div className="text-14 text-ink-tertiary">Loading…</div> : null}
          <Button size="sm" onClick={() => actions.add(templateKey)}>Add Variant</Button>
        </div>
      </div>
      {state.editing[variantDraftId(templateKey)] ? row(null) : null}
      {loadError ? (
        <ActionFeedback error onRetry={() => actions.load(templateKey)}>Variants could not load: {loadError}</ActionFeedback>
      ) : variants.map(row)}
      {!loadError && loaded && !variants.length ? (
        <div className="text-14 text-ink-tertiary">No active SMS variants configured for this template.</div>
      ) : null}
    </div>
  );
}
