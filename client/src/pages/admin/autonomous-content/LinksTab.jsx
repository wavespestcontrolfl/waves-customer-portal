import { Textarea, CardBody, cn } from "../../../components/ui";
import {
  codeWords,
  DecisionButtons,
  Tag,
  linkTagTone,
  Field,
  formatDate,
  ExternalAnchor,
  LinkContext,
  Section,
  yesNo,
  KpiRow,
  Kpi,
  ListHeader,
  Empty,
  RowCard,
  scorePercent,
  Panel,
  PanelHeader,
} from "./shared";

function LinkDecisions({ linkReviewNote, setLinkReviewNote, selectedLink, linkActionPending, submitLinkDecision }) {
  return (
    <div className="flex flex-col gap-3 border-t border-zinc-200 pt-4">
      <Textarea
        value={linkReviewNote}
        onChange={(e) => setLinkReviewNote(e.target.value)}
        placeholder="Reviewer note (optional)"
        rows={3}
      />
      <DecisionButtons
        actions={[
          { decision: "requeue", label: "Requeue" },
          { decision: "verify_now", label: "Verify" },
          { decision: "dismiss", label: "Dismiss", quiet: true },
        ]}
        allowed={selectedLink.review_actions || {}}
        pending={linkActionPending}
        onDecision={submitLinkDecision}
      />
    </div>
  );
}

function LinkDetail({
  linkDetailLoading,
  selectedLink,
  linkReviewNote,
  setLinkReviewNote,
  linkActionPending,
  submitLinkDecision,
}) {
  return (
    <CardBody className={cn("flex flex-col gap-4", linkDetailLoading && "opacity-60")}>
      <div>
        <div className="text-16 font-medium leading-snug text-ink-primary">
          {selectedLink.anchor_text || "Untitled link"}
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Tag tone={linkTagTone(selectedLink.status)}>{selectedLink.status}</Tag>
          {selectedLink.anchor_type && <Tag>{selectedLink.anchor_type}</Tag>}
          {selectedLink.topic_cluster && <Tag>{selectedLink.topic_cluster}</Tag>}
        </div>
      </div>

      <div className="grid gap-2">
        <Field label="Source" value={selectedLink.source_url || selectedLink.source_file || "—"} />
        <Field label="Target" value={selectedLink.target_url || "—"} />
        <Field label="Source file" value={selectedLink.source_file || "—"} />
        <Field label="Target file" value={selectedLink.target_file || "—"} />
        <Field
          label="Reason"
          value={selectedLink.failure_reason || selectedLink.skip_reason || selectedLink.dismissed_reason || "—"}
        />
        <Field label="Verified" value={formatDate(selectedLink.verified_at)} />
      </div>

      {selectedLink.astro_pr_url && <ExternalAnchor href={selectedLink.astro_pr_url} label="Open Astro PR" />}

      <LinkDecisions
        linkReviewNote={linkReviewNote}
        setLinkReviewNote={setLinkReviewNote}
        selectedLink={selectedLink}
        linkActionPending={linkActionPending}
        submitLinkDecision={submitLinkDecision}
      />

      <LinkContext title="Before" value={selectedLink.link_context_before || selectedLink.context_snippet} />
      <LinkContext title="After" value={selectedLink.link_context_after} />

      <Section title="Validation">
        <div className="grid gap-1 text-14 text-ink-secondary">
          <div>
            Target: HTTP {selectedLink.target_http_status ?? "—"} · indexable {yesNo(selectedLink.target_indexable)} ·
            canonical {yesNo(selectedLink.target_canonical_matches)}
          </div>
          <div>
            Source: HTTP {selectedLink.source_http_status ?? "—"} · indexable {yesNo(selectedLink.source_indexable)} ·
            canonical {yesNo(selectedLink.source_canonical_matches)}
          </div>
          <div>
            Links: source {selectedLink.source_existing_internal_links_count ?? "—"} · target inlinks{" "}
            {selectedLink.target_existing_inlinks_count ?? "—"}
          </div>
        </div>
      </Section>

      {selectedLink.reviewer_notes && (
        <Section title="Reviewer notes">
          <div className="whitespace-pre-wrap text-14 leading-relaxed text-ink-secondary">{selectedLink.reviewer_notes}</div>
        </Section>
      )}
    </CardBody>
  );
}

export default function LinksTab({
  linkData,
  mobileDetailOpen,
  linkItems,
  linkLoading,
  selectedLinkId,
  openLink,
  setMobileDetailOpen,
  selectedLink,
  linkDetailLoading,
  linkReviewNote,
  setLinkReviewNote,
  linkActionPending,
  submitLinkDecision,
}) {
  const linkCounts = linkData?.counts || {};
  return (
    <div className="pt-4">
      <KpiRow>
        <Kpi
          label="Candidates"
          value={linkCounts.patch_candidate || 0}
        />
        <Kpi label="PR open" value={linkCounts.pr_open || 0} />
        <Kpi label="Merged / deployed" value={(linkCounts.merged || 0) + (linkCounts.deployed || 0)} />
        <Kpi label="Verified" value={linkCounts.verified || 0} />
      </KpiRow>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.85fr)] lg:items-start">
        {/* List */}
        <div className={cn(mobileDetailOpen ? "hidden" : "block", "lg:block")}>
          <ListHeader title="Internal-link tasks" count={linkItems.length} />
          {linkLoading ? (
            <Empty>Loading…</Empty>
          ) : linkItems.length === 0 ? (
            <Empty>No internal-link tasks.</Empty>
          ) : (
            <div className="flex flex-col gap-2.5">
              {linkItems.map((item) => (
                <RowCard key={item.id} active={item.id === selectedLinkId} onClick={() => openLink(item.id)}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-14 font-medium text-ink-primary">{item.anchor_text || "—"}</div>
                      <div className="mt-0.5 truncate text-14 text-ink-secondary">
                        {[item.anchor_type, scorePercent(item.topical_relevance_score)].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    <Tag tone={linkTagTone(item.status)} className="shrink-0">
                      {codeWords(item.status)}
                    </Tag>
                  </div>
                  <div className="mt-2 grid grid-cols-1 gap-0.5 text-14 text-ink-secondary">
                    <div className="truncate">
                      <span className="text-ink-secondary">→</span> {item.target_url || "—"}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="truncate">{item.source_url || item.source_file || "—"}</span>
                      <span className="ml-auto shrink-0 text-ink-secondary">
                        {formatDate(item.updated_at || item.planned_at)}
                      </span>
                    </div>
                  </div>
                </RowCard>
              ))}
            </div>
          )}
        </div>

        {/* Detail */}
        <div className={cn(mobileDetailOpen ? "block" : "hidden", "lg:block lg:sticky lg:top-4")}>
          <Panel>
            <PanelHeader title="Link detail" onBack={() => setMobileDetailOpen(false)} />
            {!selectedLink ? (
              <Empty>Select a task.</Empty>
            ) : (
              <LinkDetail
                linkDetailLoading={linkDetailLoading}
                selectedLink={selectedLink}
                linkReviewNote={linkReviewNote}
                setLinkReviewNote={setLinkReviewNote}
                linkActionPending={linkActionPending}
                submitLinkDecision={submitLinkDecision}
              />
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
