// admin-ui-standard: v1
// Messages > Calls: the calls to return, then every other call (owner 2026-12-23).
import React from "react";
import { ActionFeedback, Button } from "../../../components/ui";
import { HoldUntilFresh, PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import { CallSection } from "./CallRow";

export default function CallSections({ shown, waiting, pending, failed, onRetry, renderCallBack, renderOther, onLoadMore, sorting }) {
  const { callBack, others, held, blank } = shown;
  if (blank) return <PhoneListLoading>Loading calls…</PhoneListLoading>;
  const total = callBack.length + others.length;
  return (
    <HoldUntilFresh held={held}><div className="flex flex-col gap-4">
      {waiting.error && !failed && <ActionFeedback error onRetry={waiting.retry}>Could not load every call to return. Some may be under Other calls.</ActionFeedback>}
      {callBack.length > 0 && <CallSection title="Call back" rows={callBack} renderRow={renderCallBack} />}
      {failed && (
        <ActionFeedback error onRetry={onRetry}>
          {total === 0 ? "Call history could not load." : "Call history could not refresh. The list below may be out of date."}
        </ActionFeedback>
      )}
      <CallSection title={callBack.length > 0 ? "Other calls" : ""} rows={others} renderRow={renderOther} aside={<div className="hidden gap-4 md:flex">{sorting}</div>}>
        {pending && !held && <div role="status" className="p-5 text-center text-14 text-ink-secondary">Loading call history…</div>}
        {!pending && !failed && total === 0 && <p className="m-0 p-5 text-center text-14 text-ink-secondary">No calls found.</p>}
      </CallSection>
      {onLoadMore && !held && <Button variant="primary" density="comfortable" className="w-full" onClick={onLoadMore}>Load</Button>}
    </div></HoldUntilFresh>
  );
}
