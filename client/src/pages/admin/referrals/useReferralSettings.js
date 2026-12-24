// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";

const changedFields = (saved, draft) => Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== saved[key]));

// The Settings tab: the saved values, the edit in progress and its save. A save sends only the fields that were
// changed, so it can never write an old value, or a default, over a field nobody touched.
export function useReferralSettings({ request, open, flash, onSaved }) {
  const [settings, setSettings] = useState(null);
  const [step2, setStep2] = useState(false);
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);

  const load = useCallback(() => {
    setFailed(false);
    request("/admin/referrals/settings")
      .then((r) => {
        // The first answer stays: a second read that lands late must not swap the values under an open edit.
        setSettings((current) => current || r.settings);
        setStep2(r.step2 === true);
      })
      .catch(() => setFailed(true));
  }, [request]);

  useEffect(() => {
    if (open && !settings) load();
  }, [open]);

  const save = async () => {
    if (!draft || busy.current) return;
    const changed = changedFields(settings, draft);
    // An emptied number box is null. It is refused here, so it can never be saved as $0 or 0.
    if (Object.values(changed).includes(null)) return flash("A box is empty. Fill it in, or tap Cancel.", true);
    if (!Object.keys(changed).length) return setDraft(null);
    busy.current = true;
    setSaving(true);
    try {
      const r = await request("/admin/referrals/settings", {
        method: "PUT",
        body: JSON.stringify(changed),
      });
      setSettings(r.settings);
      setDraft(null);
      flash("Settings saved");
      onSaved(); // the Queue's reward words follow these numbers
    } catch (e) {
      flash(e.message, true);
    }
    busy.current = false;
    return setSaving(false);
  };

  return { settings, step2, failed, draft, saving, onDraft: setDraft, onRetry: load, onSave: save };
}
