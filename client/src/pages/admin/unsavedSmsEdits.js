// admin-ui-standard: v1
import { useEffect } from "react";
import { variantDraftId } from "./SmsTemplateVariants";

export function variantDraftFrom(variant = {}) {
  return {
    variantKey: variant.variant_key || "",
    name: variant.name || variant.variant_key || "",
    body: variant.body || "",
    weight: variant.weight ?? 1,
    status: variant.status || "active",
    isControl: !!variant.is_control,
  };
}

export const isTextUnsaved = (template, drafts) => drafts[template.id] !== undefined && drafts[template.id] !== template.body;

// The unsaved templates in words for the question; empty when all is saved.
function unsavedSmsEdits({ templates, drafts, variantsByKey, variantDrafts, variantEditing }) {
  const variantUnsaved = (templateKey, variant) => {
    const id = variantDraftId(templateKey, variant?.variant_key);
    return Boolean(variantEditing[id]) && JSON.stringify(variantDrafts[id]) !== JSON.stringify(variantDraftFrom(variant));
  };
  const unsaved = templates.filter((t) => isTextUnsaved(t, drafts)
    || [undefined, ...(variantsByKey[t.template_key] || [])].some((v) => variantUnsaved(t.template_key, v)));
  if (unsaved.length > 1) return `${unsaved.length} text templates`;
  return unsaved.length ? `“${unsaved[0].name}”` : "";
}

// Tells the screen around the templates what is unsaved, and that nothing is once they close.
export function useReportUnsavedSms(edits, onUnsaved) {
  const unsaved = unsavedSmsEdits(edits);
  useEffect(() => {
    onUnsaved?.(unsaved);
    return () => onUnsaved?.("");
  }, [onUnsaved, unsaved]);
}
