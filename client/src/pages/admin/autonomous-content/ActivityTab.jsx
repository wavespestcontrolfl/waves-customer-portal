// admin-ui-standard: v1
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { ActionFeedback, Button, Card, Field, Select, cn, CardBody } from "../../../components/ui";
import {
  codeWords,
  checkWords,
  Section,
  formatDate,
  formatDay,
  DecisionButtons,
  gateTag,
  Tag,
  ACTIVITY_STATUSES,
  isNamedCompetitor,
  Facts,
  ReviewNote,
  reasonText,
  ExternalAnchor,
  RowCard,
  Empty,
  Panel,
  PanelHeader,
} from "./shared";

function PipelineStatus({ selected }) {
  const remediation = selected?.run?.remediation;
  return (
    (selected.run?.poll_pending_reason || remediation) && (
      <Section
        icon={selected.run?.poll_pending_reason || remediation?.status === "parked" ? AlertTriangle : CheckCircle2}
        ok={!selected.run?.poll_pending_reason && remediation?.status !== "parked"}
        title="Pipeline status"
      >
        <div className="grid gap-1 text-14 text-ink-secondary">
          {selected.run?.poll_pending_reason && (
            <div>
              Auto-merge waiting on{" "}
              <span className="font-medium text-ink-primary">{selected.run.poll_pending_reason}</span>
              {selected.run.poll_pending_since ? ` since ${formatDate(selected.run.poll_pending_since)}` : ""}
            </div>
          )}
          {remediation && (
            <div>
              Codex remediation: <span className="font-medium text-ink-primary">{remediation.status}</span>
              {Number.isFinite(remediation.rounds) ? ` · ${remediation.rounds} round(s)` : ""}
            </div>
          )}
          {remediation?.park_reason && <div className="text-alert-fg">Parked: {remediation.park_reason}</div>}
        </div>
      </Section>
    )
  );
}

// Two blog states a person decides, both Dismiss only: a may-have-published
// hold (an interrupted approval, after GitHub has been checked), and a run
// that never published (review_actions.never_published). Every other blog
// row stays engine-managed.
export function blogHoldDismissable(selected) {
  return selected?.action_type === "new_supporting_blog"
    && selected?.status === "pending_review"
    && !!selected?.review_actions?.can_dismiss;
}

function ContentDecisions({ selected, view, reviewNote, setReviewNote, loading, actionPending, decisionError, submitDecision }) {
  const reviewActions = selected?.review_actions || {};
  const refusal = decisionError && <ActionFeedback error>{decisionError}</ActionFeedback>;
  if (blogHoldDismissable(selected)) {
    return (
      <div className="flex flex-col gap-3 border-t border-zinc-200 pt-4">
        {reviewActions.never_published ? (
          <p className="m-0 text-14 text-ink-secondary">Never published.</p>
        ) : (
          <p className="m-0 text-14 text-alert-fg">
            This may already be on GitHub. Check for an open PR or a live post before you dismiss.
          </p>
        )}
        <ReviewNote value={reviewNote} onChange={setReviewNote} />
        <DecisionButtons
          actions={[{ decision: "dismiss", label: "Dismiss", quiet: true }]}
          allowed={reviewActions}
          pending={actionPending}
          disabled={loading}
          onDecision={submitDecision}
        />
        {refusal}
      </div>
    );
  }
  return (
    view === "review" &&
    selected.action_type !== "new_supporting_blog" &&
    selected.status === "pending_review" && (
      <div className="flex flex-col gap-3 border-t border-zinc-200 pt-4">
        <ReviewNote value={reviewNote} onChange={setReviewNote} />
        <DecisionButtons
          actions={[
            { decision: "requeue", label: "Requeue" },
            ...[
              { decision: "approve_trust_build", label: "Approve" },
              { decision: "approve_named_competitor", label: "Approve & publish" },
            ].filter(({ decision }) => reviewActions[`can_${decision}`]),
            { decision: "dismiss", label: "Dismiss", quiet: true },
          ]}
          allowed={reviewActions}
          pending={actionPending}
          disabled={loading}
          onDecision={submitDecision}
        />
        {refusal}
      </div>
    )
  );
}

