// admin-ui-standard: v1
import { useState, useEffect, useCallback, useRef } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Gift } from "lucide-react";
import ActionSlider from "../../components/admin/ActionSlider";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { ActionFeedback, Button, SearchInput, cn, useConfirmDialog } from "../../components/ui";
import { getAdminUser } from "../../lib/adminAuth";
import { formatETDate } from "../../lib/timezone";
import { AnalyticsTab } from "./referrals/AnalyticsTab";
import { ConvertDialog, EnrollDialog, customerDisplayName } from "./referrals/CustomerDialogs";
import { DashboardTab } from "./referrals/DashboardTab";
import { ErrorRow, LINK, PageFrame, ROW, Section, fd } from "./referrals/parts";
import { PayoutsTab } from "./referrals/PayoutsTab";
import { PromotersTab } from "./referrals/PromotersTab";
import { QueueSection, SubmitAction, SubmitDialog, payoutQuestion, rejectQuestion, submitQuestion } from "./referrals/ReferralQueue";
import { SettingsTab } from "./referrals/SettingsTab";
import { useCustomerSearch } from "./referrals/useCustomerSearch";
import { useReferralDraft } from "./referrals/useReferralDraft";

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

// The flat 6-tab bar is grouped into parent sections, each revealing its leaf
// tabs in a sub-row. `tab` still holds the LEAF key, so every {tab === "..."}
// render block below is unchanged.
const REFERRALS_TAB_LEAVES = [
  { key: "dashboard", label: "Dashboard" },
  { key: "queue", label: "Queue" },
  { key: "promoters", label: "Promoters" },
  { key: "payouts", label: "Payouts" },
  { key: "analytics", label: "Analytics" },
  { key: "settings", label: "Settings" },
];
const REFERRALS_TAB_GROUPS = [
  {
    key: "overview",
    label: "Overview",
    tabs: ["dashboard", "analytics"],
  },
  { key: "queue", label: "Queue", tabs: ["queue"] },
  {
    key: "promoters",
    label: "Promoters",
    tabs: ["promoters", "payouts"],
  },
  { key: "settings", label: "Settings", tabs: ["settings"] },
];
const REFERRALS_LEAF_BY_KEY = Object.fromEntries(
  REFERRALS_TAB_LEAVES.map((l) => [l.key, l]),
);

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
    return "Error: referral saved, but the conversion failed. Use Convert on it in the queue below.";
  // result.step2: the amount varies (the yearly limit), so the words come from what posted.
  if (result.error === "credit_failed")
    return result.step2
      ? "Referral confirmed, but the credits did not post. They post at the next plan visit."
      : "Referral confirmed, but the $25 credits did not post. They post at the next plan visit.";
  if (result.credited && result.step2) {
    const { referrerDollars, refereeDollars, referrerReason } = result.credited;
    const limit = referrerReason === "cap_reached" ? " The member is at the yearly limit." : "";
    const cents = (n) => (Number.isInteger(Number(n)) ? `$${Number(n)}` : `$${Number(n).toFixed(2)}`);
    return `Referral confirmed. ${cents(referrerDollars)} credited to the member and ${cents(refereeDollars)} to the friend.${limit}`;
  }
  if (result.credited) return "Referral confirmed. $25 credited to both accounts.";
  if (!result.creditsNow)
    return result.step2
      ? "Referral confirmed. The credits post at the next completed plan visit."
      : "Referral confirmed. The $25 credits post at the next completed plan visit.";
  return "Referral confirmed. The credit step posted nothing; check the referral in the queue below.";
}

