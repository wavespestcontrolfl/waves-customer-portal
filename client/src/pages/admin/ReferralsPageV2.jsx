import { useState, useEffect, useCallback, useId, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import { createPortal } from "react-dom";
import {
  BarChart3,
  Search,
  DollarSign,
  Gift,
  LayoutDashboard,
  ListChecks,
  Settings,
  Users,
} from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { getAdminUser } from "../../lib/adminAuth";
import useIsMobile from "../../hooks/useIsMobile";
import useModalFocus from "../../hooks/useModalFocus";
import { formatETDate } from "../../lib/timezone";

const API = import.meta.env.VITE_API_URL || "/api";
const D = {
  bg: "var(--surface-page, #f3f7fa)",
  card: "var(--surface-primary, #ffffff)",
  border: "var(--border-default, #d7e4ef)",
  teal: "var(--waves-ocean, #065a8c)",
  green: "var(--waves-ring-quality, #047857)",
  amber: "var(--waves-ring-reports, #b45309)",
  red: "var(--waves-ring-alert, #c8312f)",
  redBg: "var(--waves-tint-alert-bg, #fef2f2)",
  redBorder: "var(--waves-tint-alert-border, #fecaca)",
  alertDot: "var(--waves-ring-alert, #c8312f)",
  text: "var(--text-primary, #1b2c5b)",
  muted: "var(--text-secondary, #475569)",
  white: "var(--surface-primary, #ffffff)",
  purple: "var(--waves-ocean, #065a8c)",
  heading: "var(--waves-navy, #1b2c5b)",
  inputBorder: "var(--border-strong, #bfd2e2)",
  gold: "var(--waves-gold, #ffd700)",
  goldBorder: "var(--waves-gold-border, #e0bd00)",
  goldInk: "var(--waves-gold-ink, #04395e)",
  ice: "var(--waves-ice, #e3f5fd)",
  iceBorder: "var(--waves-ice-border, #b8e3fa)",
};
const selectedChoice = {
  border: `1px solid ${D.iceBorder}`,
  background: D.ice,
  color: D.teal,
  fontWeight: 600,
};
const unselectedChoice = {
  border: `1px solid ${D.inputBorder}`,
  background: D.card,
  color: D.muted,
  fontWeight: 500,
};
const MONO = "'JetBrains Mono', monospace";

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

// Customer search rows are camelCase (mapCustomerListRow); a missing part must not print "undefined".
const customerDisplayName = (c) =>
  [c.firstName, c.lastName].filter(Boolean).join(" ");

const fc = (c) => "$" + (c / 100).toFixed(2);
const fd = (d) => "$" + parseFloat(d || 0).toFixed(2);

// Zinc ramp — the label carries the milestone, not a colour.
const MILESTONE_COLORS = {
  none: D.muted,
  advocate: D.muted,
  ambassador: D.text,
  champion: D.heading,
};
const MILESTONE_LABELS = {
  none: "--",
  advocate: "Advocate",
  ambassador: "Ambassador",
  champion: "Champion",
};

function Stat({ label, value, sub }) {
  return (
    <div
      style={{
        background: D.card,
        border: `1px solid ${D.border}`,
        borderRadius: 14,
        padding: "16px 20px",
        flex: "1 1 0",
        minWidth: 130,
      }}
    >
      {" "}
      <div
        style={{
          color: D.muted,
          fontSize: 14,
          textTransform: "uppercase",
          letterSpacing: 1,
          marginBottom: 6,
        }}
      >
        {label}
      </div>{" "}
      <div
        style={{
          fontFamily: MONO,
          fontSize: 24,
          fontWeight: 500,
          color: D.heading,
        }}
      >
        {value}
      </div>
      {sub && (
        <div style={{ fontSize: 14, color: D.muted, marginTop: 4 }}>{sub}</div>
      )}
    </div>
  );
}

function Badge({ status }) {
  const state =
    {
      active: "active",
      pending: "queued",
      contacted: "queued",
      estimated: "queued",
      pending_service: "queued",
      signed_up: "complete",
      credited: "complete",
      applied: "complete",
      earned: "complete",
      paid: "complete",
      expired: "complete",
      sms_failed: "alert",
      rejected: "alert",
    }[status] || "complete";
  const color =
    state === "alert"
      ? D.red
      : state === "active"
        ? D.heading
        : state === "queued"
          ? D.text
          : D.muted;
  const filled = state === "active" || state === "alert";
  const dotColor = state === "alert" ? D.alertDot : color;
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        fontSize: 14,
        fontFamily: MONO,
        fontWeight: state === "active" || state === "alert" ? 500 : 400,
        textTransform: "uppercase",
        color,
        letterSpacing: "0.04em",
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 5,
          height: 5,
          flex: "0 0 5px",
          borderRadius: "50%",
          boxSizing: "border-box",
          background: filled ? dotColor : "transparent",
          border: filled ? "none" : `1px solid ${color}`,
        }}
      />
      {status?.replaceAll("_", " ")}
    </span>
  );
}

function MilestoneBadge({ level }) {
  const c = MILESTONE_COLORS[level] || D.muted;
  const label = MILESTONE_LABELS[level] || level;
  if (level === "none")
    return <span style={{ color: D.muted, fontSize: 14 }}>--</span>;
  return (
    <span
      style={{
        fontSize: 14,
        fontWeight: 500,
        padding: "2px 10px",
        borderRadius: 3,
        background: D.bg,
        color: c,
        textTransform: "uppercase",
        letterSpacing: 0.5,
      }}
    >
      {label}
    </span>
  );
}

// Shared styles
const thSt = {
  padding: "10px 14px",
  textAlign: "left",
  fontSize: 14,
  fontWeight: 500,
  color: D.muted,
  borderBottom: `1px solid ${D.border}`,
  textTransform: "uppercase",
  letterSpacing: "0.5px",
};
const thR = { ...thSt, textAlign: "right" };
const recordRow = "ui-table-row max-[1100px]:!px-0";
const recordCell = "ui-table-cell max-[1100px]:!p-0 [overflow-wrap:anywhere]";
const rowStyle = { borderBottom: `1px solid ${D.border}` };
const tdSt = {
  padding: "10px 14px",
  fontSize: 14,
  color: D.text,
};
const tdR = { ...tdSt, textAlign: "right", fontFamily: MONO };
const inputSt = {
  width: "100%",
  minHeight: 44,
  padding: "8px 12px",
  background: D.card,
  border: `1px solid ${D.inputBorder}`,
  borderRadius: 10,
  color: D.text,
  fontSize: 16,
  outline: "none",
  boxSizing: "border-box",
};
function ReferralSearch({ className = "", ...props }) {
  return (
    <span className={`relative block min-w-0 ${className}`}>
      <Search aria-hidden size={18} strokeWidth={1.8} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-tertiary" />
      <input {...props} type="search" enterKeyHint="search" autoComplete="off" style={{ ...inputSt, paddingLeft: 40, minHeight: 44, fontSize: 16 }} />
    </span>
  );
}

const btnPrimary = {
  padding: "10px 18px",
  minHeight: 44,
  borderRadius: 10,
  border: `1px solid ${D.goldBorder}`,
  background: D.gold,
  color: D.goldInk,
  fontSize: 14,
  fontWeight: 600,
  cursor: "pointer",
};
const btnQuiet = {
  padding: "8px 14px",
  minHeight: 44,
  borderRadius: 10,
  border: "1px solid transparent",
  background: "transparent",
  color: D.muted,
  fontSize: 14,
  fontWeight: 500,
  cursor: "pointer",
};
const btnSmall = (background, color = D.goldInk) => {
  const isAction = background === D.teal || background === D.green || background === D.gold;
  return {
    padding: "6px 12px", minHeight: 44,
    borderRadius: 10,
    border: `1px solid ${isAction ? D.goldBorder : "transparent"}`,
    background: isAction ? D.gold : "transparent",
    color: isAction ? D.goldInk : color,
    fontSize: 14,
    fontWeight: isAction ? 600 : 500,
    cursor: "pointer",
  };
};

