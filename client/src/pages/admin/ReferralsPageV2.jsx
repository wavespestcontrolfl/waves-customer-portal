// admin-ui-standard: v1
import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Gift } from "lucide-react";
import ActionSlider from "../../components/admin/ActionSlider";
import { TierMark } from "../../components/admin/TierShield";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { ActionFeedback, Button, SearchInput, cn, useConfirmDialog } from "../../components/ui";
import { HoldUntilFresh, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import { readLastList, startLastList } from "../../lib/adminReadCache";
import { getAdminUser } from "../../lib/adminAuth";
import { formatPhone } from "../../lib/formatPhone";
import { formatETDate } from "../../lib/timezone";
import { ConvertDialog, EnrollDialog, customerDisplayName } from "./referrals/CustomerDialogs";
import { DashboardTab } from "./referrals/DashboardTab";
import { ErrorRow, LINK, PageFrame, ROW, Section, fd, friendName } from "./referrals/parts";
import { PayoutsTab } from "./referrals/PayoutsTab";
import { PromotersTab } from "./referrals/PromotersTab";
import { QueueSection, SubmitAction, SubmitDialog, payoutQuestion, rejectQuestion, submitQuestion } from "./referrals/ReferralQueue";
import { SettingsTab } from "./referrals/SettingsTab";
import { convertedNotice, enrolledNotice, submittedNotice } from "./referrals/results";
import { useCustomerSearch } from "./referrals/useCustomerSearch";
import { useNotice } from "./referrals/useNotice";
import { useReferralDraft } from "./referrals/useReferralDraft";
import { useReferralSettings } from "./referrals/useReferralSettings";
import { useReferralsData } from "./referrals/useReferralsData";

const API = import.meta.env.VITE_API_URL || "/api";

function af(path, opts = {}) {
  return fetch(`${API}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...opts,
  }).then((r) => {
    if (!r.ok) {
      // Show the server's own reason (a 400 names the bad field) instead of "HTTP 400".
      return r
        .json()
        .catch(() => ({}))
        .then((body) => {
          throw new Error(body?.error || `HTTP ${r.status}`);
        });
    }
    return r.json();
  });
}

const REFERRALS_TABS = [
  { key: "dashboard", label: "Overview" },
  { key: "queue", label: "Queue" },
  { key: "promoters", label: "Promoters" },
  { key: "settings", label: "Settings" },
];
// `?tab=queue` (the new-referral bell row's link) opens that tab. An old `?tab=payouts` link opens Promoters, which
// now holds the payout requests. An old `?tab=analytics` link, or a tab that does not exist, opens Overview.
const tabFromUrl = (wanted) => {
  const key = wanted === "payouts" ? "promoters" : wanted;
  return REFERRALS_TABS.some((t) => t.key === key) ? key : "dashboard";
};

// Inbound referral actions answer with the server's own reason (a 409 says
// which guard refused), so the card can show it instead of "HTTP 409".
function adminPost(path, body) {
  return fetch(`${API}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body || {}),
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  });
}

function inboundEvidenceLine(evidence) {
  if (evidence.source === "code")
    return `Entered referral code ${evidence.code} on their estimate`;
  if (evidence.source === "link")
    return `Came in through referral link ${evidence.code}`;
  if (evidence.spokenName)
    return `Said on the first call: "Referred by ${evidence.spokenName}"`;
  return "Said on the first call that a customer referred them, with no name";
}