const listed = (codes) => (codes || []).map(checkWords).join(", ");

function uniquenessResult(gate) {
  if (!gate.uniqueness_failures?.length && gate.uniqueness_ok === false) return "failed";
  return listed(gate.uniqueness_failures);
}

// A check that passed, or found nothing, is left out.
function GateLine({ label, value, failed = true }) {
  return value ? <div className={failed ? "text-alert-fg" : undefined}>{label}: {value}</div> : null;
}

function scoreResult({ quality_score: score, quality_min_score: minimum }) {
  if (score == null) return "not scored";
  return minimum == null ? score : `${score} / ${minimum}`;
}

function Finding({ finding }) {
  return (
    <div className="text-alert-fg">
      <span className="font-medium">{[finding.severity, checkWords(finding.code)].filter(Boolean).join(" ")}</span>: {finding.message}
    </div>
  );
}

function GateSummary({ selected }) {
  const run = selected.run || {};
  const gate = run.gate_summary || {};
  const { tone } = gateTag(gate, run.quality_gate_result);
  // A run that was never checked has no summary to show.
  if (!Object.keys(gate).length && !run.quality_gate_result) return null;
  const comparisonFindings = gate.comparison_ok === false ? (gate.comparison_findings || []).slice(0, 4) : [];
  return (
    <Section
      icon={{ alert: AlertTriangle, green: CheckCircle2 }[tone]}
      ok={{ alert: false, green: true }[tone]}
      title="Gate summary"
    >
      <div className="grid gap-1 text-14 text-ink-secondary">
        <div>Score: <span className="tabular-nums text-ink-primary">{scoreResult(gate)}</span></div>
        <GateLine label="Failed" value={listed(gate.hard_failures)} />
        <GateLine label="Failed, not blocking" value={listed(gate.soft_failures)} failed={false} />
        <GateLine label="Uniqueness" value={uniquenessResult(gate)} />
        <GateLine label="Topic targeting" value={gate.topic_ok === false && "failed"} />
        {(gate.topic_findings || []).map((finding, i) => <Finding key={`topic-${i}`} finding={finding} />)}
        <GateLine label="Comparison" value={gate.comparison_ok === false && "failed"} />
        {comparisonFindings.map((finding, i) => <Finding key={`${finding.code}-${i}`} finding={finding} />)}
      </div>
    </Section>
  );
}

function SeoCompletion({ seoCompletion }) {
  const seoFindings = seoCompletion?.findings || [];
  const recommendedLinks = seoCompletion?.recommended_links || [];
  return (
    seoCompletion?.available && (
      <Section
        icon={seoCompletion.p0 === 0 ? CheckCircle2 : AlertTriangle}
        ok={seoCompletion.p0 === 0}
        title="SEO completion"
      >
        <div className="mb-2.5 flex flex-wrap gap-1.5">
          <Tag tone={seoCompletion.p0 > 0 ? "alert" : "green"}>P0 {seoCompletion.p0}</Tag>
          <Tag>P1 {seoCompletion.p1}</Tag>
          <Tag>P2 {seoCompletion.p2}</Tag>
          <Tag>{seoCompletion.faq_count || 0} FAQs</Tag>
          <Tag>{recommendedLinks.length} links</Tag>
        </div>
        {seoFindings.length > 0 && (
          <div className="mb-2.5 grid gap-1.5">
            {seoFindings.slice(0, 6).map((finding) => (
              <div
                key={`${finding.severity}-${finding.code}`}
                className={cn("text-14 leading-snug", finding.severity === "P0" ? "text-alert-fg" : "text-ink-secondary")}
              >
                <span className="font-medium">
                  {finding.severity} {checkWords(finding.code)}
                </span>
                : {finding.message}
              </div>
            ))}
          </div>
        )}
        {recommendedLinks.length > 0 && (
          <div className="grid gap-1.5">
            <div className="text-14 text-ink-secondary">Recommended links</div>
            {recommendedLinks.slice(0, 6).map((link) => (
              <div key={`${link.reason}-${link.url}`} className="text-14 leading-snug text-ink-secondary">
                <span className="font-medium text-ink-primary">{link.url}</span>
                <br />
                {[link.anchorText && `Anchor: ${link.anchorText}`, link.reason && `Reason: ${link.reason}`].filter(Boolean).join(" · ")}
              </div>
            ))}
          </div>
        )}
      </Section>
    )
  );
}

