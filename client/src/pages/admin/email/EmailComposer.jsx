// admin-ui-standard: v1
import { useEffect, useRef, useState } from "react";
import { cleanSearchInput } from "@search-query";
import { createPortal } from "react-dom";
import useIsMobile from "../../../hooks/useIsMobile";
import useModalFocus from "../../../hooks/useModalFocus";
import { adminFetch } from "./emailApi";
import { X } from "lucide-react";
import { Button } from "../../../components/ui/Button";
import { Field } from "../../../components/ui/Field";
import { Input } from "../../../components/ui/Input";
import { Textarea } from "../../../components/ui/Textarea";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";
import { useUiDensity } from "../../../components/ui/UiSurface";
import { cn } from "../../../components/ui/cn";
import { appendStaticLinkClause } from "../../../lib/composerLinks";
import { EMPTY_COMPOSE } from "../../../lib/emailDrafts";

import useDictationPending from "../../../hooks/dictationPending";
import { composeReady } from "./copies";
import CopyFields from "./CopyFields";
import EmailSendOutcome from "./EmailSendOutcome";
import EmailSignature from "./EmailSignature";
import ForwardedOriginal from "./ForwardedOriginal";
import MessageEditor from "./MessageEditor";
import ScheduleSendMenu from "./ScheduleSendMenu";
import ScheduleUnconfirmed from "./ScheduleUnconfirmed";