function inboundConfirmedMessage(result) {
  if (result.error === "convert_failed")
    return "Referral saved, but the conversion failed. Use Convert on it in the queue below.";
  // result.step2: the amount varies (the yearly limit), so the words come from what posted.
  if (result.error === "credit_failed")
    return result.step2
      ? "Referral confirmed, but the credits did not post. They post at the next plan visit."
      : "Referral confirmed, but the $25 credits did not post. They post at the next plan visit.";
  if (result.credited) {
    const { referrerDollars, refereeDollars, referrerReason } = result.credited;
    const limit = referrerReason === "cap_reached" ? " The member is at the yearly limit." : "";
    const cents = (n) => (Number.isInteger(Number(n)) ? `$${Number(n)}` : `$${Number(n).toFixed(2)}`);
    const who = result.step2 ? "member" : "referrer";
    return `Referral confirmed. ${cents(referrerDollars)} credited to the ${who} and ${cents(refereeDollars)} to the friend.${limit}`;
  }
  if (!result.creditsNow)
    return result.step2
      ? "Referral confirmed. The credits post at the next completed plan visit."
      : "Referral confirmed. The $25 credits post at the next completed plan visit.";
  return "Referral confirmed. The credit step posted nothing; check the referral in the queue below.";
}

// What a confirm does, in words. Gate off: the flat $25 words. Under Step 2 the rule comes from the card's terms, which
// were computed for the suggested member: when staff picked someone else the standing is not known, so the line says the
// limit may apply; a member at the yearly limit gets no credit, so no thank-you email follows.
function inboundConfirmWords(item, step2, chosen, firstName) {
  const when = item.creditsNow ? "now" : `at ${firstName}'s next completed plan visit`;
  const mail = " The referrer gets one thank-you email at the next 9:00 AM ET, and no text.";
  if (!step2) {
    return `Both accounts get the $25 credit ${when}. The referrer ${item.creditsNow ? "" : "then "}gets one thank-you email at the next 9:00 AM ET, and no text.`;
  }
  const own = chosen && item.terms && String(item.terms.forCustomerId) === String(chosen.customerId);
  const rule = own ? item.terms.text : item.terms?.conditional || "Credits follow the program settings";
  return `${rule} ${when}.${own && item.terms.atCap ? "" : mail}`;
}

const SUGGESTION_HEADINGS = { link: "Owner of the link code", code: "Owner of the code" };

