// admin-ui-standard: v1
import { useRef, useState } from "react";
import ProductPhoto from "../ProductPhoto";
import { Button } from "../ui";
import { adminFetch } from "../../utils/admin-fetch";

// The office's photo of one product or piece of equipment: see it, add it or replace it. Staff only.
export default function PhotoEditor({ url, name, path, size = 72, showToast, onSaved }) {
  const input = useRef(null);
  const [saving, setSaving] = useState(false);
  const savePhoto = async (event) => {
    const [file] = event.target.files;
    event.target.value = "";
    if (!file) return;
    const form = new FormData();
    form.append("photo", file);
    setSaving(true);
    try {
      await adminFetch(path, { method: "POST", body: form });
      showToast?.("Photo saved");
      onSaved?.();
    } catch (e) {
      showToast?.(`Failed: ${e.message}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-3 pb-3">
      <ProductPhoto url={url} size={size} enlarge={name} />
      <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" onChange={savePhoto} aria-label={`Photo of ${name}`} className="hidden" />
      <Button onClick={() => input.current?.click()} disabled={saving}>
        {saving ? "Saving…" : url ? "Replace photo" : "Add photo"}
      </Button>
    </div>
  );
}