// 44px mobile touch target (CLAUDE.md). Spread into a button's style; desktop
// density is unchanged because it returns nothing off mobile.
const touch = (isMobile) =>
  isMobile
    ? {
        minHeight: 44,
        minWidth: 44,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
      }
    : null;

// Persistent failure text shown inside the control that failed (the page-level
// flash banner clears in 3 s and sits behind the full-screen mobile dialogs).
const errorSt = {
  padding: "8px 12px",
  borderRadius: 10,
  background: D.redBg,
  border: `1px solid ${D.redBorder}`,
  color: D.red,
  fontSize: 14,
  marginTop: 10,
};

// Visible caption for a settings control. A text/number/textarea caption is a
// real <label htmlFor>; a boolean toggle is named by its own aria-label, so its
// caption stays plain text (a label there would toggle it on click).
function SettingCaption({ htmlFor, children }) {
  const Tag = htmlFor ? "label" : "div";
  return (
    <Tag
      {...(htmlFor ? { htmlFor } : {})}
      style={{
        display: "block",
        fontSize: 14,
        color: D.muted,
        marginBottom: 4,
        textTransform: "uppercase",
        letterSpacing: 0.5,
      }}
    >
      {children}
    </Tag>
  );
}

// A customer search result: a native button so Tab reaches it and Enter or
// Space picks it, drawn like the plain row it replaces.
const resultBtnSt = (isMobile, padding) => ({
  display: "block",
  width: "100%",
  boxSizing: "border-box",
  padding,
  background: "none",
  border: "none",
  borderBottom: `1px solid ${D.border}`,
  borderRadius: 0,
  textAlign: "left",
  font: "inherit",
  fontSize: 14,
  color: D.text,
  cursor: "pointer",
  ...(isMobile ? { minHeight: 44 } : {}),
});