// One plan customer who came in through a
// referral link or named a referrer. The office picks the referrer (a
// suggestion or a search result), then confirms; or marks "not a referral".
function InboundReferralCard({ item, step2, onDone, onResult }) {
  const [chosen, setChosen] = useState(null);
  const [search, setSearch] = useState(item.evidence.spokenName || "");
  const [results, setResults] = useState([]);
  const [busy, setBusy] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [error, setError] = useState(""); // why the last search, confirm or removal failed
  const running = useRef(false);

  const searchSeq = useRef(0); // only the newest text's answer shows, never older rows under new text
  const runSearch = async (q) => {
    const seq = ++searchSeq.current;
    setSearch(q);
    setResults([]);
    if (q.trim().length < 2) return;
    try {
      const r = await af(
        `/admin/customers?search=${encodeURIComponent(q.trim())}&limit=8`,
      );
      if (seq !== searchSeq.current) return;
      setResults((r.customers || []).filter((c) => c.id !== item.customerId));
    } catch (e) {
      if (seq === searchSeq.current) setError(e.message);
    }
  };

  // One request at a time. The card stays busy until the lists are read again, so a confirmed customer cannot be
  // confirmed twice; a refusal shows on the card, with the choice kept for another try.
  const run = async (task) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await task();
      await onDone();
    } catch (e) {
      setError(e.message);
    }
    running.current = false;
    setBusy(false);
  };
  const confirm = () => chosen && run(async () => {
    const result = await adminPost(
      `/admin/referrals/inbound/${item.customerId}/confirm`,
      { referrerCustomerId: chosen.customerId },
    );
    onResult({ text: inboundConfirmedMessage(result), error: Boolean(result.error) });
  });
  const dismiss = () => run(() => adminPost(`/admin/referrals/inbound/${item.customerId}/dismiss`));

  const firstName = item.name.split(" ")[0] || "the customer";
  const pickRow = (c, note) => (
    <div key={c.customerId} className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline border-zinc-200 py-2">
      <span className="min-w-0 text-zinc-900 [overflow-wrap:anywhere]">
        {c.name || "(no name)"}
        <span className="text-ink-secondary">
          {c.city ? ` · ${c.city}` : ""}
          {c.phone ? ` · ${formatPhone(c.phone)}` : ""}
          {note ? ` · ${note}` : ""}
        </span>
      </span>
      <Button onClick={() => setChosen(c)} disabled={busy}>Choose</Button>
    </div>
  );

  return (
    <div className={cn(ROW, "space-y-2")}>
      <div>
        <Link to={`/admin/customers?customerId=${item.customerId}`} className={cn(LINK, "text-16")}>
          {item.name || "(no name)"}
        </Link>
        <div className="text-ink-secondary">
          {item.city ? `${item.city} · ` : ""}
          <TierMark tier={item.plan.tier} />{` ${fd(item.plan.monthlyRate)}/mo · `}
          {item.creditsNow ? "plan visit done" : "no completed plan visit yet"}
        </div>
      </div>
      <div>{inboundEvidenceLine(item.evidence)}</div>
      {item.selfReferral && (
        <div className="text-ink-secondary">The link code belongs to this customer's own household.</div>
      )}
      {chosen ? (
        <div className="space-y-2 rounded-md bg-surface-hover p-3">
          <div className="text-zinc-900">
            Confirm {chosen.name || "this customer"} as the referrer.{" "}
            {inboundConfirmWords(item, step2, chosen, firstName)}{" "}
            A referrer's 3rd, 5th or 10th referral also sends the usual milestone text.
          </div>
          <ActionSlider label="Confirm the referrer" actions={[
            { key: "confirm", label: "Confirm", onClick: confirm, loading: busy },
            { key: "cancel", label: "Cancel", quiet: true, onClick: () => setChosen(null), disabled: busy },
          ]} />
        </div>
      ) : (
        <>
          {item.suggestions.length > 0 && (
            <div>
              <div className="text-ink-secondary">{SUGGESTION_HEADINGS[item.evidence.source] || "Likely referrers"}</div>
              {item.suggestions.map((c) =>
                pickRow(
                  c,
                  [
                    c.viaCode ? null : c.exact ? "full name match" : null,
                    c.onPlan ? "on a plan" : null,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                ),
              )}
            </div>
          )}
          <SearchInput aria-label="Search referrers" value={search} onChange={(e) => runSearch(e.target.value)} />
          {results.map((c) =>
            pickRow({
              customerId: c.id,
              name: `${c.firstName || ""} ${c.lastName || ""}`.trim(),
              city: c.city,
              phone: c.phone,
            }),
          )}
          {dismissing ? (
            <div className="space-y-2">
              <div>Remove {firstName} from this list for good?</div>
              <ActionSlider label="Remove from the list" actions={[
                { key: "remove", label: "Yes, not a referral", onClick: dismiss, loading: busy },
                { key: "cancel", label: "Cancel", quiet: true, onClick: () => setDismissing(false), disabled: busy },
              ]} />
            </div>
          ) : (
            <Button variant="ghost" onClick={() => setDismissing(true)} disabled={busy}>Not a referral</Button>
          )}
        </>
      )}
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </div>
  );
}

// A failed read is not an empty result: say so, and offer a retry.
// Step 2: one handwritten thank-you note to the member for every friend who books. The card lists the member and
// the mailing address only: the note never names the friend, so the friend is not on this card or in its data.
// It reads its own list when the Queue opens and shows nothing when no note is owed.
// One page of the list (200 notes, oldest first). `after` is the nextCursor of the page before; "": the first.
const ANY_WIDTH = { anyWidth: true };
const NOTES_KEY = "referrals:notes";
const lastNotes = () => readLastList(NOTES_KEY, ANY_WIDTH);
const thankYouNotesPage = (after) => af(`/admin/referrals/thank-you-notes?after=${encodeURIComponent(after)}`);