// The line under the Queue's inbound heading: the flat $25 words with Step 2 off, no amount with it on.
const inboundIntro = (step2) => `Plan customers who came in through a referral link or named a referrer. Confirm the referrer to pay the ${step2 ? "" : "$25 "}rewards.`;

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
function InboundReferralCard({ item, step2, onDone, flash }) {
  const [chosen, setChosen] = useState(null);
  const [search, setSearch] = useState(item.evidence.spokenName || "");
  const [results, setResults] = useState([]);
  const [busy, setBusy] = useState(false);
  const [dismissing, setDismissing] = useState(false);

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
      if (seq === searchSeq.current) flash("Error: " + e.message);
    }
  };

  const confirm = async () => {
    if (!chosen || busy) return;
    setBusy(true);
    try {
      const result = await adminPost(
        `/admin/referrals/inbound/${item.customerId}/confirm`,
        { referrerCustomerId: chosen.customerId },
      );
      flash(inboundConfirmedMessage(result));
      onDone();
    } catch (e) {
      flash("Error: " + e.message);
      setBusy(false);
    }
  };

  const dismiss = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await adminPost(`/admin/referrals/inbound/${item.customerId}/dismiss`);
      flash("Removed from the list");
      onDone();
    } catch (e) {
      flash("Error: " + e.message);
      setBusy(false);
    }
  };

  const firstName = item.name.split(" ")[0] || "the customer";
  const pickRow = (c, note) => (
    <div key={c.customerId} className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline border-zinc-200 py-2">
      <span className="min-w-0 text-zinc-900 [overflow-wrap:anywhere]">
        {c.name || "(no name)"}
        <span className="text-ink-secondary">
          {c.city ? ` · ${c.city}` : ""}
          {c.phone ? ` · ${c.phone}` : ""}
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
          {`${item.plan.tier} ${fd(item.plan.monthlyRate)}/mo · `}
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
            { key: "confirm", label: busy ? "Confirming…" : "Confirm", onClick: confirm, disabled: busy },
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
                { key: "remove", label: "Yes, not a referral", onClick: dismiss, disabled: busy },
                { key: "cancel", label: "Cancel", quiet: true, onClick: () => setDismissing(false), disabled: busy },
              ]} />
            </div>
          ) : (
            <Button variant="ghost" onClick={() => setDismissing(true)} disabled={busy}>Not a referral</Button>
          )}
        </>
      )}
    </div>
  );
}

// A failed read is not an empty result: say so, and offer a retry.
// Step 2: one handwritten thank-you note to the member for every friend who books. The card lists the member and
// the mailing address only: the note never names the friend, so the friend is not on this card or in its data.
// It reads its own list when the Queue opens and shows nothing when no note is owed.
// One page of the list (200 notes, oldest first). `after` is the nextCursor of the page before; "": the first.
const thankYouNotesPage = (after) => af(`/admin/referrals/thank-you-notes?after=${encodeURIComponent(after)}`);

function ThankYouNotes({ flash }) {
  // The card shows exactly one page, as the server last answered it: the rows, the count of every note owed and
  // the position of the next page come from one statement. Nothing is kept from an earlier read and nothing is
  // counted on this side, so two logins working the list cannot leave a written note or an old count on the card
  // past the next read.
  const [after, setAfter] = useState(""); // the position this page starts after; "": the oldest notes
  const [page, setPage] = useState({ notes: [], total: 0, nextCursor: null });
  const [failed, setFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [busyId, setBusyId] = useState(null); // the note a mark is being saved for
  const [loading, setLoading] = useState(true); // a page is being read
  // One action at a time: a page read and a mark never overlap.
  const idle = busyId === null && !loading;

  useEffect(() => {
    let current = true;
    setLoading(true);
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
        setPage({ notes, total, nextCursor: answer.nextCursor || null });
        setFailed(false);
        setLoading(false);
      })
      .catch(() => {
        if (!current) return;
        setFailed(true);
        setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [after, reloadKey]);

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
      flash(`Thank-you note for ${note.memberName || "the member"} marked written`);
    } catch (e) {
      flash("Error: " + e.message);
    }
    // Read this page again after every answer. A note that is no longer owed (written, or the referral was
    // rejected, or the member archived) leaves the card; one that only failed to save stays for another try; the
    // notes behind it move up.
    setLoading(true);
    setBusyId(null);
    setReloadKey((k) => k + 1);
  };

  const { notes, total, nextCursor } = page;
  if (failed) {
    return <ErrorRow what="thank-you notes to write" onRetry={() => setReloadKey((k) => k + 1)} />;
  }
  if (total === 0) return null;
  return (
    <Section title={`Thank-you notes to write (${total})`}>
      <p className="m-0 px-4 pt-3 text-ink-secondary">
        Write one note by hand to each member below. Each row is one friend who booked. Do not name the friend in
        the note. Open the member to correct an address.
      </p>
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
          <Button className="shrink-0" onClick={() => markWritten(note)} disabled={!idle}>
            {busyId === note.referralId ? "Saving..." : "Mark written"}
          </Button>
        </div>
      ))}
      {(nextCursor || after) && (
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <span>
            Showing {after ? "the next" : "the oldest"} {notes.length} of {total}.
          </span>
          {after && <Button onClick={() => goTo("")} disabled={!idle}>First page</Button>}
          {nextCursor && <Button onClick={() => goTo(nextCursor)} disabled={!idle}>Next page</Button>}
        </div>
      )}
    </Section>
  );
}

