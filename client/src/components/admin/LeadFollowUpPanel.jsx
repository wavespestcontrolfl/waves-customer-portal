// admin-ui-standard: v1
import React, { useCallback, useEffect, useRef, useState } from "react";
import ActionSlider from "./ActionSlider";
import { callViaBridge } from "./CallBridgeLink";
import { ActionFeedback, Badge, Button, Card, CardBody, Checkbox, cn, useConfirmDialog } from "../ui";
import { formatETDate } from "../../lib/timezone";
import { adminFetch } from "../../utils/admin-fetch";

// The owner's order. Win-Back follows on its own because it is sent as one batch.
const LISTS = [
  { key: "hotClicks", title: "Hot Clicks", empty: "No unanswered hot clicks right now." },
  { key: "staleDrafts", title: "Unsent Drafts", empty: "No unsent drafts older than 24 hours." },
  { key: "quietCallers", title: "Quiet Callers", empty: "No quiet callers from the last 2 to 14 days." },
];

const shortDate = (iso) => formatETDate(iso, { month: "short", day: "numeric" });
const emails = (count) => `${count} ${count === 1 ? "email" : "emails"}`;
const rowKey = (item) => `${item.bucket}:${item.leadId}`;

const ROW_DETAIL = {
  hot_click: (item) => `Clicked ${item.ctaKind === "assessment" ? "assessment" : "quote"} · ${shortDate(item.clickedAt)}`,
  stale_draft: (item) => `${item.priced ? `$${item.quotedAmount.toLocaleString("en-US")}` : "Needs pricing"} · ${shortDate(item.draftCreatedAt)}`,
  quiet_caller: (item) => `${item.phoneOnly ? "Phone only · " : ""}${shortDate(item.createdAt)}`,
  winback: (item) => `${item.email} · Lead ${shortDate(item.createdAt)}`,
};

function FollowUpSection({ title, count, children }) {
  return (
    <section aria-label={title} className="grid gap-2">
      <h2 className="m-0 flex items-center gap-2 text-16 font-medium text-[var(--text-primary)]">
        {title}
        <Badge tone="accent">{count}</Badge>
      </h2>
      {children}
    </section>
  );
}

