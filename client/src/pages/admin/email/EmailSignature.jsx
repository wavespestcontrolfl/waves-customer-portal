// admin-ui-standard: v1
import { useEffect, useState } from "react";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";
import { Button } from "../../../components/ui/Button";
import EmailBody from "./EmailBody";
import useEmailResource from "./useEmailResource";

// Shows the Gmail signature the server adds to every email. It is edited in
// Gmail, not here; the server refuses a send while Gmail has none saved.
export default function EmailSignature({ active }) {
  const [query, setQuery] = useState("");
  const [{ signature }, load, , state] = useEmailResource(`/api/admin/email/signature${query}`, {});
  useEffect(() => { if (active) load(); }, [active, load]);
  // The first refresh switches to the uncached address, which loads by itself.
  const refresh = () => { if (query) load(); else setQuery("?fresh=1"); };
  if (!active) return null;
  if (state.error) return <ActionFeedback error onRetry={refresh}>The signature preview is unavailable.</ActionFeedback>;
  if (signature === undefined) return <p className="m-0 text-ink-secondary" role="status">Loading signature…</p>;
  if (!signature) return <ActionFeedback error onRetry={refresh}>Gmail has no saved signature, so emails cannot be sent. Add one in Gmail settings on a computer.</ActionFeedback>;
  return <section aria-label="Signature" className="space-y-1">
    <p className="m-0 text-ui-caption text-ink-secondary">Added when you send</p>
    <EmailBody title="Signature preview" html={signature} height="200px" />
    <details>
      <summary className="u-focus-ring flex min-h-11 cursor-pointer items-center text-ink-secondary">Signature settings</summary>
      <p className="m-0 text-ink-secondary">Change it in Gmail settings on a computer, then refresh it here.</p>
      <Button variant="ghost" onClick={refresh} loading={state.loading}>Refresh signature</Button>
    </details>
  </section>;
}
