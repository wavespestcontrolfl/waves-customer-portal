// admin-ui-standard: v1
import { useRef } from "react";
import { ActionFeedback, Card, CardBody, CardHeader, CardTitle } from "../../../../components/ui";
import useKeptRead from "../../../../hooks/useKeptRead";
import { adminFetch } from "../../../../utils/admin-fetch";

// The approved lines as the agents' snapshot serves them (GET /admin/company-facts/preview): the server re-checks every
// approved row and leaves out any that fail, so this list can be shorter than the Approved list below it.
// `facts` is the Approved list on screen, or null while it is read: the two reads run together, so the card does not push the list
// down later. A change in the list (an approve, a retire) reads the preview again.
const readPreview = () => adminFetch("/admin/company-facts/preview");

function usePreview(facts) {
  const signature = facts && facts.map((fact) => `${fact.id}:${fact.text_sha256}`).join(",");
  const first = useRef(null);
  first.current ??= signature;
  return useKeptRead("company-facts:preview", readPreview, { anyWidth: true, again: signature === first.current ? "" : signature || "" });
}

// Approved facts that no longer pass the checks. all: none passed, so the agents get nothing from the bank.
function LeftOut({ topics, one, count, all }) {
  const facts = one ? "1 approved fact is" : `${count} approved facts are`;
  if (all) {
    return (
      <ActionFeedback error>
        {facts} not served because {one ? "it no longer passes" : "they no longer pass"} the checks ({topics}). Voice calls and email drafts get no facts from the bank right now. Retire {one ? "it" : "them"}, or edit {one ? "it" : "each"} as a new draft.
      </ActionFeedback>
    );
  }
  return (
    <ActionFeedback error>
      {facts} not in this list ({topics}). It no longer passes the checks, so it will not go to the agents. Retire it, or edit it as a new draft.
    </ActionFeedback>
  );
}

export default function HowItWillRead({ facts }) {
  const { value, error, reread } = usePreview(facts);
  // A failed read shows no lines: the ones on hand may be from before a change.
  const preview = error ? null : value;

  // From the preview's own read only: it names the approved rows it looked at and kept, so a fact retired between this and the list never
  // counts as a failed check. The topics come from the list when it has the row.
  const leftOut = preview?.leftOut || [];
  const lines = preview?.lines;
  const topicOf = (id) => facts?.find((fact) => fact.id === id)?.topic;
  return (
    <Card className="mb-4">
      <CardHeader>
        <CardTitle className="text-18">Preview: voice calls, email drafts and texting drafts use these facts</CardTitle>
      </CardHeader>
      <CardBody className="space-y-2">
        <p className="text-ui-caption text-ink-secondary">
          Texting drafts use them too: staff still review every text draft before it goes out.
        </p>
        {error && <ActionFeedback error onRetry={reread}>Could not load the preview. This does not mean any fact failed its checks. Try again.</ActionFeedback>}
        {!error && !preview && <ActionFeedback>Loading the preview…</ActionFeedback>}
        {lines && (
          <pre aria-label="How the approved facts will read" className="m-0 overflow-x-auto whitespace-pre-wrap break-words rounded-xs bg-zinc-50 p-3 text-ui-body text-ink-primary">{lines}</pre>
        )}
        {/* An empty list is "no approved facts" only when the read found none; approved facts that all failed the checks say so. */}
        {preview && !lines && leftOut.length === 0 && <p className="text-ui-body text-ink-secondary">No approved facts yet.</p>}
        {leftOut.length > 0 && <LeftOut topics={leftOut.map((id) => topicOf(id) || "another fact").join(", ")} one={leftOut.length === 1} count={leftOut.length} all={!lines} />}
      </CardBody>
    </Card>
  );
}