// The flat 6-tab bar is grouped into parent sections, each revealing its leaf
// tabs in a sub-row. `tab` still holds the LEAF key, so every {tab === "..."}
// render block below is unchanged.
const REFERRALS_TAB_LEAVES = [
  { key: "dashboard", label: "Dashboard", Icon: LayoutDashboard },
  { key: "queue", label: "Queue", Icon: ListChecks },
  { key: "promoters", label: "Promoters", Icon: Users },
  { key: "payouts", label: "Payouts", Icon: DollarSign },
  { key: "analytics", label: "Analytics", Icon: BarChart3 },
  { key: "settings", label: "Settings", Icon: Settings },
];
const REFERRALS_TAB_GROUPS = [
  {
    key: "overview",
    label: "Overview",
    Icon: LayoutDashboard,
    tabs: ["dashboard", "analytics"],
  },
  { key: "queue", label: "Queue", Icon: ListChecks, tabs: ["queue"] },
  {
    key: "promoters",
    label: "Promoters",
    Icon: Users,
    tabs: ["promoters", "payouts"],
  },
  { key: "settings", label: "Settings", Icon: Settings, tabs: ["settings"] },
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

// One plan customer who came in through a
// referral link or named a referrer. The office picks the referrer (a
// suggestion or a search result), then confirms; or marks "not a referral".
function InboundReferralCard({ item, step2, onDone, flash }) {
  const isMobile = useIsMobile();
  const [chosen, setChosen] = useState(null);
  const [search, setSearch] = useState(item.evidence.spokenName || "");
  const [results, setResults] = useState([]);
  const [busy, setBusy] = useState(false);
  const [dismissing, setDismissing] = useState(false);

  const runSearch = async (q) => {
    setSearch(q);
    if (q.trim().length < 2) {
      setResults([]);
      return;
    }
    try {
      const r = await af(
        `/admin/customers?search=${encodeURIComponent(q.trim())}&limit=8`,
      );
      setResults(
        (r.customers || []).filter((c) => c.id !== item.customerId),
      );
    } catch {
      setResults([]);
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
    <div
      key={c.customerId}
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        padding: "6px 0",
        borderBottom: `1px solid ${D.border}`,
        fontSize: 14,
        color: D.text,
      }}
    >
      <span>
        {c.name || "(no name)"}
        <span style={{ color: D.muted }}>
          {c.city ? ` · ${c.city}` : ""}
          {c.phone ? ` · ${c.phone}` : ""}
          {note ? ` · ${note}` : ""}
        </span>
      </span>
      <button
        onClick={() => setChosen(c)}
        disabled={busy}
        style={{ ...btnSmall(D.card, D.teal), ...selectedChoice, ...touch(isMobile) }}
      >
        Choose
      </button>
    </div>
  );

  return (
    <div
      style={{
        border: `1px solid ${D.border}`,
        borderRadius: 10,
        padding: 14,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ fontSize: 14, color: D.heading, fontWeight: 500 }}>
        <a
          href={`/admin/customers?customerId=${item.customerId}`}
          style={{ color: D.heading }}
        >
          {item.name || "(no name)"}
        </a>
        <span style={{ color: D.muted, fontWeight: 400 }}>
          {item.city ? ` · ${item.city}` : ""}
          {` · ${item.plan.tier} ${fd(item.plan.monthlyRate)}/mo · `}
          {item.creditsNow
            ? "plan visit done"
            : "no completed plan visit yet"}
        </span>
      </div>
      <div style={{ fontSize: 14, color: D.text }}>
        {inboundEvidenceLine(item.evidence)}
      </div>
      {item.selfReferral && (
        <div style={{ fontSize: 14, color: D.muted }}>
          The link code belongs to this customer's own household.
        </div>
      )}
      {chosen ? (
        <div
          style={{
            background: D.bg,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ fontSize: 14, color: D.heading }}>
            Confirm {chosen.name || "this customer"} as the referrer.{" "}
            {inboundConfirmWords(item, step2, chosen, firstName)}{" "}
            A referrer's 3rd, 5th or 10th referral also sends the usual milestone text.
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={confirm}
              disabled={busy}
              style={{ ...btnPrimary, ...touch(isMobile) }}
            >
              {busy ? "..." : "Confirm"}
            </button>
            <button
              onClick={() => setChosen(null)}
              disabled={busy}
              style={{ ...btnQuiet, ...touch(isMobile) }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <>
          {item.suggestions.length > 0 && (
            <div>
              <div style={{ fontSize: 14, color: D.muted }}>
                {item.evidence.source === "link"
                  ? "Owner of the link code"
                  : item.evidence.source === "code"
                    ? "Owner of the code"
                    : "Likely referrers"}
              </div>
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
          <ReferralSearch
            aria-label="Search referrers"
            value={search}
            onChange={(e) => runSearch(e.target.value)}
          />
          {results.map((c) =>
            pickRow({
              customerId: c.id,
              name: `${c.firstName || ""} ${c.lastName || ""}`.trim(),
              city: c.city,
              phone: c.phone,
            }),
          )}
          {dismissing ? (
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, fontSize: 14, color: D.text }}>
              Remove {firstName} from this list for good?
              <button
                onClick={dismiss}
                disabled={busy}
                style={{ ...btnSmall(D.teal), ...touch(isMobile) }}
              >
                Yes, not a referral
              </button>
              <button
                onClick={() => setDismissing(false)}
                disabled={busy}
                style={{ ...btnSmall(D.card, D.heading), ...touch(isMobile) }}
              >
                Cancel
              </button>
            </div>
          ) : (
            <div>
              <button
                onClick={() => setDismissing(true)}
                disabled={busy}
                style={{ ...btnQuiet, ...touch(isMobile) }}
              >
                Not a referral
              </button>
            </div>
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
  const isMobile = useIsMobile();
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
    <div
      style={{
        background: D.card,
        borderRadius: 14,
        padding: 20,
        border: `1px solid ${D.border}`,
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      <div>
        <div style={{ fontSize: 16, fontWeight: 500, color: D.heading }}>
          Thank-you notes to write ({total})
        </div>
        <div style={{ fontSize: 14, color: D.muted, marginTop: 4 }}>
          Write one note by hand to each member below. Each row is one friend who booked. Do not name the friend in
          the note. Open the member to correct an address.
        </div>
      </div>
      {notes.map((note) => (
        <div
          key={note.referralId}
          style={{
            border: `1px solid ${D.border}`,
            borderRadius: 10,
            padding: 14,
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            fontSize: 14,
            color: D.text,
          }}
        >
          <div>
            <a
              href={`/admin/customers?customerId=${encodeURIComponent(note.memberCustomerId)}`}
              style={{ color: D.heading, fontWeight: 500 }}
            >
              {note.memberName || "(no name)"}
            </a>
            {note.addressLines.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
            {!note.addressComplete && (
              <div style={{ color: D.heading, fontWeight: 500 }}>
                {note.addressLines.length > 0 ? "Mailing address is not complete" : "No mailing address on file"}
              </div>
            )}
            <div style={{ color: D.muted }}>
              Owed since {formatETDate(note.owedSince, { month: "short", day: "numeric", year: "numeric" })}
            </div>
          </div>
          <button
            onClick={() => markWritten(note)}
            disabled={!idle}
            style={{ ...btnSmall(D.gold), ...touch(isMobile) }}
          >
            {busyId === note.referralId ? "Saving..." : "Mark written"}
          </button>
        </div>
      ))}
      {(nextCursor || after) && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, fontSize: 14, color: D.text }}>
          <span>
            Showing {after ? "the next" : "the oldest"} {notes.length} of {total}.
          </span>
          {after && (
            <button
              onClick={() => goTo("")}
              disabled={!idle}
              style={{ ...btnSmall(D.card, D.heading), ...touch(isMobile) }}
            >
              First page
            </button>
          )}
          {nextCursor && (
            <button
              onClick={() => goTo(nextCursor)}
              disabled={!idle}
              style={{ ...btnSmall(D.card, D.heading), ...touch(isMobile) }}
            >
              Next page
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ErrorRow({ what, onRetry }) {
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
        padding: "10px 14px",
        borderRadius: 10,
        background: D.redBg,
        border: `1px solid ${D.redBorder}`,
        color: D.red,
        fontSize: 14,
      }}
    >
      <span>Could not load {what}. This is not an empty list.</span>
      {onRetry && (
        <button onClick={onRetry} style={btnSmall(D.gold)}>
          Retry
        </button>
      )}
    </div>
  );
}

const PROMOTERS_PAGE_SIZE = 50;

export default function ReferralsPageV2() {
  const isMobile = useIsMobile();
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

  // Customer search for enroll/convert. custReq numbers each lookup so a
  // reply for an older query, or one landing after a pick, a clear or a
  // close, is dropped.
  const [custSearch, setCustSearch] = useState("");
  const [custResults, setCustResults] = useState([]);
  const custReq = useRef(0);

  // Dialog + payout request state. A request in flight disables its control;
  // a failure stays inside the dialog (or beside the payout) with the draft kept.
  const inFlight = useRef(new Set());
  const [convertPending, setConvertPending] = useState(false);
  const [convertError, setConvertError] = useState("");
  const [enrollPending, setEnrollPending] = useState(false);
  const [enrollError, setEnrollError] = useState("");
  const [approvingId, setApprovingId] = useState(null);
  const [payoutError, setPayoutError] = useState(null); // { id, message }
  const convertTitleId = useId();
  const enrollTitleId = useId();
  const tierSelectRef = useRef(null);

  const closeConvert = () => {
    if (inFlight.current.has("convert")) return;
    custReq.current += 1;
    setConvertModal(null);
    setConvertError("");
    setCustSearch("");
    setCustResults([]);
  };
  const closeEnroll = () => {
    if (inFlight.current.has("enroll")) return;
    custReq.current += 1;
    setEnrollModal(false);
    setEnrollError("");
    setCustSearch("");
    setCustResults([]);
  };
  // Focus moves into the dialog on open, Tab stays inside, Escape closes, and
  // focus returns to the control that opened it (shared hook, same as ui/Dialog).
  const convertDialogRef = useModalFocus(Boolean(convertModal), closeConvert);
  const enrollDialogRef = useModalFocus(enrollModal, closeEnroll);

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
    setConvertModal((m) => (m?.customerId ? { ...m, customerId: "" } : m));
    if (q.length < 2) {
      setCustResults([]);
      return;
    }
    try {
      const r = await af(
        `/admin/customers?search=${encodeURIComponent(q)}&limit=8`,
      );
      if (req !== custReq.current) return;
      setCustResults(r.customers || []);
    } catch {
      if (req !== custReq.current) return;
      setCustResults([]);
    }
  };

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

  // Submit referral form state
  const [refForm, setRefForm] = useState({
    promoterId: "",
    name: "",
    phone: "",
    email: "",
    address: "",
    notes: "",
  });
  const [submitting, setSubmitting] = useState(false);
  const handleSubmitRef = async () => {
    if (!refForm.name || !refForm.phone) return;
    setSubmitting(true);
    try {
      await af("/admin/referrals/submit", {
        method: "POST",
        body: JSON.stringify(refForm),
      });
      setRefForm({
        promoterId: "",
        name: "",
        phone: "",
        email: "",
        address: "",
        notes: "",
      });
      flash("Referral submitted");
      load();
    } catch (e) {
      flash("Error: " + e.message);
    }
    setSubmitting(false);
  };

  if (loading) {
    return (
      <div>
        {" "}
        <AdminCommandHeader title="Referrals" icon={Gift} />{" "}
        <div style={{ color: D.muted, padding: 60, textAlign: "center" }}>
          Loading referral program...
        </div>{" "}
      </div>
    );
  }

  const activeGroup =
    REFERRALS_TAB_GROUPS.find((g) => g.tabs.includes(tab)) ||
    REFERRALS_TAB_GROUPS[0];

  return (
    <div>
      {" "}
      <AdminCommandHeader hideSectionPicker
        title="Referrals"
        icon={Gift}
        sections={REFERRALS_TAB_GROUPS.map((g) =>
          g.key === "queue"
            ? {
                key: g.key,
                label:
                  loadErrors.queue || loadErrors.inbound
                    ? g.label
                    : `${g.label} (${queue.length + inbound.items.length})`,
                Icon: g.Icon,
              }
            : { key: g.key, label: g.label, Icon: g.Icon },
        )}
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
      {msg && (
        <div
          style={{
            padding: "8px 14px",
            borderRadius: 10,
            background: msg.includes("Error") ? D.redBg : D.bg,
            border: `1px solid ${msg.includes("Error") ? D.redBorder : D.border}`,
            color: msg.includes("Error") ? D.red : D.heading,
            fontSize: 14,
            marginBottom: 16,
          }}
        >
          {msg}
        </div>
      )}
      {/* DASHBOARD */}
      {tab === "dashboard" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {" "}
          {!stats && loadErrors.stats && (
            <ErrorRow what="referral stats" onRetry={load} />
          )}
          {stats && (
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            {" "}
            <Stat
              label="Active Promoters"
              value={stats.activePromoters}
            />{" "}
            <Stat
              label="Referrals"
              value={stats.totalReferrals}
              sub={`${stats.convertedReferrals} converted`}
            />{" "}
            <Stat
              label="Pending"
              value={stats.pendingReferrals}
            />{" "}
            <Stat
              label="Total Rewards"
              value={fd(stats.totalRewardsDollars)}
            />{" "}
            <Stat
              label="Paid Out"
              value={fc(stats.totalPaidOutCents)}
              sub={`${stats.pendingPayouts} pending`}
            />{" "}
            <Stat
              label="Program ROI"
              value={`${stats.programROI}%`}
            />{" "}
          </div>
          )}{" "}
          <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
            {" "}
            <div
              style={{
                flex: 1,
                minWidth: 300,
                background: D.card,
                borderRadius: 14,
                padding: 20,
                border: `1px solid ${D.border}`,
              }}
            >
              {" "}
              <div
                style={{
                  fontSize: 16,
                  fontWeight: 500,
                  color: D.heading,
                  marginBottom: 14,
                }}
              >
                Recent Activity
              </div>
              {loadErrors.queue ? (
                <ErrorRow what="recent referrals" onRetry={load} />
              ) : queue.length === 0 ? (
                <div
                  style={{
                    color: D.muted,
                    padding: 20,
                    textAlign: "center",
                    fontSize: 14,
                  }}
                >
                  No referrals yet
                </div>
              ) : (
                queue.slice(0, 8).map((r) => (
                  <div
                    key={r.id}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "8px 0",
                      borderBottom: `1px solid ${D.border}`,
                    }}
                  >
                    {" "}
                    <div>
                      {" "}
                      <div
                        style={{
                          fontSize: 14,
                          fontWeight: 500,
                          color: D.heading,
                        }}
                      >
                        {r.referee_name ||
                          `${r.referral_first_name || ""} ${r.referral_last_name || ""}`.trim()}
                      </div>{" "}
                      <div style={{ fontSize: 14, color: D.muted }}>
                        from{" "}
                        {r.promoter_first
                          ? `${r.promoter_first} ${r.promoter_last}`
                          : "--"}{" "}
                        / {r.source || "portal"}
                      </div>{" "}
                    </div>{" "}
                    <Badge status={r.status} />{" "}
                  </div>
                ))
              )}
            </div>{" "}
            <div
              style={{
                flex: 1,
                minWidth: 300,
                background: D.card,
                borderRadius: 14,
                padding: 20,
                border: `1px solid ${D.border}`,
              }}
            >
              {" "}
              <div
                style={{
                  fontSize: 16,
                  fontWeight: 500,
                  color: D.heading,
                  marginBottom: 14,
                }}
              >
                Top Promoters
              </div>
              {loadErrors.promoters && (
                <ErrorRow what="top promoters" onRetry={load} />
              )}
              {!loadErrors.promoters &&
                promoters.filter((p) => p.total_referrals_converted > 0).length === 0 && (
                <div style={{ fontSize: 14, color: D.muted }}>
                  No converted referrals yet
                </div>
              )}
              {promoters
                .filter((p) => p.total_referrals_converted > 0)
                .slice(0, 8)
                .map((p) => (
                  <div
                    key={p.id}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "8px 0",
                      borderBottom: `1px solid ${D.border}`,
                    }}
                  >
                    {" "}
                    <div
                      style={{ display: "flex", alignItems: "center", gap: 8 }}
                    >
                      {" "}
                      <div>
                        {" "}
                        <div
                          style={{
                            fontSize: 14,
                            fontWeight: 500,
                            color: D.heading,
                          }}
                        >
                          {p.first_name} {p.last_name}
                        </div>{" "}
                        <div style={{ fontSize: 14, color: D.muted }}>
                          {p.total_referrals_converted} converted /{" "}
                          {p.total_referrals_sent} sent
                        </div>{" "}
                      </div>{" "}
                      <MilestoneBadge
                        level={p.milestone_level || "none"}
                      />{" "}
                    </div>{" "}
                    <div
                      style={{
                        fontFamily: MONO,
                        fontSize: 14,
                        fontWeight: 500,
                        color: D.green,
                      }}
                    >
                      {fc(p.total_earned_cents)}
                    </div>{" "}
                  </div>
                ))}
            </div>{" "}
          </div>{" "}
        </div>
      )}
      {/* QUEUE */}
      {tab === "queue" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {loadErrors.inbound && (
            <ErrorRow what="inbound referrals needing confirmation" onRetry={load} />
          )}
          {inbound.items.length > 0 && (
            <div
              style={{
                background: D.card,
                borderRadius: 14,
                padding: 20,
                border: `1px solid ${D.border}`,
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div>
                <div style={{ fontSize: 16, fontWeight: 500, color: D.heading }}>
                  Needs confirmation ({inbound.items.length})
                </div>
                <div style={{ fontSize: 14, color: D.muted, marginTop: 4 }}>
                  {inboundIntro(inbound.step2)}
                </div>
              </div>
              {inbound.items.map((item) => (
                <InboundReferralCard
                  key={item.customerId}
                  item={item}
                  step2={inbound.step2}
                  onDone={load}
                  flash={flash}
                />
              ))}
            </div>
          )}
          <ThankYouNotes flash={flash} />
          {/* Submit form */}
          <div
            style={{
              background: D.card,
              borderRadius: 14,
              padding: 20,
              border: `1px solid ${D.border}`,
            }}
          >
            {" "}
            <div
              style={{
                fontSize: 14,
                fontWeight: 500,
                color: D.heading,
                marginBottom: 12,
              }}
            >
              Submit Referral
            </div>{" "}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))",
                gap: 8,
                marginBottom: 8,
              }}
            >
              {" "}
              <input
                placeholder="Friend's name *"
                value={refForm.name}
                onChange={(e) =>
                  setRefForm((f) => ({ ...f, name: e.target.value }))
                }
                style={inputSt}
              />{" "}
              <input
                placeholder="Phone *"
                value={refForm.phone}
                onChange={(e) =>
                  setRefForm((f) => ({ ...f, phone: e.target.value }))
                }
                style={inputSt}
              />{" "}
              <input
                placeholder="Email"
                value={refForm.email}
                onChange={(e) =>
                  setRefForm((f) => ({ ...f, email: e.target.value }))
                }
                style={inputSt}
              />{" "}
              <input
                placeholder="Promoter ID"
                value={refForm.promoterId}
                onChange={(e) =>
                  setRefForm((f) => ({ ...f, promoterId: e.target.value }))
                }
                style={inputSt}
              />{" "}
            </div>{" "}
            <div style={{ display: "flex", gap: 8 }}>
              {" "}
              <input
                placeholder="Address"
                value={refForm.address}
                onChange={(e) =>
                  setRefForm((f) => ({ ...f, address: e.target.value }))
                }
                style={{ ...inputSt, flex: 1 }}
              />{" "}
              <input
                placeholder="Notes"
                value={refForm.notes}
                onChange={(e) =>
                  setRefForm((f) => ({ ...f, notes: e.target.value }))
                }
                style={{ ...inputSt, flex: 1 }}
              />{" "}
              <button
                onClick={handleSubmitRef}
                disabled={submitting}
                style={btnPrimary}
              >
                {submitting ? "..." : "Submit"}
              </button>{" "}
            </div>{" "}
          </div>
          {/* Queue table */}
          <div
            style={{
              background: D.card,
              borderRadius: 14,
              padding: 20,
              border: `1px solid ${D.border}`,
            }}
          >
            {" "}
            <div
              style={{
                fontSize: 16,
                fontWeight: 500,
                color: D.heading,
                marginBottom: 14,
              }}
            >
              Referral Queue ({loadErrors.queue ? "--" : queue.length})
            </div>
            {loadErrors.queue ? (
              <ErrorRow what="the referral queue" onRetry={load} />
            ) : queue.length === 0 ? (
              <div
                style={{
                  color: D.muted,
                  padding: 20,
                  textAlign: "center",
                  fontSize: 14,
                }}
              >
                No pending referrals
              </div>
            ) : (
              <div className="ui-records-table" style={{ overflowX: "auto" }}>
                {" "}
                <table style={{ width: "100%", borderCollapse: "collapse" }}>
                  {" "}
                  <thead>
                    <tr>
                      <th style={thSt}>Referral</th>
                      <th style={thSt}>From</th>
                      <th style={thSt}>Source</th>
                      <th style={thSt}>Status</th>
                      <th style={thR}>Actions</th>
                    </tr>
                  </thead>{" "}
                  <tbody>
                    {queue.map((r) => (
                      <tr className={recordRow} style={rowStyle} key={r.id}>
                        {" "}
                        <td className={recordCell} style={tdSt}>
                          {" "}
                          <div style={{ fontWeight: 500 }}>
                            {r.referee_name ||
                              `${r.referral_first_name || ""} ${r.referral_last_name || ""}`.trim()}
                          </div>{" "}
                          <div style={{ fontSize: 14, color: D.muted }}>
                            {r.referee_phone || r.referral_phone}{" "}
                            {r.referee_email || r.referral_email
                              ? `/ ${r.referee_email || r.referral_email}`
                              : ""}
                          </div>{" "}
                        </td>{" "}
                        <td className={recordCell} data-label="From" style={tdSt}>
                          {r.promoter_first
                            ? `${r.promoter_first} ${r.promoter_last}`
                            : "--"}
                        </td>{" "}
                        <td className={recordCell} data-label="Source" style={{ ...tdSt, fontSize: 14 }}>
                          {r.source || "portal"}
                        </td>{" "}
                        <td className={recordCell} data-label="Status" style={tdSt}>
                          <Badge status={r.status} />
                        </td>{" "}
                        <td className={recordCell} style={tdR}>
                          {" "}
                          <div
                            className="u-mobile-slider"
                            style={{
                              display: "flex",
                              gap: isMobile ? 8 : 4,
                              justifyContent: "safe flex-end",
                            }}
                          >
                            {isAdmin && ["pending", "sms_failed"].includes(r.status) && (
                              <button
                                onClick={() =>
                                  handleStatusChange(r.id, "contacted")
                                }
                                style={{ ...btnSmall(D.teal), ...touch(isMobile) }}
                              >
                                Contacted
                              </button>
                            )}
                            {[
                              "contacted",
                              "estimated",
                              "pending",
                              "sms_failed",
                            ].includes(r.status) && (
                              <button
                                onClick={() =>
                                  setConvertModal({
                                    id: r.id,
                                    name:
                                      r.referee_name || r.referral_first_name,
                                    customerId: "",
                                    tier: "",
                                    monthlyValue: "",
                                  })
                                }
                                style={{ ...btnSmall(D.green), ...touch(isMobile) }}
                              >
                                Convert
                              </button>
                            )}
                            {isAdmin && !["signed_up", "credited", "rejected"].includes(
                              r.status,
                            ) && (
                              <button
                                onClick={() =>
                                  handleStatusChange(r.id, "rejected")
                                }
                                style={{ ...btnQuiet, ...touch(isMobile) }}
                              >
                                Reject
                              </button>
                            )}
                          </div>{" "}
                        </td>{" "}
                      </tr>
                    ))}
                  </tbody>{" "}
                </table>{" "}
              </div>
            )}
          </div>{" "}
        </div>
      )}
      {/* PROMOTERS */}
      {tab === "promoters" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {" "}
          <div style={{ display: "flex", gap: 8 }}>
            {" "}
            <ReferralSearch
              aria-label="Search promoters"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="max-w-[300px] flex-1"
            />{" "}
            <button onClick={() => setEnrollModal(true)} style={btnPrimary}>
              Enroll Customer
            </button>{" "}
          </div>{" "}
          {loadErrors.promotersTab && (
            <ErrorRow what="promoters" onRetry={load} />
          )}
          {!loadErrors.promotersTab && promoterError && (
            <ErrorRow
              what="promoters"
              onRetry={() => fetchPromoters(...promoterLast.current)}
            />
          )}
          {!loadErrors.promotersTab && (
          <div
            className="ui-records-table"
            style={{
              background: D.card,
              borderRadius: 14,
              padding: 20,
              border: `1px solid ${D.border}`,
              overflowX: "auto",
            }}
          >
            {" "}
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              {" "}
              <thead>
                <tr>
                  <th style={thSt}>Name</th>
                  <th style={thSt}>Code</th>
                  <th style={thSt}>Link</th>
                  <th style={thR}>Clicks</th>
                  <th style={thR}>Referrals</th>
                  <th style={thSt}>Milestone</th>
                  <th style={thR}>Available</th>
                  <th style={thR}>Pending</th>
                </tr>
              </thead>{" "}
              <tbody>
                {promoterRows.map((p) => (
                  <tr className={recordRow} style={rowStyle} key={p.id}>
                    {" "}
                    <td className={recordCell} style={tdSt}>
                      <span style={{ fontWeight: 500 }}>
                        {p.first_name} {p.last_name}
                      </span>
                      <br />
                      <span style={{ fontSize: 14, color: D.muted }}>
                        {p.customer_phone}
                      </span>
                    </td>{" "}
                    <td className={recordCell} data-label="Code" style={{ ...tdSt, fontFamily: MONO, fontSize: 14 }}>
                      {p.referral_code || "--"}
                    </td>{" "}
                    <td className={recordCell} data-label="Link" style={tdSt}>
                      {p.referral_link ? (
                        <button
                          onClick={() => copyLink(p.referral_link)}
                          style={{ ...btnSmall(D.gold), ...touch(isMobile) }}
                        >
                          Copy Link
                        </button>
                      ) : (
                        "--"
                      )}
                    </td>{" "}
                    <td className={recordCell} data-label="Clicks" style={tdR}>{p.total_clicks}</td>{" "}
                    <td className={recordCell} data-label="Referrals" style={tdR}>
                      {p.total_referrals_converted}/{p.total_referrals_sent}
                    </td>{" "}
                    <td className={recordCell} data-label="Milestone" style={tdSt}>
                      <MilestoneBadge level={p.milestone_level || "none"} />
                    </td>{" "}
                    <td className={recordCell} data-label="Available" style={{ ...tdR, color: D.green }}>
                      {fc(p.available_balance_cents || 0)}
                    </td>{" "}
                    <td className={recordCell} data-label="Pending" style={{ ...tdR, color: D.amber }}>
                      {fc(p.pending_earnings_cents || 0)}
                    </td>{" "}
                  </tr>
                ))}
              </tbody>{" "}
            </table>{" "}
            {promoterRows.length === 0 && !promoterBusy && !promoterError && (
              <div
                style={{
                  color: D.muted,
                  padding: 20,
                  textAlign: "center",
                  fontSize: 14,
                }}
              >
                {search.trim() ? "No promoters match this search" : "No promoters yet"}
              </div>
            )}
            {promoterBusy && (
              <div
                style={{
                  color: D.muted,
                  padding: 12,
                  textAlign: "center",
                  fontSize: 14,
                }}
              >
                Loading promoters...
              </div>
            )}
            {!promoterBusy && !promoterError && promoterHasMore && (
              <div style={{ padding: 12, textAlign: "center" }}>
                <button
                  onClick={() => fetchPromoters(search.trim(), promoterPage + 1)}
                  style={btnSmall(D.teal)}
                >
                  Load more
                </button>
              </div>
            )}
          </div>
          )}{" "}
        </div>
      )}
      {/* PAYOUTS */}
      {tab === "payouts" && (
        <div
          style={{
            background: D.card,
            borderRadius: 14,
            padding: 20,
            border: `1px solid ${D.border}`,
          }}
        >
          {" "}
          <div
            style={{
              fontSize: 16,
              fontWeight: 500,
              color: D.heading,
              marginBottom: 14,
            }}
          >
            Payouts
          </div>
          {loadErrors.payouts ? (
            <ErrorRow what="payouts" onRetry={load} />
          ) : payouts.length === 0 ? (
            <div
              style={{
                color: D.muted,
                padding: 20,
                textAlign: "center",
                fontSize: 14,
              }}
            >
              No payout requests
            </div>
          ) : (
            <div className="ui-records-table" style={{ overflowX: "auto" }}>
              {" "}
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                {" "}
                <thead>
                  <tr>
                    <th style={thSt}>Promoter</th>
                    <th style={thR}>Amount</th>
                    <th style={thSt}>Method</th>
                    <th style={thSt}>Status</th>
                    <th style={thSt}>1099</th>
                    <th style={thR}>Actions</th>
                  </tr>
                </thead>{" "}
                <tbody>
                  {payouts.map((p) => (
                    <tr className={recordRow} style={rowStyle} key={p.id}>
                      {" "}
                      <td className={recordCell} style={tdSt}>
                        {p.first_name} {p.last_name}
                      </td>{" "}
                      <td className={recordCell} data-label="Amount" style={{ ...tdR, color: D.green, fontWeight: 500 }}>
                        {fc(p.amount_cents)}
                      </td>{" "}
                      <td className={recordCell} data-label="Method" style={tdSt}>
                        {(p.payout_method || p.method || "").replace("_", " ")}
                      </td>{" "}
                      <td className={recordCell} data-label="Status" style={tdSt}>
                        <Badge status={p.status} />
                      </td>{" "}
                      <td className={recordCell} data-label="1099" style={tdSt}>
                        {p.requires_1099 ? (
                          <span style={{ color: D.amber, fontSize: 14 }}>
                            Yes
                          </span>
                        ) : (
                          "--"
                        )}
                      </td>{" "}
                      <td className={recordCell} style={tdR}>
                        {p.status === "pending" && (
                          <button
                            onClick={() => handleApprovePayout(p.id)}
                            disabled={approvingId === p.id}
                            style={{
                              ...btnSmall(D.green),
                              ...touch(isMobile),
                              ...(approvingId === p.id ? { opacity: 0.6 } : {}),
                            }}
                          >
                            {approvingId === p.id ? "Approving..." : "Approve"}
                          </button>
                        )}
                        {payoutError?.id === p.id && (
                          <div
                            role="alert"
                            style={{
                              color: D.red,
                              fontSize: 14,
                              marginTop: 6,
                              maxWidth: 260,
                              marginLeft: "auto",
                              fontFamily: "inherit",
                              textAlign: "right",
                            }}
                          >
                            {payoutError.message}
                          </div>
                        )}
                      </td>{" "}
                    </tr>
                  ))}
                </tbody>{" "}
              </table>{" "}
            </div>
          )}
        </div>
      )}
      {/* SETTINGS */}
      {tab === "settings" && !settings && (
        settingsError ? (
          <ErrorRow what="settings" onRetry={loadSettings} />
        ) : (
          <div style={{ color: D.muted, padding: 40, textAlign: "center" }}>
            Loading settings...
          </div>
        )
      )}
      {tab === "settings" &&
        settings &&
        (() => {
          const s = settingsEditing || settings;
          const upd = (k, v) =>
            setSettingsEditing({ ...(settingsEditing || settings), [k]: v });
          const isEditing = !!settingsEditing;
          const fields = [
            {
              section: "Rewards",
              items: [
                {
                  key: "referrer_reward_cents",
                  label: settingsStep2
                    ? "Referrer Reward (cents), used only while Step 2 is off"
                    : "Referrer Reward (cents)",
                  type: "number",
                },
                {
                  key: "referee_discount_cents",
                  label: "Referee Discount (cents)",
                  type: "number",
                },
              ],
            },
            ...(settingsStep2
              ? [
                  {
                    section: "Step 2 member credit",
                    items: [
                      { key: "step2_referrer_reward_cents", label: "Member credit (cents)", type: "number" },
                      { key: "step2_annual_credit_cap", label: "Member credits per year", type: "number" },
                    ],
                  },
                ]
              : []),
            {
              section: "Tier Bonuses",
              items: [
                {
                  key: "bonus_silver_cents",
                  label: "Silver Bonus (cents)",
                  type: "number",
                },
                {
                  key: "bonus_gold_cents",
                  label: "Gold Bonus (cents)",
                  type: "number",
                },
                {
                  key: "bonus_platinum_cents",
                  label: "Platinum Bonus (cents)",
                  type: "number",
                },
              ],
            },
            {
              section: "Milestones",
              items: [
                {
                  key: "milestone_3_bonus_cents",
                  label: "3 Referrals Bonus (cents)",
                  type: "number",
                },
                {
                  key: "milestone_5_bonus_cents",
                  label: "5 Referrals Bonus (cents)",
                  type: "number",
                },
                {
                  key: "milestone_10_bonus_cents",
                  label: "10 Referrals Bonus (cents)",
                  type: "number",
                },
              ],
            },
            {
              section: "Fraud Prevention",
              items: [
                {
                  key: "max_referrals_per_month",
                  label: "Max Referrals / Month",
                  type: "number",
                },
                {
                  key: "cooldown_days",
                  label: "Cooldown Days",
                  type: "number",
                },
                {
                  key: "min_payout_cents",
                  label: "Min Payout (cents)",
                  type: "number",
                },
              ],
            },
            {
              section: "Program",
              items: [
                {
                  key: "program_active",
                  label: "Program Active",
                  type: "boolean",
                },
                {
                  key: "auto_credit_enabled",
                  label: "Auto Credit",
                  type: "boolean",
                },
                {
                  key: "require_service_completion",
                  label: "Require 1st Service",
                  type: "boolean",
                },
                { key: "base_url", label: "Base URL", type: "text" },
              ],
            },
            {
              section: "SMS Templates",
              items: [
                {
                  key: "invite_sms_template",
                  label: "Invite SMS",
                  type: "textarea",
                },
                {
                  key: "reward_sms_template",
                  label: "Reward SMS",
                  type: "textarea",
                },
                {
                  key: "milestone_sms_template",
                  label: "Milestone SMS",
                  type: "textarea",
                },
              ],
            },
          ];
          return (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {" "}
              <div
                style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}
              >
                {!isEditing && (
                  <button
                    onClick={() => setSettingsEditing({ ...settings })}
                    style={btnPrimary}
                  >
                    Edit Settings
                  </button>
                )}
                {isEditing && (
                  <button onClick={handleSaveSettings} style={btnPrimary}>
                    Save
                  </button>
                )}
                {isEditing && (
                  <button
                    onClick={() => setSettingsEditing(null)}
                    style={btnQuiet}
                  >
                    Cancel
                  </button>
                )}
              </div>
              {fields.map((section) => (
                <div
                  key={section.section}
                  style={{
                    background: D.card,
                    borderRadius: 14,
                    padding: 20,
                    border: `1px solid ${D.border}`,
                  }}
                >
                  {" "}
                  <div
                    style={{
                      fontSize: 14,
                      fontWeight: 500,
                      color: D.heading,
                      marginBottom: 12,
                    }}
                  >
                    {section.section}
                  </div>{" "}
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns:
                        section.items[0]?.type === "textarea"
                          ? "1fr"
                          : "repeat(auto-fill, minmax(200px, 1fr))",
                      gap: 12,
                    }}
                  >
                    {section.items.map((f) => (
                      <div key={f.key}>
                        {" "}
                        <SettingCaption
                          htmlFor={f.type === "boolean" ? undefined : `ref-setting-${f.key}`}
                        >
                          {f.label}
                        </SettingCaption>
                        {f.type === "boolean" ? (
                          <button
                            type="button"
                            aria-label={`${f.label}: ${s[f.key] ? "Enabled" : "Disabled"}`}
                            aria-pressed={Boolean(s[f.key])}
                            onClick={() => isEditing && upd(f.key, !s[f.key])}
                            disabled={!isEditing}
                            style={{
                              ...touch(isMobile),
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              padding: "6px 14px",
                              borderRadius: 10,
                              fontSize: 14,
                              ...(s[f.key] ? selectedChoice : unselectedChoice),
                              cursor: isEditing ? "pointer" : "default",
                            }}
                          >
                            <span
                              aria-hidden="true"
                              style={{
                                width: 5,
                                height: 5,
                                flex: "0 0 5px",
                                borderRadius: "50%",
                                boxSizing: "border-box",
                                background: s[f.key] ? D.teal : "transparent",
                                border: s[f.key]
                                  ? "none"
                                  : `1px solid ${D.muted}`,
                              }}
                            />
                            {s[f.key] ? "Enabled" : "Disabled"}
                          </button>
                        ) : f.type === "textarea" ? (
                          <textarea
                            id={`ref-setting-${f.key}`}
                            value={s[f.key] || ""}
                            onChange={(e) => upd(f.key, e.target.value)}
                            disabled={!isEditing}
                            rows={2}
                            style={{
                              ...inputSt,
                              resize: "vertical",
                              opacity: isEditing ? 1 : 0.6,
                            }}
                          />
                        ) : (
                          <input
                            id={`ref-setting-${f.key}`}
                            type={f.type}
                            value={s[f.key] ?? ""}
                            onChange={(e) =>
                              upd(
                                f.key,
                                f.type === "number"
                                  ? Math.max(0, parseInt(e.target.value) || 0)
                                  : e.target.value,
                              )
                            }
                            disabled={!isEditing}
                            {...(f.type === "number" ? { min: 0, step: 1 } : {})}
                            style={{ ...inputSt, opacity: isEditing ? 1 : 0.6 }}
                          />
                        )}
                      </div>
                    ))}
                  </div>{" "}
                </div>
              ))}
            </div>
          );
        })()}
      {/* ANALYTICS */}
      {tab === "analytics" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {!analytics ? (
            analyticsError ? (
              <ErrorRow what="analytics" onRetry={loadAnalytics} />
            ) : (
              <div style={{ color: D.muted, padding: 40, textAlign: "center" }}>
                Loading analytics...
              </div>
            )
          ) : (
            <>
              {/* Funnel */}
              <div
                style={{
                  background: D.card,
                  borderRadius: 14,
                  padding: 20,
                  border: `1px solid ${D.border}`,
                }}
              >
                {" "}
                <div
                  style={{
                    fontSize: 16,
                    fontWeight: 500,
                    color: D.heading,
                    marginBottom: 14,
                  }}
                >
                  Conversion Funnel
                </div>{" "}
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                  {" "}
                  <Stat
                    label="Clicks"
                    value={analytics.funnel.clicks}
                    sub={`${analytics.funnel.uniqueClicks} unique`}
                  />{" "}
                  <Stat
                    label="Referrals"
                    value={analytics.funnel.referrals}
                    sub={`${analytics.funnel.clickToReferralRate}% click-to-ref`}
                  />{" "}
                  <Stat
                    label="Converted"
                    value={analytics.funnel.converted}
                    sub={`${analytics.funnel.conversionRate}% rate`}
                  />{" "}
                  <Stat
                    label="Lost"
                    value={analytics.funnel.lost}
                  />{" "}
                  <Stat
                    label="Pending"
                    value={analytics.funnel.pending}
                  />{" "}
                </div>{" "}
              </div>
              {/* Financial */}
              <div
                style={{
                  background: D.card,
                  borderRadius: 14,
                  padding: 20,
                  border: `1px solid ${D.border}`,
                }}
              >
                {" "}
                <div
                  style={{
                    fontSize: 16,
                    fontWeight: 500,
                    color: D.heading,
                    marginBottom: 14,
                  }}
                >
                  Financial / ROI
                </div>{" "}
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                  {" "}
                  <Stat
                    label="Rewards Issued"
                    value={fd(analytics.financial.totalRewardsDollars)}
                  />{" "}
                  <Stat
                    label="Paid Out"
                    value={fc(analytics.financial.totalPaidOutCents)}
                  />{" "}
                  <Stat
                    label="Monthly Value"
                    value={fd(analytics.financial.totalMonthlyValue)}
                    sub="from converted refs"
                  />{" "}
                  <Stat
                    label="Est. Annual Rev"
                    value={fd(analytics.financial.estimatedAnnualRevenue)}
                  />{" "}
                  <Stat
                    label="ROI"
                    value={`${analytics.financial.roi}%`}
                  />{" "}
                </div>{" "}
              </div>
              {/* Top promoters bar chart */}
              <div
                style={{
                  background: D.card,
                  borderRadius: 14,
                  padding: 20,
                  border: `1px solid ${D.border}`,
                }}
              >
                {" "}
                <div
                  style={{
                    fontSize: 16,
                    fontWeight: 500,
                    color: D.heading,
                    marginBottom: 14,
                  }}
                >
                  Top Promoters
                </div>
                {analytics.topPromoters.length === 0 ? (
                  <div style={{ color: D.muted, fontSize: 14 }}>
                    No conversions yet
                  </div>
                ) : (
                  analytics.topPromoters.map((p, i) => {
                    const maxConv = analytics.topPromoters[0].conversions || 1;
                    const pct = Math.round((p.conversions / maxConv) * 100);
                    return (
                      <div key={p.id} style={{ marginBottom: 8 }}>
                        {" "}
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            marginBottom: 2,
                          }}
                        >
                          {" "}
                          <span style={{ fontSize: 14, color: D.text }}>
                            {i + 1}. {p.name}{" "}
                            <MilestoneBadge level={p.milestone || "none"} />
                          </span>{" "}
                          <span
                            style={{
                              fontFamily: MONO,
                              fontSize: 14,
                              color: D.green,
                            }}
                          >
                            {p.conversions} conv / {fc(p.earned)}
                          </span>{" "}
                        </div>{" "}
                        <div
                          style={{
                            background: D.bg,
                            borderRadius: 4,
                            height: 8,
                          }}
                        >
                          {" "}
                          <div
                            style={{
                              width: `${pct}%`,
                              height: "100%",
                              borderRadius: 4,
                              background: D.heading,
                            }}
                          />{" "}
                        </div>{" "}
                      </div>
                    );
                  })
                )}
              </div>{" "}
            </>
          )}
        </div>
      )}
      {/* CONVERT MODAL */}
      {convertModal && createPortal(
        <div
          className="ui-dialog"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.7)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 999,
              }}
          onClick={closeConvert}
        >
          {" "}
          <div
            ref={convertDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={convertTitleId}
            style={{
              background: D.card,
              borderRadius: 14,
              padding: 28,
              width: 420,
              border: `1px solid ${D.border}`,
              ...(isMobile
                ? {
                    width: "100%",
                    maxWidth: "none",
                    height: "100%",
                    maxHeight: "none",
                    borderRadius: 0,
                    boxSizing: "border-box",
                    overflowY: "auto",
                    paddingTop: "calc(28px + env(safe-area-inset-top, 0px))",
                    paddingBottom: "calc(28px + env(safe-area-inset-bottom, 0px))",
                    paddingLeft: "calc(28px + env(safe-area-inset-left, 0px))",
                    paddingRight: "calc(28px + env(safe-area-inset-right, 0px))",
                  }
                : {}),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {" "}
            <div
              id={convertTitleId}
              style={{
                fontSize: 18,
                fontWeight: 500,
                color: D.heading,
                marginBottom: 16,
              }}
            >
              Convert Referral
            </div>{" "}
            <div style={{ fontSize: 14, color: D.muted, marginBottom: 16 }}>
              Converting: {convertModal.name}
            </div>{" "}
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {" "}
              <div>
                {" "}
                <ReferralSearch
                  id="ref-convert-customer"
                  aria-label="Customer Search"
                  autoFocus
                  value={custSearch}
                  onChange={(e) => searchCustomers(e.target.value)}
                />
                {custResults.length > 0 && (
                  <div
                    style={{
                      background: D.bg,
                      border: `1px solid ${D.border}`,
                      borderRadius: 8,
                      marginTop: 4,
                      maxHeight: 150,
                      overflow: "auto",
                    }}
                  >
                    {custResults.map((c) => (
                      <button
                        type="button"
                        key={c.id}
                        onClick={() => {
                          custReq.current += 1;
                          setConvertModal((m) => ({ ...m, customerId: c.id }));
                          setCustSearch(customerDisplayName(c));
                          setCustResults([]);
                          setConvertError("");
                          // The pressed result unmounts; keep focus in the form.
                          tierSelectRef.current?.focus();
                        }}
                        style={resultBtnSt(isMobile, "8px 12px")}
                      >
                        {customerDisplayName(c)}{" "}
                        <span style={{ color: D.muted }}>({c.phone})</span>{" "}
                      </button>
                    ))}
                  </div>
                )}
              </div>{" "}
              <div>
                {" "}
                <label
                  htmlFor="ref-convert-tier"
                  style={{ display: "block", fontSize: 14, color: D.muted, marginBottom: 4 }}
                >
                  WaveGuard Tier
                </label>{" "}
                <select
                  id="ref-convert-tier"
                  ref={tierSelectRef}
                  value={convertModal.tier}
                  onChange={(e) =>
                    setConvertModal((m) => ({ ...m, tier: e.target.value }))
                  }
                  style={{ ...inputSt, appearance: "auto" }}
                >
                  {" "}
                  <option value="">Select tier...</option>{" "}
                  <option value="Platinum">Platinum</option>{" "}
                  <option value="Gold">Gold</option>{" "}
                  <option value="Silver">Silver</option>{" "}
                  <option value="Bronze">Bronze</option>{" "}
                  <option value="One-Time">One-Time</option>{" "}
                </select>{" "}
              </div>{" "}
              <div>
                {" "}
                <label
                  htmlFor="ref-convert-value"
                  style={{ display: "block", fontSize: 14, color: D.muted, marginBottom: 4 }}
                >
                  Monthly Value ($)
                </label>{" "}
                <input
                  id="ref-convert-value"
                  type="number"
                  placeholder="e.g. 79"
                  value={convertModal.monthlyValue}
                  onChange={(e) =>
                    setConvertModal((m) => ({
                      ...m,
                      monthlyValue: e.target.value,
                    }))
                  }
                  style={inputSt}
                />{" "}
              </div>{" "}
              {convertError && (
                <div role="alert" style={errorSt}>
                  {convertError}
                </div>
              )}
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                {" "}
                <button
                  onClick={handleConvert}
                  disabled={convertPending}
                  style={{
                    ...btnPrimary,
                    flex: 1,
                    ...touch(isMobile),
                    ...(convertPending ? { opacity: 0.6, cursor: "default" } : {}),
                  }}
                >
                  {convertPending ? "Converting..." : "Convert"}
                </button>{" "}
                <button
                  onClick={closeConvert}
                  disabled={convertPending}
                  style={{ ...btnQuiet, ...touch(isMobile) }}
                >
                  Cancel
                </button>{" "}
              </div>{" "}
            </div>{" "}
          </div>{" "}
        </div>,
        document.body,
      )}
      {/* ENROLL MODAL */}
      {enrollModal && createPortal(
        <div
          className="ui-dialog"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.7)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 999,
              }}
          onClick={closeEnroll}
        >
          {" "}
          <div
            ref={enrollDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={enrollTitleId}
            style={{
              background: D.card,
              borderRadius: 14,
              padding: 28,
              width: 400,
              border: `1px solid ${D.border}`,
              ...(isMobile
                ? {
                    width: "100%",
                    maxWidth: "none",
                    height: "100%",
                    maxHeight: "none",
                    borderRadius: 0,
                    boxSizing: "border-box",
                    overflowY: "auto",
                    paddingTop: "calc(28px + env(safe-area-inset-top, 0px))",
                    paddingBottom: "calc(28px + env(safe-area-inset-bottom, 0px))",
                    paddingLeft: "calc(28px + env(safe-area-inset-left, 0px))",
                    paddingRight: "calc(28px + env(safe-area-inset-right, 0px))",
                  }
                : {}),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {" "}
            <div
              id={enrollTitleId}
              style={{
                fontSize: 18,
                fontWeight: 500,
                color: D.heading,
                marginBottom: 16,
              }}
            >
              Enroll Customer as Promoter
            </div>{" "}
            <ReferralSearch
              aria-label="Search customers to enroll"
              autoFocus
              value={custSearch}
              onChange={(e) => searchCustomers(e.target.value)}
              className="mb-2"
            />
            {custResults.length > 0 && (
              <div
                style={{
                  background: D.bg,
                  border: `1px solid ${D.border}`,
                  borderRadius: 8,
                  maxHeight: 200,
                  overflow: "auto",
                }}
              >
                {custResults.map((c) => (
                  <button
                    type="button"
                    key={c.id}
                    onClick={() => handleEnroll(c.id)}
                    disabled={enrollPending}
                    style={{
                      ...resultBtnSt(isMobile, "10px 14px"),
                      ...(enrollPending ? { opacity: 0.6, cursor: "default" } : {}),
                    }}
                  >
                    {customerDisplayName(c)}{" "}
                    <span style={{ color: D.muted }}>({c.phone})</span>{" "}
                  </button>
                ))}
              </div>
            )}
            {enrollPending && (
              <div role="status" style={{ fontSize: 14, color: D.muted, marginTop: 8 }}>
                Enrolling...
              </div>
            )}
            {enrollError && (
              <div role="alert" style={errorSt}>
                {enrollError}
              </div>
            )}
            <button
              onClick={closeEnroll}
              disabled={enrollPending}
              style={{ ...btnQuiet, marginTop: 12, width: "100%", ...touch(isMobile) }}
            >
              Cancel
            </button>{" "}
          </div>{" "}
        </div>,
        document.body,
      )}
    </div>
  );
}