// On a phone the action row moves under the title (CSS order): the screen's lowest
// strip does not take taps, and the title's X already closes, so the row drops Close.
export default function EmailComposer({ active, editor, onSent }) {
  const {
    composeForm, setComposeForm, showCompose, setShowCompose, composeSending,
    storageError, recoveryNotice, handleComposeSend,
  } = editor;
  const isMobile = useIsMobile();
  const density = useUiDensity();
  // Sending or scheduling: the draft must not change under the request.
  const composeBusy = composeSending || editor.scheduling === "compose";
  // Words still being transcribed: sending, closing or discarding would lose them.
  const composeLocked = useDictationPending() || composeBusy;
  // Keep a guide send and its outcome mounted while the email channel is
  // hidden. The compose focus trap and Quick Links sheet follow visibility.
  const visible = active && showCompose;
  const close = () => { if (!composeLocked) setShowCompose(false); };
  const composeRef = useModalFocus(visible, close);
  const [toResults, setToResults] = useState([]);
  const [toSearching, setToSearching] = useState(false);
  const [toDropdownOpen, setToDropdownOpen] = useState(false);
  const toFieldRef = useRef(null);
  const scheduleDisabled =
    composeLocked || Boolean(editor.sendAttempts.compose) || !composeReady(composeForm, editor.uploadsOf());
  // An unconfirmed schedule request blocks plain Send only; scheduling the
  // same email again reuses its key, so the server keeps one row.
  const sendDisabled = scheduleDisabled || editor.scheduleUnconfirmed();

  // Debounced customer lookup for the "To" field. Searches by name or
  // partial email via the customers list endpoint and keeps only matches
  // that actually have an email on file (the only ones we can send to).
  useEffect(() => {
    if (!active || !showCompose) return undefined;
    const q = cleanSearchInput(composeForm.to);
    if (q.length < 2) {
      setToResults([]);
      setToSearching(false);
      return undefined;
    }
    let cancelled = false;
    setToSearching(true);
    const t = setTimeout(async () => {
      try {
        const r = await adminFetch(
          `/api/admin/customers?search=${encodeURIComponent(q)}&limit=8&hasEmail=1&view=compact`,
        );
        const d = await r.json();
        if (cancelled) return;
        setToResults((d.customers || []).filter((c) => c.email));
        setToSearching(false);
      } catch {
        if (cancelled) return;
        setToResults([]);
        setToSearching(false);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [active, composeForm.to, showCompose]);

  // Dismiss the customer dropdown on an outside click/tap.
  useEffect(() => {
    if (!toDropdownOpen) return undefined;
    const handle = (e) => {
      if (toFieldRef.current && !toFieldRef.current.contains(e.target)) {
        setToDropdownOpen(false);
      }
    };
    document.addEventListener("pointerdown", handle, true);
    return () => document.removeEventListener("pointerdown", handle, true);
  }, [toDropdownOpen]);

  const handleSelectCustomer = (customer) => {
    setComposeForm((f) => ({ ...f, to: customer.email }));
    setToDropdownOpen(false); setToResults([]);
  };

  return createPortal(
    <div hidden={!visible} data-ui-density={density}
      className={cn("ui-dialog fixed inset-0 z-[1000] items-center justify-center bg-zinc-900/30", visible ? "flex" : "hidden", !isMobile && "p-4")}
      onClick={(event) => { event.stopPropagation(); close(); }}>
      <div onClick={(event) => event.stopPropagation()} role="dialog" ref={composeRef} aria-modal="true" aria-labelledby="email-compose-title"
        className={cn("flex w-full max-w-xl flex-col border-hairline border-zinc-200 bg-white text-ui-body text-ink-primary",
          isMobile ? "box-border h-full max-w-none" : "max-h-full rounded-md")}
        style={isMobile ? {
          paddingTop: "env(safe-area-inset-top, 0px)", paddingBottom: "env(safe-area-inset-bottom, 0px)",
          paddingLeft: "env(safe-area-inset-left, 0px)", paddingRight: "env(safe-area-inset-right, 0px)",
        } : undefined}>
        <div className="flex shrink-0 items-center justify-between gap-3 border-b-hairline border-zinc-200 px-4 py-3 max-md:order-first">
          <h2 id="email-compose-title" className="text-18 leading-[1.35] font-medium">New email</h2>
          <Button variant="ghost" onClick={close} disabled={composeLocked} aria-label="Close"><X size={20} aria-hidden /></Button>
        </div>
        <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-4">
          <div ref={toFieldRef} className="relative">
            <Field id="email-compose-to" label="To" required>
              <Input type="email" value={composeForm.to} onChange={(event) => {
                setComposeForm((form) => ({ ...form, to: event.target.value })); setToDropdownOpen(true);
              }} onFocus={() => setToDropdownOpen(true)} autoComplete="off" />
            </Field>
            {toDropdownOpen && composeForm.to.trim().length >= 2 && <div className="absolute left-0 right-0 top-full z-10 mt-1 max-h-60 overflow-y-auto rounded-md border-hairline border-zinc-200 bg-white">
              {toSearching && toResults.length === 0 ? <p className="p-3 text-ink-secondary" role="status">Searching…</p>
                : toResults.length === 0 ? <p className="p-3 text-ink-secondary">No matching customers with an email</p>
                : toResults.map((customer) => <button key={customer.id} type="button" onClick={() => handleSelectCustomer(customer)}
                    className="u-focus-ring block min-h-11 w-full appearance-none border-0 border-b-hairline border-zinc-200 bg-white px-3 py-2 text-left text-ui-body hover:bg-zinc-50">
                    <span className="block truncate font-medium">{[customer.firstName, customer.lastName].filter(Boolean).join(" ") || customer.companyName || "Customer"}</span>
                    <span className="block truncate text-ink-secondary">{customer.email}</span>
                  </button>)}
            </div>}
          </div>
          <CopyFields id="email-compose" copies={composeForm} disabled={composeBusy} onChange={editor.setComposeCopies} />
          <Field id="email-compose-subject" label="Subject">
            <Input value={composeForm.subject} onChange={(event) => setComposeForm((form) => ({ ...form, subject: event.target.value }))} />
          </Field>
          <MessageEditor active={visible} busy={composeBusy} text={composeForm.body} recipient={composeForm.to} editor={editor}
            setText={(body) => setComposeForm((form) => ({ ...form, body }))}
            onInsertLink={(link) => setComposeForm((form) => ({ ...form, subject: form.subject.trim() || !link.subject ? form.subject : link.subject, body: appendStaticLinkClause(form.body, link) }))}>
            <Field id="email-compose-body" label="Message" required={!composeForm.forward}>
              <Textarea rows={8} value={composeForm.body} placeholder="Type your email, or tap the mic and talk" onChange={(event) => setComposeForm((form) => ({ ...form, body: event.target.value }))} />
            </Field>
          </MessageEditor>
          <ForwardedOriginal forward={composeForm.forward} />
          {!composeSending && <EmailSendOutcome attempt={editor.sendAttempts.compose} onResolve={outcome => editor.reconcileSend("compose", outcome)} />}
          {editor.sendFeedback.compose && <ActionFeedback error={editor.sendFeedback.compose.error}>{editor.sendFeedback.compose.message}</ActionFeedback>}
          <ActionFeedback error={storageError}>{recoveryNotice}</ActionFeedback>
          <ScheduleUnconfirmed editor={editor} />
          <EmailSignature active={visible} />
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t-hairline border-zinc-200 px-4 py-3 max-md:order-first max-md:border-t-0 max-md:border-b-hairline">
          <Button variant="ghost" onClick={close} disabled={composeLocked} className="max-md:hidden">Close</Button>
          <Button variant="ghost" disabled={composeLocked} onClick={() => { setComposeForm(() => EMPTY_COMPOSE); setShowCompose(false); }}>Discard draft</Button>
          <div className="flex gap-px">
            <Button onClick={() => handleComposeSend(onSent)} loading={composeBusy} disabled={sendDisabled}>Send</Button>
            {editor.scheduleEnabled && <ScheduleSendMenu disabled={scheduleDisabled} opensDown={isMobile}
              onSchedule={(sendAt) => editor.handleComposeSchedule(sendAt, editor.onScheduled)} />}
          </div>
        </div>
      </div>
    </div>, document.body,
  );
}
