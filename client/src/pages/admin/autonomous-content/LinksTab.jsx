// admin-ui-standard: v1
import { CardBody, cn } from "../../../components/ui";
import {
  codeWords,
  DecisionButtons,
  Tag,
  linkTagTone,
  Facts,
  ReviewNote,
  reasonText,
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
      <ReviewNote value={linkReviewNote} onChange={setLinkReviewNote} />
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

const checked = (label, value) => (value == null || value === "" ? "" : `${label} ${value}`);
const joined = (...parts) => parts.filter(Boolean).join(" · ");

// Only the checks that have run; no section when none has.
function LinkValidation({ link }) {
  const rows = [
    ["Target", joined(checked("HTTP", link.target_http_status), checked("indexable", yesNo(link.target_indexable)), checked("canonical", yesNo(link.target_canonical_matches)))],
    ["Source", joined(checked("HTTP", link.source_http_status), checked("indexable", yesNo(link.source_indexable)), checked("canonical", yesNo(link.source_canonical_matches)))],
    ["Links", joined(checked("source", link.source_existing_internal_links_count), checked("target inlinks", link.target_existing_inlinks_count))],
  ];
  return rows.some(([, value]) => value) && <Section title="Validation"><Facts rows={rows} /></Section>;
}

function LinkRow({ item, active, openLink }) {
  return (
    <RowCard active={active} onClick={() => openLink(item.id)}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-14 font-medium text-ink-primary">{item.anchor_text || "Untitled link"}</div>
          <div className="mt-0.5 truncate text-14 text-ink-secondary">
            {joined(item.anchor_type, scorePercent(item.topical_relevance_score))}
          </div>
        </div>
        <Tag tone={linkTagTone(item.status)} className="shrink-0">{codeWords(item.status)}</Tag>
      </div>
      <div className="mt-2 grid grid-cols-1 gap-0.5 text-14 text-ink-secondary">
        {item.target_url && <div className="truncate">→ {item.target_url}</div>}
        <div className="flex items-center gap-2">
          <span className="truncate">{item.source_url || item.source_file}</span>
          <span className="ml-auto shrink-0">{formatDate(item.updated_at || item.planned_at)}</span>
        </div>
      </div>
    </RowCard>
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
          <Tag tone={linkTagTone(selectedLink.status)}>{codeWords(selectedLink.status)}</Tag>
          {selectedLink.anchor_type && <Tag>{selectedLink.anchor_type}</Tag>}
          {selectedLink.topic_cluster && <Tag>{selectedLink.topic_cluster}</Tag>}
        </div>
      </div>

      <Facts
        rows={[
          ["Source", selectedLink.source_url || selectedLink.source_file],
          ["Target", selectedLink.target_url],
          ["Source file", selectedLink.source_file],
          ["Target file", selectedLink.target_file],
          ["Reason", reasonText(selectedLink.failure_reason || selectedLink.skip_reason || selectedLink.dismissed_reason)],
          ["Verified", formatDate(selectedLink.verified_at)],
        ]}
      />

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

      <LinkValidation link={selectedLink} />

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
                <LinkRow key={item.id} item={item} active={item.id === selectedLinkId} openLink={openLink} />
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
