import { useRef, useState } from "react";
import { adminFetch } from "../utils/admin-fetch";
import { uuid } from "../utils/ibSession";

// Puts something that is not in Inventory or Equipment on the Order list. Nothing is bought.
// A failed send keeps everything. Sent again unchanged it keeps its id, so the office never gets it twice. `kept`: a ref that outlives
// the form, for one that can close and open again.
export function useSendAsk(onSent, setError, kept) {
  const [sending, setSending] = useState(false);
  const own = useRef({});
  const attempt = kept || own;
  const send = async (fields, photos) => {
    const words = JSON.stringify(fields);
    if (attempt.current.words !== words || attempt.current.photos !== photos) attempt.current = { id: uuid(), words, photos };
    const form = new FormData();
    form.append("clientId", attempt.current.id);
    Object.entries(fields).forEach(([key, value]) => form.append(key, value));
    photos.forEach((photo) => form.append("photos", photo.file));
    setSending(true);
    setError("");
    try {
      await adminFetch("/admin/inventory/item-asks", { method: "POST", body: form });
      onSent();
    } catch (err) {
      setError(err?.status < 500 ? err.message : "Not sent. Check your signal and try again.");
      setSending(false);
    }
  };
  return { sending, send };
}