function QueueTab({ inbound, queue, errors, isAdmin, onRetry, flash, onStatus, onReject, onConvert }) {
  return <div className="space-y-4">
    {errors.inbound && <ErrorRow what="inbound referrals needing confirmation" onRetry={onRetry} />}
    {inbound.items.length > 0 && (
      <Section title={`Needs confirmation (${inbound.items.length})`}>
        <p className="m-0 px-4 pt-3 text-ink-secondary">{inboundIntro(inbound.step2)}</p>
        {inbound.items.map((item) => (
          <InboundReferralCard key={item.customerId} item={item} step2={inbound.step2} onDone={onRetry} flash={flash} />
        ))}
      </Section>
    )}
    <ThankYouNotes flash={flash} />
    <QueueSection queue={queue} failed={errors.queue} isAdmin={isAdmin} onRetry={onRetry} onStatus={onStatus} onReject={onReject} onConvert={onConvert} />
  </div>;
}

const PROMOTERS_PAGE_SIZE = 50;

export default function ReferralsPageV2() {
  // `?tab=queue` (the new-referral bell row's link) opens that tab on first render.
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState(() => {
    const wanted = searchParams.get("tab");
    return wanted && Object.hasOwn(REFERRALS_LEAF_BY_KEY, wanted) ? wanted : "dashboard";
  });
  const [stats, setStats] = useState(null);
  const [promoters, setPromoters] = useState([]);
  const [queue, setQueue] = useState([]);
  const [inbound, setInbound] = useState({ items: [] });
  const [payouts, setPayouts] = useState([]);
  const [settings, setSettings] = useState(null);
  const [analytics, setAnalytics] = useState(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  // A failed read is tracked apart from an empty result, per section.
  const [loadErrors, setLoadErrors] = useState({});
  // Promoters tab rows. `promoters` stays the unsearched first page (the
  // Dashboard's Top Promoters reads it); `promoterRows` follows the search box
  // and "Load more".
  const [promoterRows, setPromoterRows] = useState([]);
  const [promoterPage, setPromoterPage] = useState(1);
  const [promoterHasMore, setPromoterHasMore] = useState(false);
  const [promoterBusy, setPromoterBusy] = useState(false);
  const [promoterError, setPromoterError] = useState(false);
  const promoterReq = useRef(0);
  const promoterLast = useRef(["", 1]);
  const searchSeen = useRef("");
  const [msg, setMsg] = useState(null);

  // Modals
  const [convertModal, setConvertModal] = useState(null);
  const [enrollModal, setEnrollModal] = useState(false);
  const [settingsEditing, setSettingsEditing] = useState(null);

  const { custSearch, setCustSearch, custResults, setCustResults, custReq, resetCustSearch } = useCustomerSearch();

  // Dialog + payout request state. A request in flight disables its control;
  // a failure stays inside the dialog (or beside the payout) with the draft kept.
  const inFlight = useRef(new Set());
  const [convertPending, setConvertPending] = useState(false);
  const [convertError, setConvertError] = useState("");
  const [enrollPending, setEnrollPending] = useState(false);
  const [enrollError, setEnrollError] = useState("");
  const [approvingId, setApprovingId] = useState(null);
  const [payoutError, setPayoutError] = useState(null); // { id, message }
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
  const load = useCallback(() => {
    setLoading(true);
    const FAILED = Symbol("failed");
    const read = (path) => af(path).catch(() => FAILED);
    Promise.all([
      read("/admin/referrals/stats"),
      read("/admin/referrals/promoters?status=all"),
      read("/admin/referrals/queue"),
      read("/admin/referrals/payouts"),
      read("/admin/referrals/inbound"),
    ]).then(([s, p, q, pay, inb]) => {
      setLoadErrors({
        stats: s === FAILED,
        promoters: p === FAILED,
        // The Promoters tab's copy of the first-page failure; a later
        // successful search or page clears it (the Dashboard keeps its own).
        promotersTab: p === FAILED,
        queue: q === FAILED,
        payouts: pay === FAILED,
        inbound: inb === FAILED,
      });
      setStats(s === FAILED ? null : s);
      const firstPage = p === FAILED ? [] : p.promoters || [];
      setPromoters(firstPage);
      promoterReq.current += 1;
      setPromoterRows(firstPage);
      setPromoterPage(1);
      setPromoterHasMore(p === FAILED ? false : Boolean(p.hasMore));
      setPromoterError(false);
      setPromoterBusy(false);
      setSearch("");
      searchSeen.current = "";
      setQueue(q === FAILED ? [] : q.referrals || []);
      setPayouts(pay === FAILED ? [] : pay.payouts || []);
      setInbound({ items: inb === FAILED ? [] : inb.items || [], step2: inb.step2 === true });
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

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
        setLoadErrors((e) => (e.promotersTab ? { ...e, promotersTab: false } : e));
      })
      .catch(() => {
        if (req !== promoterReq.current) return;
        setPromoterError(true);
        setPromoterBusy(false);
      });
  }, []);

  useEffect(() => {
    const term = search.trim();
    if (term === searchSeen.current) return undefined;
    const t = setTimeout(() => {
      searchSeen.current = term;
      fetchPromoters(term, 1);
    }, 300);
    return () => clearTimeout(t);
  }, [search, fetchPromoters]);

  const [settingsError, setSettingsError] = useState(false);
  const [analyticsError, setAnalyticsError] = useState(false);
  const [settingsStep2, setSettingsStep2] = useState(false);
  const loadSettings = useCallback(() => {
    setSettingsError(false);
    af("/admin/referrals/settings")
      .then((r) => {
        setSettings(r.settings);
        setSettingsStep2(r.step2 === true);
      })
      .catch(() => setSettingsError(true));
  }, []);
  const loadAnalytics = useCallback(() => {
    setAnalyticsError(false);
    af("/admin/referrals/analytics")
      .then((r) => setAnalytics(r))
      .catch(() => setAnalyticsError(true));
  }, []);

  useEffect(() => {
    if (tab === "settings" && !settings) loadSettings();
    if (tab === "analytics" && !analytics) loadAnalytics();
  }, [tab]);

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
      setCustResults(r.customers || []);
    } catch {
      if (req !== custReq.current) return;
      setCustResults(null); // null = the search failed
    }
  };

  const [confirm, confirmDialog] = useConfirmDialog();

  const flash = (m) => {
    setMsg(m);
    setTimeout(() => setMsg(null), 3000);
  };

  const handleEnroll = async (customerId) => {
    if (inFlight.current.has("enroll")) return;
    inFlight.current.add("enroll");
    setEnrollPending(true);
    setEnrollError("");
    try {
      await af("/admin/referrals/enroll", {
        method: "POST",
        body: JSON.stringify({ customerId }),
      });
      inFlight.current.delete("enroll");
      setEnrollPending(false);
      flash("Promoter enrolled");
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
  const handleStatusChange = async (id, status) => {
    try {
      await af(`/admin/referrals/${id}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      load();
    } catch (e) {
      flash("Error: " + e.message);
    }
  };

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
    inFlight.current.add("convert");
    setConvertPending(true);
    setConvertError("");
    try {
      await af(`/admin/referrals/${convertModal.id}/convert`, {
        method: "POST",
        body: JSON.stringify({
          customerId: convertModal.customerId,
          tier: convertModal.tier,
          monthlyValue: convertModal.monthlyValue,
        }),
      });
      inFlight.current.delete("convert");
      setConvertPending(false);
      flash("Referral converted");
      closeConvert();
      load();
    } catch (e) {
      // Keep the dialog and its draft open; show the reason inside it.
      inFlight.current.delete("convert");
      setConvertPending(false);
      setConvertError(e.message || "Could not convert this referral.");
    }
  };

  const handleApprovePayout = async (id) => {
    if (inFlight.current.has(`payout:${id}`)) return;
    inFlight.current.add(`payout:${id}`);
    setApprovingId(id);
    setPayoutError(null);
    try {
      await af(`/admin/referrals/payouts/${id}/approve`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      flash("Payout approved");
      load();
    } catch (e) {
      // e.g. 400 "Insufficient promoter balance for this payout"
      setPayoutError({ id, message: e.message || "Could not approve this payout." });
    } finally {
      inFlight.current.delete(`payout:${id}`);
      setApprovingId(null);
    }
  };

  const handleSaveSettings = async () => {
    if (!settingsEditing) return;
    try {
      const r = await af("/admin/referrals/settings", {
        method: "PUT",
        body: JSON.stringify(settingsEditing),
      });
      setSettings(r.settings);
      setSettingsEditing(null);
      flash("Settings saved");
    } catch (e) {
      flash("Error: " + e.message);
    }
  };

  const copyLink = (link) => {
    navigator.clipboard.writeText(link);
    flash("Copied");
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
    if (submitting || !draft.referrer || !refForm.name || !refForm.phone) return;
    if (!(await confirm(...submitQuestion(draft)))) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      await af("/admin/referrals/submit", {
        method: "POST",
        body: JSON.stringify(refForm),
      });
      draft.reset();
      setSubmitOpen(false);
      flash("Referral submitted");
      load();
    } catch (e) {
      setSubmitError(e.message || "Could not submit this referral.");
    }
    setSubmitting(false);
  };

  // Editing after a pick is handled in searchCustomers. The picked result unmounts, so focus moves to the next field.
  const pickConvertCustomer = (c) => {
    setConvertModal((m) => ({ ...m, customerId: c.id }));
    resetCustSearch(customerDisplayName(c));
    setConvertError("");
    tierSelectRef.current?.focus();
  };

  if (loading) {
    return (
      <PageFrame>
        <AdminCommandHeader title="Referrals" icon={Gift} />
        <ActionFeedback className="py-6">Loading referral program...</ActionFeedback>
      </PageFrame>
    );
  }

  const activeGroup =
    REFERRALS_TAB_GROUPS.find((g) => g.tabs.includes(tab)) ||
    REFERRALS_TAB_GROUPS[0];
  const queueLabel = loadErrors.queue || loadErrors.inbound ? "Queue" : `Queue (${queue.length + inbound.items.length})`;

  return (
    <PageFrame>
      <AdminCommandHeader
        title="Referrals"
        icon={Gift}
        sections={REFERRALS_TAB_GROUPS.map(({ key, label }) => ({ key, label: key === "queue" ? queueLabel : label }))}
        activeKey={activeGroup.key}
        onSectionChange={(key) => {
          const g = REFERRALS_TAB_GROUPS.find((x) => x.key === key);
          if (g) setTab(g.tabs[0]);
        }}
        ariaLabel="Referrals section"
        navGridClassName="grid-cols-2 md:grid-cols-4 xl:grid-cols-4"
        secondarySections={
          activeGroup.tabs.length > 1
            ? activeGroup.tabs.map((key) => REFERRALS_LEAF_BY_KEY[key])
            : []
        }
        secondaryActiveKey={tab}
        onSecondaryChange={setTab}
        secondaryAriaLabel="Referrals sub-section"
      />
      <div className="space-y-4">
        {msg && <ActionFeedback error={msg.includes("Error")}>{msg}</ActionFeedback>}
        {tab === "queue" && <SubmitAction onClick={() => setSubmitOpen(true)} />}
        {{
          dashboard: () => <DashboardTab stats={stats} queue={queue} promoters={promoters} errors={loadErrors} onRetry={load} />,
          queue: () => <QueueTab inbound={inbound} queue={queue} errors={loadErrors} isAdmin={isAdmin} onRetry={load} flash={flash}
            onStatus={handleStatusChange} onReject={async (r) => { if (await confirm(...rejectQuestion(r))) handleStatusChange(r.id, "rejected"); }}
            onConvert={(r) => setConvertModal({ id: r.id, name: r.referee_name || r.referral_first_name, customerId: "", tier: "", monthlyValue: "" })} />,
          promoters: () => <PromotersTab rows={promoterRows} search={search} onSearch={setSearch} busy={promoterBusy} error={promoterError}
            firstPageError={loadErrors.promotersTab} hasMore={promoterHasMore} onReload={load} onCopy={copyLink}
          onEnroll={() => setEnrollModal(true)}
            onRetry={() => fetchPromoters(...promoterLast.current)}
            onMore={() => fetchPromoters(search.trim(), promoterPage + 1)} />,
          payouts: () => <PayoutsTab payouts={payouts} failed={loadErrors.payouts} onRetry={load} approvingId={approvingId}
            error={payoutError} onApprove={async (p) => { if (await confirm(...payoutQuestion(p))) handleApprovePayout(p.id); }} />,
          settings: () => <SettingsTab settings={settings} step2={settingsStep2} draft={settingsEditing} onDraft={setSettingsEditing}
            onSave={handleSaveSettings} failed={settingsError} onRetry={loadSettings} />,
          analytics: () => <AnalyticsTab analytics={analytics} failed={analyticsError} onRetry={loadAnalytics} />,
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
