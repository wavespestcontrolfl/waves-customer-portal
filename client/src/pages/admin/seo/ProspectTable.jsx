// admin-ui-standard: v1
// Links > Outreach: the counts above the list, and one row per prospect.
import { Badge, Button, Table, TBody, TD, TH, THead, TR } from "../../../components/ui";
import { linkWord } from "./linkWords";
import { CELL, SeoTiles } from "./SeoParts";

// Link types whose prospects can be drafted and sent as one-to-one email.
const OUTREACH_TYPES = ["editorial", "resource", "guest_post", "haro"];
const STAGE_TONE = { lost: "alert", rejected: "alert", awaiting_owner: "warn" };
const INDEXED = { indexed: "Yes", not_indexed: "No", crawled_not_indexed: "Crawled only", not_checked: null };
const indexed = (code) => (code in INDEXED ? INDEXED[code] : linkWord(code));
const FOLLOW = { true: "Yes", false: "No" };

// A count of nothing is left out. The rate is measured once a link is live, so 0% then is a finding, not a blank.
export function ProspectTiles({ stats }) {
  if (!stats) return null;
  const stage = (status) => stats.byStatus?.[status] || null;
  return (
    <SeoTiles
      tiles={[
        { label: "Prospects", value: stats.total },
        { label: "Placed", value: stage("placed") },
        { label: "Live", value: stage("live") },
        { label: "Indexed", value: stage("indexed") },
        { label: "Lost", value: stage("lost"), tone: "text-alert-fg" },
        (stage("live") || stage("indexed")) && { label: "Indexing rate", value: `${stats.indexingRate || 0}%` },
      ]}
    />
  );
}

function ProspectActions({ p, busy, onDraft, onRecheck }) {
  return (
    <>
      {p.status === "prospect" && OUTREACH_TYPES.includes(p.link_type) && (
        <Button onClick={() => onDraft(p)} className="mr-1.5">{p.outreach_status === "drafted" ? "Edit" : "Draft"}</Button>
      )}
      {p.live_url && <Button onClick={() => onRecheck(p.id)} disabled={busy}>Recheck</Button>}
    </>
  );
}

function ProspectRow({ p, ...actions }) {
  return (
    <TR>
      <TD className="max-w-[200px] truncate font-medium">
        {p.live_url ? <a href={p.live_url} target="_blank" rel="noreferrer" className="text-zinc-900">{p.target_domain}</a> : p.target_domain}
      </TD>
      <TD data-label="Our page" className={`max-w-[180px] truncate text-ink-secondary ${CELL}`}>{(p.target_page || "").replace(/^https?:\/\/[^/]+/, "")}</TD>
      <TD data-label="Anchor" className={CELL}>
        {p.anchor_text || (p.anchor_planned && <span className="text-ink-secondary">{p.anchor_planned}</span>)}
      </TD>
      <TD data-label="Type" className={`text-ink-secondary ${CELL}`}>{linkWord(p.link_type)}</TD>
      <TD data-label="Follow" className={CELL}>{FOLLOW[p.is_dofollow]}</TD>
      <TD data-label="Indexed" className={CELL}>{indexed(p.indexing_status)}</TD>
      <TD data-label="Status"><Badge tone={STAGE_TONE[p.status]}>{linkWord(p.status)}</Badge></TD>
      <TD data-label="DR" align="right" className={`u-nums ${CELL}`}>{p.domain_rating}</TD>
      <TD className={`whitespace-nowrap ${CELL}`}><ProspectActions p={p} {...actions} /></TD>
    </TR>
  );
}

export function ProspectTable({ rows, ...actions }) {
  return (
    <div className="overflow-x-auto">
      <Table layout="records" aria-label="Prospects">
        <THead>
          <TR>
            <TH>Target</TH>
            <TH>Our page</TH>
            <TH>Anchor</TH>
            <TH>Type</TH>
            <TH>Follow</TH>
            <TH>Indexed</TH>
            <TH>Status</TH>
            <TH align="right">DR</TH>
            <TH />
          </TR>
        </THead>
        <TBody>{rows.map((p) => <ProspectRow key={p.id} p={p} {...actions} />)}</TBody>
      </Table>
    </div>
  );
}