function FollowUpRow({ item, actions, problem, pointed, tick }) {
  const row = useRef(null);
  useEffect(() => { if (pointed) row.current.scrollIntoView?.({ block: "center" }); }, [pointed]);
  return (
    <li ref={row} data-testid={`${item.bucket.replace("_", "-")}-row-${item.leadId}`}>
      <Card className={cn(pointed && "!border-[var(--waves-ocean)]")}>
        <CardBody className="grid gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
          <div className="flex min-w-0 items-start gap-3">
            {tick}
            <div className="min-w-0">
              <div className="text-16 font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]">{item.name}</div>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-14 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                {item.tech2Priority && <Badge tone="accent">Tech #2 Pest</Badge>}
                {item.serviceLabel && <Badge>{item.serviceLabel}</Badge>}
                {item.city && <span>{item.city}</span>}
                <span>{ROW_DETAIL[item.bucket](item)}</span>
              </div>
            </div>
          </div>
          <ActionSlider label={`Actions for ${item.name}`} actions={actions} />
          {problem && <ActionFeedback error className="md:col-span-2">{problem}</ActionFeedback>}
        </CardBody>
      </Card>
    </li>
  );
}

export default function LeadFollowUpPanel({ onMessageLead, openEstimateSend, navigate, onOpenLead, pointedLeadId }) {
  const [queue, setQueue] = useState(null);
  const [loadError, setLoadError] = useState(null);
  // A dismissed row leaves at once, and a slow reload that started earlier cannot bring it back.
  const [dismissed, setDismissed] = useState(() => new Set());
  const [busyKey, setBusyKey] = useState(null);
  const [problem, setProblem] = useState(null); // { key, text }, shown in the row it is about
  const [ticked, setTicked] = useState(() => new Set());
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState(null); // { text, error } of the last Win-Back send
  const [confirm, confirmDialog] = useConfirmDialog();

  const load = useCallback(async (signal) => {
    setLoadError(null);
    try {
      setQueue(await adminFetch("/admin/leads/followup-queue", { signal }));
    } catch (err) {
      if (err.name !== "AbortError") setLoadError(err.message);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  if (!queue) {
    return loadError
      ? <ActionFeedback error onRetry={() => load()}>{loadError}</ActionFeedback>
      : <ActionFeedback>Loading follow-ups…</ActionFeedback>;
  }

  const open = (list) => (queue[list] || []).filter((item) => !dismissed.has(rowKey(item)));

  const dismiss = async (item) => {
    setBusyKey(rowKey(item));
    setProblem(null);
    try {
      await adminFetch("/admin/leads/followup-queue/dismiss", {
        method: "POST",
        body: JSON.stringify({ leadId: item.leadId, bucket: item.bucket, reason: "handled" }),
      });
      setDismissed((now) => new Set(now).add(rowKey(item)));
    } catch (err) {
      setProblem({ key: rowKey(item), text: `Not dismissed: ${err.message}` });
    } finally {
      setBusyKey(null);
    }
  };

  const draftAction = (item) => (item.priced
    ? { key: "send", label: "Send quote", onClick: async () => { if (await openEstimateSend(item.estimateId)) load(); } }
    : { key: "draft", label: "Open draft", onClick: () => navigate(`/admin/pipeline?tab=new&editEstimateId=${encodeURIComponent(item.estimateId)}`) });
  const textLead = (item) => onMessageLead({
    id: item.leadId, customer_id: item.customerId || null, first_name: item.firstName || "", last_name: item.lastName || "",
    phone: item.phone, email: item.email || "",
  }, item.suggestedSms);
  const contactActions = (item) => [
    item.bucket === "stale_draft" && draftAction(item),
    item.phone && { key: "call", label: "Call", onClick: () => callViaBridge(item.phone, item.name, undefined, item.customerId) },
    item.phone && item.bucket !== "stale_draft" && { key: "text", label: "Text", onClick: () => textLead(item) },
  ];

  const rows = (items, actionsFor, tickFor) => (
    <ul className="m-0 grid list-none gap-2 p-0">
      {items.map((item) => (
        <FollowUpRow
          // A lead can have two open hot clicks: each row keeps its own key, and Dismiss clears the lead's rows.
          key={item.hotClickId || rowKey(item)}
          item={item}
          pointed={item.leadId === pointedLeadId}
          problem={problem?.key === rowKey(item) && problem.text}
          tick={tickFor?.(item)}
          actions={[
            ...actionsFor(item),
            { key: "open", label: "Open lead", onClick: () => onOpenLead(item.leadId) },
            { key: "dismiss", label: "Dismiss", quiet: true, "aria-label": `Dismiss ${item.name}`, disabled: busyKey === rowKey(item), onClick: () => dismiss(item) },
          ]}
        />
      ))}
    </ul>
  );

  const winback = open("winback");
  const { winbackTotalPool: pool = 0, winbackWeeklyRemaining, winbackWeeklyUsed } = queue.counts || {};
  const chosen = winback.filter((item) => ticked.has(item.leadId));
  const setTick = (leadId, on) => setTicked((now) => {
    const next = new Set(now);
    if (on) next.add(leadId);
    else next.delete(leadId);
    return next;
  });
  const sendWinback = async () => {
    const label = `Send ${emails(chosen.length)}`;
    if (!(await confirm(`${label} to the leads you selected?`, { confirmLabel: label }))) return;
    setSending(true);
    setOutcome(null);
    try {
      const result = await adminFetch("/admin/leads/followup-queue/winback/approve", {
        method: "POST",
        body: JSON.stringify({ leadIds: chosen.map((item) => item.leadId) }),
      });
      setOutcome({ error: result.failed > 0, text: `Sent: ${result.sent || 0} · Skipped: ${result.skipped || 0} · Failed: ${result.failed || 0}` });
      setTicked(new Set());
      await load();
    } catch (err) {
      setOutcome({ error: true, text: err.message });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="grid gap-6" data-testid="lead-followup-panel">
      {loadError && <ActionFeedback error onRetry={() => load()}>{loadError}</ActionFeedback>}
      {LISTS.map(({ key, title, empty }) => {
        const items = open(key);
        return (
          <FollowUpSection key={key} title={title} count={items.length}>
            {items.length ? rows(items, contactActions) : <ActionFeedback>{empty}</ActionFeedback>}
          </FollowUpSection>
        );
      })}
      <FollowUpSection title="Win-Back" count={pool > winback.length ? `${winback.length} of ${pool}` : winback.length}>
        {outcome && <ActionFeedback error={outcome.error}>{outcome.text}</ActionFeedback>}
        {!queue.winbackGateLive && <ActionFeedback>Sending is switched off.</ActionFeedback>}
        {winback.length > 0 ? (
          <>
            <Checkbox
              label="Select all"
              checked={chosen.length === winback.length}
              onChange={(event) => setTicked(new Set(event.target.checked ? winback.map((item) => item.leadId) : []))}
            />
            <Button className="w-full md:w-auto md:justify-self-start" loading={sending}
              disabled={!queue.winbackGateLive || chosen.length === 0} onClick={sendWinback}>
              {chosen.length ? `Send ${emails(chosen.length)}` : "Send emails"}
            </Button>
            {rows(winback, () => [], (item) => (
              <Checkbox
                aria-label={`Select ${item.name}`}
                className="mt-1"
                checked={ticked.has(item.leadId)}
                onChange={(event) => setTick(item.leadId, event.target.checked)}
              />
            ))}
          </>
        ) : (
          <ActionFeedback>
            {winbackWeeklyRemaining === 0 ? `This week's ${winbackWeeklyUsed} emails are sent.` : "No quiet leads from the last 14 to 90 days."}
          </ActionFeedback>
        )}
      </FollowUpSection>
      {confirmDialog}
    </div>
  );
}