function ContentDetail({
  detailLoading,
  selected,
  view,
  reviewNote,
  setReviewNote,
  loading,
  actionPending,
  decisionError,
  submitDecision,
}) {
  const run = selected.run || {};
  const draft = selected.draft || {};
  return (
    <CardBody className={cn("flex flex-col gap-4", detailLoading && "opacity-60")}>
      <div>
        <div className="text-16 font-medium leading-snug text-ink-primary">
          {draft.title || selected.target_keyword || "Untitled run"}
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Tag>{ACTIVITY_STATUSES[selected.status] || selected.status}</Tag>
          <Tag>{codeWords(selected.action_type)}</Tag>
          {run.shadow_mode && <Tag>shadow</Tag>}
          {isNamedCompetitor(selected) && <Tag tone="forest">Named competitor</Tag>}
        </div>
      </div>

      <Facts
        rows={[
          ["Target", selected.target_url],
          ["Keyword", selected.target_keyword],
          ["Reason", reasonText(selected.skip_reason)],
          ["Run", view === "content" && run.outcome === "completed_pending_review" ? "Automatic processing" : codeWords(run.outcome)],
        ]}
      />

      {run.astro_pr_url && <ExternalAnchor href={run.astro_pr_url} label="Open PR" />}

      <PipelineStatus selected={selected} />

      <ContentDecisions
        selected={selected}
        view={view}
        reviewNote={reviewNote}
        setReviewNote={setReviewNote}
        loading={loading}
        actionPending={actionPending}
        decisionError={decisionError}
        submitDecision={submitDecision}
      />

      <GateSummary selected={selected} />

      {run.reviewer_notes && (
        <Section title="Run notes">
          <div className="max-h-48 overflow-y-auto whitespace-pre-wrap text-14 leading-relaxed text-ink-secondary">
            {run.reviewer_notes}
          </div>
        </Section>
      )}

      <SeoCompletion seoCompletion={run.seo_completion} />

      {draft.meta_description && (
        <Section title="Meta">
          <div className="text-14 leading-snug text-ink-secondary">{draft.meta_description}</div>
        </Section>
      )}

      {draft.body_preview && (
        <Section title="Draft preview">
          <div className="max-h-96 overflow-y-auto whitespace-pre-wrap rounded-md bg-[var(--surface-page)] p-3 text-14 leading-relaxed text-ink-primary">
            {draft.body || draft.body_preview}
          </div>
        </Section>
      )}
    </CardBody>
  );
}

// The one state worth a word on a row: what the run waits on, or how it
// ended. A completed run says nothing; the rest is in the run it opens.
function rowState(item) {
  if (item.status === "done") return null;
  if (item.status === "pending_review") {
    if (gateTag(item.run?.gate_summary, item.run?.quality_gate_result).tone === "alert") return { text: "Needs fix", alert: true };
    if (isNamedCompetitor(item)) return { text: "Named competitor" };
  }
  return { text: ACTIVITY_STATUSES[item.status] || item.status };
}

