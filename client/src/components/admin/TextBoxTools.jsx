// admin-ui-standard: v1
// Rewrite and Quick Links for a text box whose recipient is fixed (the message
// pop-up and the technician's own-line box). Messages keeps its own handlers:
// its recipient can change mid-draft.
import { useEffect, useRef, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";
import { getAdminUser } from "../../lib/adminAuth";
import { appendStaticLinkClause, bodyHasLink, combineAppendedDraft, libraryLinkClause, staticLinkPresent, stripLinkLines } from "../../lib/composerLinks";
import { LINK_SHEET_GROUP_CAPTIONS, describeCustomerLink, quickLinkRows } from "../../lib/customerComposerLinks";
import { OWN_ROUTES, customerLinkForCode } from "../../lib/quickLinkCodes";
import useLinkLibrary from "../../hooks/useLinkLibrary";
import AnalyzePhotosAction from "./AnalyzePhotos";
import InsertLinkSheet from "./InsertLinkSheet";
import PartnerHeadsUpBar, { usePartnerReferralHeadsUp } from "./PartnerHeadsUpBar";
import { QuickLinksButton, RewriteButton } from "./TextBoxButtons";

// The lead text route takes no review, contract or visit id, so it cannot settle a text that carries one of these.
const NOT_FOR_LEADS = new Set(["review_request", "contract", "reschedule", "appointment"]);
const PORTAL_URL = /(^|\/\/)portal\.wavespestcontrol\.com/i;
// The server refuses every portal link and review ask in a text to a visit's on-site contact.
const fitsOnSite = (link) => !link.dynamic && !link.steps && link.category !== "reviews" && !PORTAL_URL.test(link.url || "");
// A technician's own line checks no customer link as it sends, so it gets only the two that settle nothing.
const LINE_LINKS = new Set(["reservice", "referral"]);
const ROWS_FOR = {
  customer: () => true,
  lead: (link) => !NOT_FOR_LEADS.has(link.key),
  onsite: fitsOnSite,
  line: (link) => !link.dynamic || LINE_LINKS.has(link.key),
};

function makeCustomerLink({ kind, channel, phone, customerId, leadId }) {
  const own = OWN_ROUTES[kind];
  return adminFetch(`/admin/communications/${own || "customer-link"}`, {
    method: "POST",
    body: JSON.stringify({
      phone,
      customerId: customerId || undefined,
      ...(own ? {} : { kind, channel: kind === "review_request" ? "sms" : channel || undefined, leadId: leadId || undefined }),
    }),
  });
}

// What a send must say about the made links still in the text: the server settles or re-checks each by its id.
export function linkSendFields(links, body) {
  const live = Object.fromEntries(Object.entries(links).filter(([, entry]) => bodyHasLink(body, entry.url)));
  const visitIds = Object.values(live).map((entry) => entry.visitId).filter(Boolean);
  return {
    customerId: Object.values(live).find((entry) => entry.customerId)?.customerId,
    leadId: live.consultation?.leadId,
    reviewRequestId: live.review_request?.requestId,
    contractId: live.contract?.contractId,
    linkedVisitIds: visitIds.length ? visitIds : undefined,
  };
}

const keptLink = (d) => ({
  url: d.url,
  customerId: d.customerId || undefined,
  leadId: d.leadId || undefined,
  requestId: d.requestId || undefined,
  contractId: d.contract?.id,
  visitId: d.appointment?.id,
});

const AUTO_SECURED = {
  card_request: "A consented card was already on file — the appointment is secured, no link needed.",
  autopay_setup: "A consented card was already on file — Auto Pay is now enrolled, no link needed.",
};

function useQuickLinks({ phone, customerId, leadId, getBody, setBody, links, setLinks, joinConsultation, report, stillHere, trackPartner }) {
  const [busyKey, setBusyKey] = useState(null);

  const addMade = (kind, channel, d) => {
    const { clause, prefill, note } = describeCustomerLink(kind, d, channel);
    if (kind === "consultation") joinConsultation(prefill || clause);
    else {
      // A new link of a kind takes the old one's place.
      const base = links[kind] ? stripLinkLines(getBody(), links[kind].url) : getBody();
      setBody(base.trim() ? `${base.trimEnd()}\n\n${clause}` : prefill || clause);
    }
    setLinks((kept) => ({ ...kept, [kind]: keptLink(d) }));
    report({ ok: true, text: note });
  };

  const addCustomerLink = async (kind, channel) => {
    const here = stillHere();
    setBusyKey(kind);
    report(null);
    try {
      const d = await makeCustomerLink({ kind, channel, phone, customerId, leadId: customerId ? null : leadId });
      if (!here()) return;
      if (d.autoSecured) report({ ok: true, text: AUTO_SECURED[kind] || AUTO_SECURED.autopay_setup });
      else addMade(kind, channel, d);
    } catch (e) {
      if (here()) report({ ok: false, text: e.message });
    } finally {
      setBusyKey(null);
    }
  };

  const addLibraryLink = (link) => {
    if (staticLinkPresent(getBody(), link)) {
      report({ ok: true, text: `${link.name} is already in the message.` });
      return;
    }
    setBody(appendStaticLinkClause(getBody(), {
      url: link.url, clause: libraryLinkClause(link), category: link.category, phone: link.phone, guide: Array.isArray(link.steps) ? link : null,
    }));
    trackPartner(link);
    report({ ok: true, text: `${link.name} added.` });
  };

  return { busyKey, pick: (link, channel) => (link.dynamic ? addCustomerLink(link.key, channel) : addLibraryLink(link)) };
}

function useRewrite({ audience, phone, customerId, onSiteVisitId, messages = [], getBody, setBody, report, stillHere }) {
  const [rewriting, setRewriting] = useState(false);
  const rewrite = async () => {
    const body = getBody().trim();
    if (!body) return;
    const here = stillHere();
    const recent = messages.filter((m) => m.channel === "sms").slice(-8);
    setRewriting(true);
    report(null);
    try {
      const d = await adminFetch("/admin/communications/rewrite-sms", {
        method: "POST",
        body: JSON.stringify({
          body,
          customerId: customerId || undefined,
          // An on-site contact's text never borrows a customer record that shares the number.
          customerPhone: audience === "onsite" ? undefined : phone,
          onSiteVisitId: onSiteVisitId || undefined,
          lastInboundMessage: [...recent].reverse().find((m) => m.direction === "inbound")?.body || "",
          recentMessages: recent.map((m) => ({ direction: m.direction, body: m.body, createdAt: m.createdAt })),
        }),
      });
      if (d?.body && here() && getBody().trim() === body) setBody(d.body);
    } catch (e) {
      if (here()) report({ ok: false, text: `Rewrite failed: ${e.message}` });
    } finally {
      setRewriting(false);
    }
  };
  return { rewriting, rewrite };
}

/**
 * audience: "customer", "lead", "onsite" or "line" (a customer, from the technician's own line). getBody / setBody: the draft now, and
 * replacing it. links / setLinks: the made links of the draft by kind, kept by the
 * box. report(null | { ok, text }): the box's result line. messages: oldest first;
 * onAnalyzed(type, id): the office ran an assessment on photos from them.
 * Returns `buttons` for SmsTalkComposer's `extra`, and `below` to draw under the box.
 */
export default function useTextBoxTools({ joinConsultation, disabled = false, layer, onAnalyzed, ...box }) {
  const { audience, phone, customerId, isAdmin, getBody, setBody } = box;
  const [open, setOpen] = useState(false);
  const library = useLinkLibrary(open);
  const partner = usePartnerReferralHeadsUp({ id: customerId }, { contactPhone: phone });
  // An answer that lands after the box moved to someone else, or closed, is dropped.
  const recipient = `${audience}|${customerId || ""}|${phone}`;
  const now = useRef(recipient);
  useEffect(() => { now.current = recipient; setOpen(false); return () => { now.current = null; }; }, [recipient]);
  const stillHere = () => () => now.current === recipient;
  const { busyKey, pick } = useQuickLinks({
    ...box, stillHere, trackPartner: partner.trackInsert,
    joinConsultation: joinConsultation || ((addition) => setBody(combineAppendedDraft(getBody(), addition, null))),
  });
  const { rewriting, rewrite } = useRewrite({ ...box, stillHere });
  const working = rewriting || busyKey !== null;

  return {
    working,
    rewriting,
    recordSent: partner.recordAcceptedSend,
    buttons: <>
      <RewriteButton onClick={rewrite} busy={rewriting} disabled={disabled || working || !getBody().trim()} />
      <QuickLinksButton open={open} onOpen={() => setOpen(true)} busy={busyKey !== null} disabled={disabled || working} />
      <AnalyzePhotosAction isAdmin={isAdmin} messages={box.messages} customer={customerId && { id: customerId, name: box.customerName }} layer={layer} onCreated={onAnalyzed} />
    </>,
    below: <>
      <InsertLinkSheet
        open={open}
        onClose={() => setOpen(false)}
        links={quickLinkRows({ isAdmin, recipient: phone, customerId, library }).filter(ROWS_FOR[audience])}
        noForms={audience === "onsite"}
        recipientSearch={phone}
        loading={library.loading}
        error={library.error}
        onRetry={library.retry}
        busyKey={busyKey}
        onPick={(link, channel) => { setOpen(false); pick(link, channel); }}
        onCode={({ key }) => customerLinkForCode({ key, phone, customerId })}
        emergency={{ reporterId: getAdminUser()?.id }}
        groupCaptions={LINK_SHEET_GROUP_CAPTIONS}
        layer={layer}
      />
      <PartnerHeadsUpBar partner={partner.pending} canSendSms isAdmin={isAdmin} gateLive={library.partnerNotifySmsEnabled} onDismiss={partner.dismiss} />
    </>,
  };
}