// onRead: the first page has answered or failed, so nothing more will push the queue under it down.
function useThankYouNotes({ refreshKey, flash, onRead }) {
  // The card shows exactly one page, as the server last answered it: the rows, the count of every note owed and
  // the position of the next page come from one statement. Nothing is kept from an earlier read and nothing is
  // counted on this side, so two logins working the list cannot leave a written note or an old count on the card
  // past the next read.
  const [after, setAfter] = useState(""); // the position this page starts after; "": the oldest notes
  const [page, setPage] = useState(() => lastNotes() || { notes: [], total: 0, nextCursor: null });
  const [failed, setFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [busyId, setBusyId] = useState(null); // the note a mark is being saved for
  const [loading, setLoading] = useState(true); // a page is being read
  // One action at a time: a page read and a mark never overlap.
  const idle = busyId === null && !loading;

  useEffect(() => {
    let current = true;
    setLoading(true);
    const keep = startLastList(NOTES_KEY, ANY_WIDTH);
    thankYouNotesPage(after)
      .then((answer) => {
        if (!current) return;
        const notes = answer.notes || [];
        const total = Number(answer.total) || 0;
        // Every note of a later page was written since it was read: back to the oldest notes still owed. The
        // card stays in "reading" until that page answers.
        if (notes.length === 0 && total > 0 && after) {
          setAfter("");
          return;
        }
        const next = { notes, total, nextCursor: answer.nextCursor || null };
        setPage(next);
        if (!after) keep(next);
        setFailed(false);
        setLoading(false);
        onRead();
      })
      .catch(() => {
        if (!current) return;
        setFailed(true);
        setLoading(false);
        onRead();
      });
    return () => {
      current = false;
    };
  }, [after, reloadKey, refreshKey, onRead]);

  const goTo = (position) => {
    if (!idle) return;
    setLoading(true);
    setAfter(position);
  };

  const markWritten = async (note) => {
    if (!idle) return;
    setBusyId(note.referralId);
    try {
      await adminPost(`/admin/referrals/thank-you-notes/${note.referralId}/written`);
      flash(null);
    } catch (e) {
      flash(e.message, true);
    }
    // Read this page again after every answer. A note that is no longer owed (written, or the referral was
    // rejected, or the member archived) leaves the card; one that only failed to save stays for another try; the
    // notes behind it move up.
    setLoading(true);
    setBusyId(null);
    setReloadKey((k) => k + 1);
  };

  const retry = () => setReloadKey((k) => k + 1);
  return { page, after, failed, busyId, idle, goTo, markWritten, retry };
}

function ThankYouNotes(props) {
  const { page, after, failed, busyId, idle, goTo, markWritten, retry } = useThankYouNotes(props);
  const { notes, total, nextCursor } = page;
  if (failed) {
    return <ErrorRow what="thank-you notes to write" onRetry={retry} />;
  }
  if (total === 0) return null;
  return (
    <Section title={`Thank-you notes to write (${total})`}>
      <p className="m-0 px-4 pt-3 text-ink-secondary">Each row is one friend who booked. Do not name the friend in the note.</p>
      {notes.map((note) => (
        <div key={note.referralId} className={cn(ROW, "flex items-center justify-between gap-3")}>
          <div className="min-w-0">
            <Link to={`/admin/customers?customerId=${encodeURIComponent(note.memberCustomerId)}`} className={LINK}>
              {note.memberName || "(no name)"}
            </Link>
            {note.addressLines.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
            {!note.addressComplete && (
              <div className="font-medium text-warn-fg">
                {note.addressLines.length > 0 ? "Mailing address is not complete" : "No mailing address on file"}
              </div>
            )}
            <div className="text-ink-secondary">
              Owed since {formatETDate(note.owedSince, { month: "short", day: "numeric", year: "numeric" })}
            </div>
          </div>
          <Button className="shrink-0" onClick={() => markWritten(note)} loading={busyId === note.referralId} disabled={!idle}>Done</Button>
        </div>
      ))}
      {(nextCursor || after) && (
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <span>
            Showing {after ? "the next" : "the oldest"} {notes.length} of {total}.
          </span>
          {after && <Button onClick={() => goTo("")} disabled={!idle}>First</Button>}
          {nextCursor && <Button onClick={() => goTo(nextCursor)} disabled={!idle}>Next</Button>}
        </div>
      )}
    </Section>
  );
}

function QueueTab({ loading, held, inbound, queue, errors, isAdmin, version, rows, onRetry, flash, onStatus, onReject, onConvert }) {
  // What the last inbound confirm did, shown where its card was until the next confirm or another tab.
  const [result, setResult] = useState(null);
  // The notes sit between the two lists, so all three are drawn together.
  const [notesRead, setNotesRead] = useState(() => Boolean(lastNotes()));
  const onNotesRead = useCallback(() => setNotesRead(true), []);
  const waiting = loading || !notesRead;
  return <div className="space-y-4">
    {result && <ActionFeedback error={result.error}>{result.text}</ActionFeedback>}
    {!waiting && errors.inbound && <ErrorRow what="inbound referrals needing confirmation" onRetry={onRetry} />}
    {!waiting && inbound.items.length > 0 && (
      <HoldUntilFresh held={held}>
        <Section title={`Needs confirmation (${inbound.items.length})`}>
          {inbound.items.map((item) => (
            <InboundReferralCard key={item.customerId} item={item} step2={inbound.step2} onDone={onRetry} onResult={setResult} />
          ))}
        </Section>
      </HoldUntilFresh>
    )}
    <div className="empty:hidden" hidden={waiting}><ThankYouNotes refreshKey={version} flash={flash} onRead={onNotesRead} /></div>
    {waiting ? <PhoneListLoading>Loading referrals…</PhoneListLoading> : <HoldUntilFresh held={held}>
      <QueueSection queue={queue} failed={errors.queue} isAdmin={isAdmin} rows={rows} onRetry={onRetry} onStatus={onStatus} onReject={onReject} onConvert={onConvert} />
    </HoldUntilFresh>}
  </div>;
}

const PROMOTERS_PAGE_SIZE = 50;

export default function ReferralsPageV2() {
  // The tab lives in the URL, so a link, a reload and the bell row all land on it.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = tabFromUrl(searchParams.get("tab"));
  const data = useReferralsData(af);
  const { stats, promoters, queue, inbound, payouts, loading, known, load } = data;
  const loadErrors = data.errors;
  const [search, setSearch] = useState("");
  // Promoters tab rows. `promoters` stays the unsearched first page (the
  // Overview's Top promoters reads it); `promoterRows` follows the search box
  // and "Load more".
  const [promoterRows, setPromoterRows] = useState(promoters);
  const [promoterPage, setPromoterPage] = useState(1);
  const [promoterHasMore, setPromoterHasMore] = useState(data.promotersMore);
  const [promoterBusy, setPromoterBusy] = useState(false);
  const [promoterError, setPromoterError] = useState(false);
  const [firstPageFailed, setFirstPageFailed] = useState(false);
  const promoterReq = useRef(0);
  const promoterLast = useRef(["", 1]);
  const searchSeen = useRef("");
  const [notice, flash] = useNotice();

  // Modals
  const [convertModal, setConvertModal] = useState(null);
  const [enrollModal, setEnrollModal] = useState(false);

  const { custSearch, setCustSearch, custResults, setCustResults, custReq, resetCustSearch } = useCustomerSearch();

  // Dialog + payout request state. A request in flight disables its control;
  // a failure stays inside the dialog (or beside the payout) with the draft kept.
  const inFlight = useRef(new Set());
  const [convertPending, setConvertPending] = useState(false);
  const [convertError, setConvertError] = useState("");
  const [enrollPending, setEnrollPending] = useState(false);
  const [enrollError, setEnrollError] = useState("");
  const [rowBusy, setRowBusy] = useState(null); // "<row id>:<action>" while a queue or payout row saves
  const [rowError, setRowError] = useState(null); // { id, message }
  const tierSelectRef = useRef(null);

  const closeConvert = () => {
    if (inFlight.current.has("convert")) return;
    setConvertModal(null);
    setConvertError("");
    resetCustSearch();
  };
  const closeEnroll = () => {
    if (inFlight.current.has("enroll")) return;
    setEnrollModal(false);
    setEnrollError("");
    resetCustSearch();
  };
  // Promoters tab: ask the server (search + paging) so rows past the first
  // page can be found. page 1 replaces the rows, later pages append.
  const fetchPromoters = useCallback((term, page) => {
    const req = ++promoterReq.current;
    promoterLast.current = [term, page];
    const params = new URLSearchParams({ status: "all" });
    if (term) params.set("search", term);
    if (page > 1) {
      params.set("page", String(page));
      params.set("limit", String(PROMOTERS_PAGE_SIZE));
    }
    setPromoterBusy(true);
    setPromoterError(false);
    af(`/admin/referrals/promoters?${params}`)
      .then((r) => {
        if (req !== promoterReq.current) return;
        const rows = r.promoters || [];
        setPromoterRows((prev) => (page > 1 ? [...prev, ...rows] : rows));
        setPromoterPage(page);
        setPromoterHasMore(Boolean(r.hasMore));
        setPromoterBusy(false);
        setFirstPageFailed(false);
      })
      .catch(() => {
        if (req !== promoterReq.current) return;
        setPromoterError(true);
        setPromoterBusy(false);
      });
  }, []);

  // A page read landed. With an empty box the rows are its first page; with text in it the box keeps the text
  // and its first page is asked for again. Before paint, so the tab never shows "No promoters yet" for a frame.
  useLayoutEffect(() => {
    if (!data.version) return;
    if (searchSeen.current) {
      fetchPromoters(searchSeen.current, 1);
      return;
    }
    promoterReq.current += 1;
    setPromoterRows(data.promoters);
    setPromoterPage(1);
    setPromoterHasMore(data.promotersMore);
    setFirstPageFailed(Boolean(data.errors.promoters));
    setPromoterError(false);
    setPromoterBusy(false);
  }, [data.version]);

  useEffect(() => {
    const term = search.trim();
    if (term === searchSeen.current) return undefined;
    const t = setTimeout(() => {
      searchSeen.current = term;
      fetchPromoters(term, 1);
    }, 300);
    return () => clearTimeout(t);
  }, [search, fetchPromoters]);

  const settingsTab = useReferralSettings({ request: af, open: tab === "settings", flash, onSaved: load });

  // Editing the text also drops the convert dialog's picked customer, so the
  // field can never show one name while Convert sends another customer's id.
  const searchCustomers = async (q) => {
    const req = ++custReq.current;
    setCustSearch(q);
    setCustResults([]);
    setConvertModal((m) => (m?.customerId ? { ...m, customerId: "" } : m));
    if (q.trim().length < 2) return;
    try {
      const r = await af(
        `/admin/customers?search=${encodeURIComponent(q)}&limit=8`,
      );
      if (req !== custReq.current) return;
      setCustResults(r.customers?.length ? r.customers : "none");
    } catch {
      if (req !== custReq.current) return;
      setCustResults(null); // null = the search failed
    }
  };

  const [confirm, confirmDialog] = useConfirmDialog();

  const openTab = (next) => {
    if (next === tab) return;
    const params = new URLSearchParams(searchParams);
    params.set("tab", next);
    setSearchParams(params, { replace: true });
    flash(null);
    setRowError(null);
    document.getElementById("admin-main")?.scrollTo({ top: 0, behavior: "instant" });
  };

  const handleEnroll = async (customerId) => {
    if (inFlight.current.has("enroll")) return;
    inFlight.current.add("enroll");
    setEnrollPending(true);
    setEnrollError("");
    try {
      const r = await af("/admin/referrals/enroll", {
        method: "POST",
        body: JSON.stringify({ customerId }),
      });
      inFlight.current.delete("enroll");
      setEnrollPending(false);
      flash(...enrolledNotice(r));
      closeEnroll();
      load();
    } catch (e) {
      // Keep the dialog open; the page flash sits behind it on mobile.
      inFlight.current.delete("enroll");
      setEnrollPending(false);
      setEnrollError(e.message || "Could not enroll this customer.");
    }
  };

  // Status changes are admin-only server-side (PATCH /:id/status is
  // requireAdmin); the buttons are hidden for technicians below, and the
  // catch keeps any refusal (403/409 guard) visible instead of an
  // unhandled rejection.
  const isAdmin = getAdminUser()?.role === "admin";
  // One row request at a time. The row's controls stay off until the lists are read again, so a finished row
  // cannot be acted on twice; a refusal (a 403 or 409 guard, a short balance) shows in the row.
  const rowAction = async (id, what, fallback, task) => {
    if (inFlight.current.has("row")) return;
    inFlight.current.add("row");
    setRowBusy(`${id}:${what}`);
    setRowError(null);
    try {
      await task();
      await load();
    } catch (e) {
      setRowError({ id, message: e.message || fallback });
    }
    inFlight.current.delete("row");
    setRowBusy(null);
  };
  const handleStatusChange = (id, status) => rowAction(id, status, "Could not save this change.", () =>
    af(`/admin/referrals/${id}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }));
  const handleApprovePayout = (id) => rowAction(id, "approve", "Could not approve this payout.", () =>
    af(`/admin/referrals/payouts/${id}/approve`, {
      method: "POST",
      body: JSON.stringify({}),
    }));

  const handleConvert = async () => {
    if (!convertModal || inFlight.current.has("convert")) return;
    // Text in the search field means a customer link was intended; it is
    // linked only by picking a result.
    if (custSearch.trim() && !convertModal.customerId) {
      setConvertError(
        "Pick the customer from the search results, or clear the search to convert without one.",
      );
      return;
    }
    if (convertModal.monthlyValue !== "" && !(Number(convertModal.monthlyValue) >= 0)) {
      setConvertError("Monthly value must be 0 or more.");
      return;
    }
    inFlight.current.add("convert");
    setConvertPending(true);
    setConvertError("");
    try {
      const r = await af(`/admin/referrals/${convertModal.id}/convert`, {
        method: "POST",
        body: JSON.stringify({
          customerId: convertModal.customerId,
          tier: convertModal.tier,
          monthlyValue: convertModal.monthlyValue,
        }),
      });
      inFlight.current.delete("convert");
      setConvertPending(false);
      flash(...convertedNotice(r));
      closeConvert();
      load();
    } catch (e) {
      // Keep the dialog and its draft open; show the reason inside it.
      inFlight.current.delete("convert");
      setConvertPending(false);
      setConvertError(e.message || "Could not convert this referral.");
    }
  };

  // Submit referral dialog. The draft stays when it closes; a failure shows inside it.
  const draft = useReferralDraft();
  const refForm = draft.form;
  const [submitOpen, setSubmitOpen] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const closeSubmit = () => {
    if (submitting) return;
    setSubmitOpen(false);
    setSubmitError("");
    resetCustSearch();
  };
  const handleSubmitRef = async () => {
    if (inFlight.current.has("submit") || !draft.referrer || !refForm.name || !refForm.phone) return;
    // The server refuses a number under ten digits. Say so before the question names it as the number to text.
    if (refForm.phone.replace(/\D/g, "").length < 10) {
      setSubmitError("Enter a valid phone number");
      return;
    }
    inFlight.current.add("submit");
    setSubmitError("");
    if (await confirm(...submitQuestion(draft))) {
      setSubmitting(true);
      try {
        const r = await af("/admin/referrals/submit", {
          method: "POST",
          body: JSON.stringify(refForm),
        });
        draft.reset();
        setSubmitOpen(false);
        flash(...submittedNotice(r));
        load();
      } catch (e) {
        setSubmitError(e.message || "Could not submit this referral.");
      }
      setSubmitting(false);
    }
    inFlight.current.delete("submit");
  };

  // Editing after a pick is handled in searchCustomers. The picked result unmounts, so focus moves to the next field.
  const pickConvertCustomer = (c) => {
    setConvertModal((m) => ({ ...m, customerId: c.id }));
    resetCustSearch(customerDisplayName(c));
    setConvertError("");
    tierSelectRef.current?.focus();
  };

  const queueLabel = loading || loadErrors.queue || loadErrors.inbound ? "Queue" : `Queue (${queue.length + inbound.items.length})`;
  const header = (
    <AdminCommandHeader swipe title="Referrals" icon={Gift} activeKey={tab} onSectionChange={openTab} ariaLabel="Referrals section"
      sections={REFERRALS_TABS.map(({ key, label }) => ({ key, label: key === "queue" ? queueLabel : label }))} />
  );

  // Row controls are off while a row saves and while the lists are being read again.
  const rowState = { busy: rowBusy, locked: rowBusy !== null || data.refreshing, error: rowError };

  return (
    <PageFrame>
      {header}
      <div className="space-y-4">
        {notice && <ActionFeedback error={notice.error}>{notice.text}</ActionFeedback>}
        {tab === "queue" && <SubmitAction onClick={() => setSubmitOpen(true)} />}
        {{
          dashboard: () => <DashboardTab stats={stats} errors={loadErrors} onRetry={load} />,
          queue: () => <QueueTab loading={loading} held={!known} inbound={inbound} queue={queue} errors={loadErrors} isAdmin={isAdmin} version={data.version} rows={rowState} onRetry={load} flash={flash}
            onStatus={handleStatusChange} onReject={async (r) => { if (await confirm(...rejectQuestion(r))) handleStatusChange(r.id, "rejected"); }}
            onConvert={(r) => setConvertModal({ id: r.id, name: friendName(r), customerId: "", tier: "", monthlyValue: "" })} />,
          promoters: () => <PromotersTab rows={promoterRows} held={!known && !loading} search={search} onSearch={setSearch} busy={promoterBusy || loading} error={promoterError}
            firstPageError={firstPageFailed} hasMore={promoterHasMore} onReload={load} onEnroll={() => setEnrollModal(true)}
            onRetry={() => fetchPromoters(...promoterLast.current)}
            onMore={() => fetchPromoters(searchSeen.current, promoterPage + 1)}>
            <PayoutsTab payouts={payouts} failed={loadErrors.payouts} onRetry={load} rows={rowState}
              onApprove={async (p) => { if (await confirm(...payoutQuestion(p))) handleApprovePayout(p.id); }} />
          </PromotersTab>,
          settings: () => <SettingsTab {...settingsTab} />,
        }[tab]()}
      </div>
      {convertModal && <ConvertDialog draft={convertModal} onDraft={(change) => setConvertModal((m) => ({ ...m, ...change }))}
        search={custSearch} onSearch={searchCustomers} results={custResults} onPick={pickConvertCustomer} tierRef={tierSelectRef}
        pending={convertPending} error={convertError} onConvert={handleConvert} onClose={closeConvert} />}
      {enrollModal && <EnrollDialog search={custSearch} onSearch={searchCustomers} results={custResults} onPick={handleEnroll}
        pending={enrollPending} error={enrollError} onClose={closeEnroll} />}
      {submitOpen && <SubmitDialog draft={draft} search={custSearch} onSearch={searchCustomers} results={custResults}
        onPick={(c) => { draft.pick(c); resetCustSearch(); }}
        submitting={submitting} error={submitError} onSubmit={handleSubmitRef} onClose={closeSubmit} />}
      {confirmDialog}
    </PageFrame>
  );
}
