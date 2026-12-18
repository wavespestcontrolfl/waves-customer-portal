import React, { useEffect, useId, useRef, useState } from "react";
import { MailCheck, MoreHorizontal, RefreshCw, Search, SlidersHorizontal } from "lucide-react";

const labels = { all: "All", unanswered: "Needs reply", unread: "Unread", unknown: "Unknown", spam: "Spam" };
const extraFilters = ["unknown", "spam"];

// The All list is ordered by triage state. A pinned conversation can be
// here even if it isn't in the server's Unanswered results.
export function phoneInboxSections(threads, statusFilter) {
  const total = threads.length;
  const waiting = statusFilter === "all" ? threads.filter((thread) => thread.needsReply).length : 0;
  function header(label, count) {
    return <div className="phone-sms-heading">
      <span>{label}</span><span className="u-nums">{count} shown</span>
    </div>;
  }
  if (!waiting) return { 0: header(statusFilter === "all" ? "Conversations" : labels[statusFilter], total) };
  return { 0: header("Needs reply", waiting), [waiting]: header("Earlier & handled", total - waiting) };
}

function InboxPopover({ label, icon: Icon, selected, children }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const trigger = useRef(null);
  const id = useId();
  function dismiss() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  useEffect(() => {
    if (!open) return;
    const outside = (event) => {
      if (!root.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event) => {
      if (event.key === "Escape") dismiss();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return <div ref={root}>
    <button type="button" ref={trigger} className="phone-sms-trigger u-focus-ring" aria-label={label}
      aria-expanded={open} aria-controls={open ? id : undefined} aria-pressed={selected} onClick={() => setOpen(!open)}>
      <Icon aria-hidden="true" size={19} />
    </button>
    {open && <div id={id} className="phone-sms-popover" role="group" aria-label={label}>
      <strong>{label}</strong>
      {children(dismiss)}
    </div>}
  </div>;
}

export default function PhoneInboxControls({ compose, search, refreshing, onRefresh, filters }) {
  const { statusFilter, onFilter, canMarkAllRead, markAllReadFromList, bulkReadBusy } = filters;
  const filterButton = (key, dismiss) => (
    <button key={key} className="u-focus-ring" type="button" aria-pressed={statusFilter === key}
      onClick={() => {
        dismiss?.();
        if (statusFilter !== key) onFilter(key);
      }}>
      {labels[key]}
    </button>
  );
  return <>
    <div className="staff-inbox-toolbar phone-sms-bar">
      <label className="phone-sms-search">
        <Search size={18} aria-hidden="true" />
        <input {...search} type="text" inputMode="search" aria-label="Search texts by name, phone, or message" placeholder="Search texts" />
      </label>
      {compose}
      <InboxPopover label="Inbox tools" icon={MoreHorizontal}>
        {(dismiss) => <>
          <button type="button" className="u-focus-ring" disabled={refreshing} onClick={() => { dismiss(); onRefresh(); }}>
            <RefreshCw size={18} aria-hidden="true" />{refreshing ? "Refreshing…" : "Refresh messages"}
          </button>
          {canMarkAllRead && <>
            <button type="button" className="u-focus-ring" disabled={bulkReadBusy} onClick={() => { dismiss(); markAllReadFromList(); }}>
              <MailCheck size={18} aria-hidden="true" />Mark all read
            </button>
            <p>Includes older texts. Conversations that need a reply stay on the list.</p>
          </>}
        </>}
      </InboxPopover>
    </div>
    <div className="phone-sms-bar" role="group" aria-label="Filter conversations">
      <div className="phone-sms-options">
        {["all", "unanswered", "unread"].map((key) => filterButton(key))}
      </div>
      <InboxPopover label="More filters" icon={SlidersHorizontal} selected={extraFilters.includes(statusFilter)}>
        {(dismiss) => extraFilters.map((key) => filterButton(key, dismiss))}
      </InboxPopover>
    </div>
  </>;
}
