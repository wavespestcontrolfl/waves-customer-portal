// admin-ui-standard: v1
// Links > Agent: the counts, the queue and the finished profiles.
import { Badge, Button, Table, TBody, TD, TH, THead, TR } from "../../../components/ui";
import { HoldUntilFresh } from "../../../hooks/usePhoneListReturn";
import { linkWord } from "./linkWords";
import { SeoPanel, SeoRows, SeoTiles } from "./SeoParts";
import { SeoReadState } from "./seoRequests";

// A count of nothing is left out. A success rate of 0% stays once something has failed.
export function AgentTiles({ stats }) {
  if (!stats?.total) return null;
  const { total, pending, completed, verified, failed, successRate } = stats;
  return (
    <SeoTiles
      tiles={[
        { label: "Total queued", value: total },
        { label: "Pending", value: pending || null },
        { label: "Completed", value: completed || null },
        { label: "Verified", value: verified || null },
        (successRate || failed) && { label: "Success rate", value: `${successRate || 0}%` },
      ]}
    />
  );
}

const CAN_RETRY = ["failed", "skipped"];
const CAN_SKIP = ["pending", "failed"];

function QueueRow({ item, onRetry, onSkip }) {
  return (
    <TR>
      <TD className="font-medium"><a href={item.url} target="_blank" rel="noopener noreferrer" className="text-zinc-900 no-underline">{item.domain}</a></TD>
      <TD data-label="Source" className="text-ink-secondary">{linkWord(item.source)}</TD>
      <TD data-label="Status">
        <Badge tone={item.status === "failed" ? "alert" : "neutral"}>{linkWord(item.status)}</Badge>
        {item.error_message && <div className="mt-0.5 text-alert-fg">{item.error_message.substring(0, 60)}</div>}
      </TD>
      <TD align="right">
        {CAN_RETRY.includes(item.status) && <Button onClick={() => onRetry(item.id)} className="mr-1">Retry</Button>}
        {CAN_SKIP.includes(item.status) && <Button onClick={() => onSkip(item.id)} variant="ghost">Skip</Button>}
      </TD>
    </TR>
  );
}

// An empty queue is left out only once the server has said it is empty: `held` is a list it has not answered for yet.
export function AgentQueue({ queue, read, held, ...actions }) {
  if (read.data && !held && queue.length === 0) return null;
  return (
    <SeoPanel title={queue.length > 0 ? `Queue (${queue.length})` : "Queue"}>
      <HoldUntilFresh held={held}>
        {!read.data && <SeoReadState read={read} what="Queue" />}
        {/* Both directions are named so the scroll-shadow rule in index.css finds this wrapper. */}
        <div className="max-h-[400px] overflow-x-auto overflow-y-auto">
          {queue.length > 0 && (
            <Table layout="records" aria-label="Queue">
              <THead>
                <TR>
                  <TH>Domain</TH>
                  <TH>Source</TH>
                  <TH>Status</TH>
                  <TH align="right">Actions</TH>
                </TR>
              </THead>
              <TBody>{queue.map((item) => <QueueRow key={item.id} item={item} {...actions} />)}</TBody>
            </Table>
          )}
        </div>
      </HoldUntilFresh>
    </SeoPanel>
  );
}

export function AgentProfiles({ profiles }) {
  if (profiles.length === 0) return null;
  return (
    <SeoPanel title={`Completed profiles (${profiles.length})`}>
      <div className="max-h-[300px] overflow-y-auto">
        <SeoRows>
          {profiles.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <div className="truncate text-zinc-900">{p.domain || p.site_url}</div>
                {p.profile_url && <a href={p.profile_url} target="_blank" rel="noopener noreferrer" className="text-zinc-900 no-underline">View profile</a>}
              </div>
              <Badge tone={p.queue_status === "verified" ? "strong" : "neutral"}>{p.queue_status === "verified" ? "Verified" : "Unverified"}</Badge>
            </li>
          ))}
        </SeoRows>
      </div>
    </SeoPanel>
  );
}