function ActivityRow({ item, selectedId, openContent }) {
  const state = rowState(item);
  const day = formatDay(item.updated_at || item.completed_at);
  return (
    <RowCard key={item.id} active={item.id === selectedId} onClick={() => openContent(item.id)}>
      <div className="truncate text-16 font-medium text-ink-primary">
        {item.target_keyword || item.query || item.target_url || "Untitled"}
      </div>
      <div className="u-nums mt-1 flex flex-wrap gap-x-3 text-14 text-ink-secondary">
        {item.city && <span>{item.city}</span>}
        {day && <span>{day}</span>}
        {state && <span className={state.alert ? "font-medium text-alert-fg" : undefined}>{state.text}</span>}
      </div>
    </RowCard>
  );
}

function ActivityPager({ loading, offset, shown, total, setOffset }) {
  const paged = offset > 0 || total > shown;
  return (
    <div className="mt-3 flex items-center justify-between gap-2 text-14 text-ink-secondary">
      {paged && <Button disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</Button>}
      <span className="u-nums">{shown ? offset + 1 : 0}–{shown ? offset + shown : 0} of {total}</span>
      {paged && <Button disabled={loading || offset + shown >= total} onClick={() => setOffset(offset + 50)}>Next</Button>}
    </div>
  );
}

function ActivityList({
  mobileDetailOpen,
  status,
  setStatus,
  setOffset,
  data,
  loading,
  items,
  selectedId,
  openContent,
  offset,
}) {
  return (
    <div className={cn(mobileDetailOpen ? "hidden" : "block", "lg:block")}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <Field label="Status" className="w-full sm:w-64">
          <Select data-swipe-free
            aria-label="Activity status"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setOffset(0);
            }}
          >
            <option value="all">All activity</option>
            {Object.entries(ACTIVITY_STATUSES).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </Select>
        </Field>
      </div>
      {loading ? (
        <Empty>Loading…</Empty>
      ) : data?.unavailable ? (
        <ActionFeedback error>The review queue could not be read.</ActionFeedback>
      ) : items.length === 0 ? (
        <Empty>{status === "all" ? "No activity yet" : "No activity with this status"}</Empty>
      ) : (
        <Card className="divide-y divide-hairline divide-zinc-200 overflow-hidden">
          {items.map((item) => (
            <ActivityRow key={item.id} item={item} selectedId={selectedId} openContent={openContent} />
          ))}
        </Card>
      )}
      <ActivityPager loading={loading} offset={offset} shown={items.length} total={data?.total || 0} setOffset={setOffset} />
    </div>
  );
}

export default function ContentTab({
  data,
  items,
  mobileDetailOpen,
  status,
  setStatus,
  setOffset,
  loading,
  selectedId,
  openContent,
  offset,
  setMobileDetailOpen,
  selected,
  detailLoading,
  view,
  reviewNote,
  setReviewNote,
  actionPending,
  decisionError,
  submitDecision,
}) {
  // With no run to show, a phone goes back to the list.
  const detailOpen = mobileDetailOpen && !!selected;
  return (
    <div className="pt-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:items-start">
        {/* List */}
        <ActivityList
          mobileDetailOpen={detailOpen}
          status={status}
          setStatus={setStatus}
          setOffset={setOffset}
          data={data}
          loading={loading}
          items={items}
          selectedId={selectedId}
          openContent={openContent}
          offset={offset}
        />

        {/* Detail */}
        {selected && (
          <div className={cn(detailOpen ? "block" : "hidden", "lg:block lg:sticky lg:top-4")}>
            <Panel>
              <PanelHeader title="Run detail" onBack={() => setMobileDetailOpen(false)} />
              <ContentDetail
                detailLoading={detailLoading}
                selected={selected}
                view={view}
                reviewNote={reviewNote}
                setReviewNote={setReviewNote}
                loading={loading}
                actionPending={actionPending}
                decisionError={decisionError}
                submitDecision={submitDecision}
              />
            </Panel>
          </div>
        )}
      </div>
    </div>
  );
}

