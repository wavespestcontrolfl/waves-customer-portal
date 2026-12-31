// admin-ui-standard: v1
// Messages > Calls: every call by the time it came in, or only the ones to return (owner 2026-12-29).
import React from "react";
import { ActionFeedback, Button } from "../../../components/ui";
import { HoldUntilFresh, PhoneListLoading } from "../../../hooks/usePhoneListReturn";
import { DisclosureRow } from "../accounting/LedgerRows";
import { callWords, isReallyMissed, isVoicemailCall } from "../callClassification";
import { callDays } from "./callDays";
import CallRow, { CallSection, callTime } from "./CallRow";

const single = (call) => ({ call, more: [] });
const isContact = (action) => action.key === "call" || action.key === "text";

// Call back pulses in the color of En route, Missed in red (owner 2026-12-29).
const callBackTags = (call, promise) => [
  { label: "Call back", tone: "accent", active: true },
  isReallyMissed(call) ? { label: "Missed", tone: "alert", active: true } : { label: promise && !isVoicemailCall(call) ? "Promised" : callWords(call) },
].filter((tag) => tag.label);

// A call to return: Call, Done and Text under it. Done settles the call itself (a voicemail or a missed call), every
// callback promised on it, or both.
function CallBackRow({ call, count, day, shown, callDone, parts, children }) {
  const promise = shown.promised.get(call.id);
  const owed = { itself: shown.toReturn.some((w) => w.id === call.id) && !callDone.doneAt(call), promises: promise?.open || [] };
  const done = (owed.itself || owed.promises.length > 0) && { ...callDone.doneAction(call, parts.nameOf(call), owed), variant: "row" };
  const actions = parts.contactActions(call, false, done).map((action) => (action.key === "text" ? { ...action, variant: "row" } : action));
  return (
    <CallRow {...parts.rowProps(call, promise?.text)} name={parts.nameOf(call)} day={day} count={count} tags={callBackTags(call, promise)} actions={[...actions, ...parts.moreActions(call)]}>
      {parts.renderOpened(call, promise?.text)}{children}
    </CallRow>
  );
}

// Any other call: Call and Text beside it, the rest once it is opened.
function SettledRow({ call, count, day, parts, children }) {
  const actions = parts.contactActions(call, false, null);
  return (
    <CallRow {...parts.rowProps(call)} quiet name={parts.nameOf(call)} day={day} count={count} words={callWords(call)}
      side={actions.filter(isContact)} actions={[...actions.filter((action) => !isContact(action)), ...parts.moreActions(call)]}>
      {parts.renderOpened(call)}{children}
    </CallRow>
  );
}

// A day's rows, with its dead air and spam folded under them. A plain list has no title, so its rows show their own day.
function CallDay({ title, rows, junk, aside, renderRow, parts }) {
  const key = `junk:${title}`;
  return (
    <CallSection title={title} rows={rows} aside={aside} renderRow={(row) => renderRow(row, !title)}
      footer={junk.length > 0 && (
        <DisclosureRow title={`${junk.length} dead air or spam`} open={parts.opened.has(key)} onToggle={() => parts.toggleOpen(key)}>
          {junk.map((call) => renderRow(single(call), false))}
        </DisclosureRow>
      )} />
  );
}

// What the list says for itself: it could not load, is loading, or has nothing.
function ListState({ empty, pending, failed, onRetry }) {
  if (failed) {
    return (
      <ActionFeedback error onRetry={onRetry}>
        {empty ? "Call history could not load." : "Call history could not refresh. The list below may be out of date."}
      </ActionFeedback>
    );
  }
  if (pending) return <div role="status" className="p-5 text-center text-14 text-ink-secondary">Loading call history…</div>;
  return empty ? <p className="m-0 p-5 text-center text-14 text-ink-secondary">No calls found.</p> : null;
}

// `parts` are the pieces a voicemail row shares.
export default function CallSections({ shown, callBackOnly, focusCallId, callDone, waiting, pending, failed, onRetry, parts, onLoadMore, sorting }) {
  if (shown.blank) return <PhoneListLoading>Loading calls…</PhoneListLoading>;
  const callBackIds = new Set(shown.callBack.map((c) => c.id));
  const days = shown.plain && !callBackOnly ? [{ title: "", rows: shown.all.map(single), junk: [] }]
    : callDays(callBackOnly ? shown.callBack : shown.all, { stands: (c) => callBackIds.has(c.id) || c.id === focusCallId, callerOf: parts.callerOf, oldApart: callBackOnly });
  const empty = days.every((day) => day.rows.length + day.junk.length === 0);
  const renderRow = ({ call, more }, day) => {
    const Row = callBackIds.has(call.id) ? CallBackRow : SettledRow;
    return (
      <Row key={call.id} call={call} count={more.length + 1} day={day} shown={shown} callDone={callDone} parts={parts}>
        {/* The caller's other calls that day. The time leads, because the name is above. */}
        {more.map((c) => (
          <CallRow key={c.id} {...parts.rowProps(c)} quiet at={null} name={callTime(c.created_at)} status={{ label: callWords(c) || "Call" }} actions={parts.moreActions(c)}>
            {parts.renderOpened(c)}
          </CallRow>
        ))}
      </Row>
    );
  };
  return (
    <HoldUntilFresh held={shown.held}><div className="flex flex-col gap-4">
      {waiting.error && !failed && <ActionFeedback error onRetry={waiting.retry}>Could not load every call to return.</ActionFeedback>}
      <ListState empty={empty} pending={pending && !shown.held} failed={failed} onRetry={onRetry} />
      {days.map((day, i) => (
        <CallDay key={day.title} {...day} renderRow={renderRow} parts={parts} aside={i === 0 && !callBackOnly && <div className="hidden gap-4 md:flex">{sorting}</div>} />
      ))}
      {onLoadMore && !callBackOnly && !shown.held && <Button variant="primary" density="comfortable" className="w-full" onClick={onLoadMore}>Load</Button>}
    </div></HoldUntilFresh>
  );
}
