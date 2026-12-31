// admin-ui-standard: v1
import { useState, useEffect, useCallback, useRef } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  UiSurface,
  cn,
} from "../../components/ui";
import useVisiblePageRefresh from "../../hooks/useVisiblePageRefresh";
import { handleAdminUnauthorized } from "../../lib/adminAuth";
import { midSentence, requestReason } from "../../lib/requestReason";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function adminFetch(path, options = {}) {
  const sentToken = localStorage.getItem("waves_admin_token");
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${sentToken}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then((r) => {
    if (r.status === 401) {
      handleAdminUnauthorized(sentToken || "");
      throw new Error("Session expired");
    }
    if (!r.ok) throw new Error(requestReason("", r.status, options.method));
    return r.json();
  });
}

const TOOL_HEALTH_WINDOWS = [
  { key: 1, label: "1 hour" },
  { key: 24, label: "24 hours" },
  { key: 24 * 7, label: "7 days" },
];

function statusLabel(status) {
  if (status === "critical") return "Critical";
  if (status === "warning") return "Degraded";
  if (status === "idle") return "Idle";
  return "Healthy";
}

function statusTone(status) {
  if (status === "critical") return "alert";
  if (status === "ok") return "strong";
  return "neutral";
}

// A figure with nothing to say (no calls, a zero, no time yet) comes back as null and is left out.
// The page shows no dash and no zero in its place.
function pct(rate, total) {
  if (rate == null || total === 0) return null;
  return `${Math.round(rate * 100)}%`;
}

const some = (n) => (n > 0 ? n.toLocaleString() : null);
const count = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
// On a phone a table row is a list of labelled lines: a line with no value is left out.
const DROP_EMPTY = "max-[1100px]:empty:!hidden";

function formatRelative(iso) {
  if (!iso) return "";
  // A server clock a little ahead of the browser must not print "-2s ago".
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  if (diff < 60_000) return `${Math.round(diff / 1000)}s ago`;
  if (diff < 3600_000) return `${Math.round(diff / 60_000)}m ago`;
  if (diff < 86400_000) return `${Math.round(diff / 3600_000)}h ago`;
  return `${Math.round(diff / 86400_000)}d ago`;
}

export default function ToolHealthPage() {
  const [data, setData] = useState(null);
  // The window the shown snapshot covers (it can differ from `hours` after a
  // window change whose load failed).
  const [loadedHours, setLoadedHours] = useState(null);
  const [hours, setHours] = useState(24);
  const [err, setErr] = useState(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState({});
  const requestRef = useRef(0);

  const load = useCallback(() => {
    const request = ++requestRef.current;
    setLoading(true);
    return adminFetch(`/admin/tool-health?hours=${hours}`)
      .then((d) => {
        if (request !== requestRef.current) return;
        setData(d);
        setLoadedHours(hours);
        setErr(null);
      })
      .catch((e) => {
        if (request === requestRef.current) setErr(e.message);
      })
      .finally(() => {
        if (request === requestRef.current) setLoading(false);
      });
  }, [hours]);

  useEffect(() => {
    load();
  }, [load]);

  useVisiblePageRefresh(load, { intervalMs: 30_000, enabled: !loading });

  return (
    <UiSurface
      density="comfortable"
      className="ui-tags-plain mx-auto max-w-[1300px] text-ui-body text-ink-primary"
    >
      <AdminCommandHeader
        variant="workspace"
        title="Tool health"
        icon={Activity}
        sections={TOOL_HEALTH_WINDOWS}
        activeKey={hours}
        onSectionChange={setHours}
        navGridClassName="grid-cols-3"
      />

      {err && (
        <ActionFeedback error onRetry={load} className="min-h-20">
          {/* With a snapshot on screen, say which one it is: the header
              already marks the newly picked window. */}
          {data
            ? `Refresh failed: ${midSentence(err)}. Showing ${TOOL_HEALTH_WINDOWS.find((w) => w.key === loadedHours)?.label} from ${formatRelative(data.generatedAt)}.`
            : `Failed to load: ${err}`}
        </ActionFeedback>
      )}
      {!err && (!data || loadedHours !== hours) ? (
        <ActionFeedback className="min-h-20">Loading tool health...</ActionFeedback>
      ) : data ? (
        <ToolHealthContent
          data={data}
          // A failed refresh keeps the last snapshot, marked as not current
          // (health audit HE-04): its status and totals are not live.
          stale={Boolean(err)}
          expanded={expanded}
          setExpanded={setExpanded}
        />
      ) : null}
    </UiSurface>
  );
}

function resolvePdfStatus(pdfRenderer) {
  if (!pdfRenderer) return "idle";
  if (pdfRenderer.status) return pdfRenderer.status;
  const succeeded = pdfRenderer.succeeded || 0;
  const failed = pdfRenderer.terminalFailed || 0;
  if (succeeded + failed === 0) return "idle";
  if (pdfRenderer.successRate != null && pdfRenderer.successRate < 0.95) return "critical";
  if (failed > 0) return "warning";
  return "ok";
}

function PdfRendererCard({ pdfRenderer }) {
  if (!pdfRenderer) return null;
  const pdfStatus = resolvePdfStatus(pdfRenderer);
  return (
    <Card className={pdfStatus === "critical" ? "border-alert-fg" : undefined}>
      <CardHeader className="flex flex-wrap items-start justify-between gap-3 last:border-b-0">
        <CardTitle>PDFs, last hour</CardTitle>
        <Badge tone={statusTone(pdfStatus)} dot>
          {statusLabel(pdfStatus)}
        </Badge>
      </CardHeader>
      <Metrics
        className="grid grid-cols-2 gap-4 md:grid-cols-4"
        items={[
          ["Success rate", pct(pdfRenderer.successRate)],
          ["Succeeded", some(pdfRenderer.succeeded)],
          ["Failed", some(pdfRenderer.terminalFailed), true],
          ["Slowest PDFs (ms)", some(pdfRenderer.p95LatencyMs)],
        ]}
      />
    </Card>
  );
}

function ToolHealthContent({ data, stale, expanded, setExpanded }) {
  const { overallStatus, summary, agents, contexts, pdfRenderer, recentErrors, alerts } = data;
  // A tool's source reads by the name its agent card carries, not by its stored key.
  const sourceNames = Object.fromEntries(agents.map((agent) => [agent.source, agent.label]));

  return (
    <div className="space-y-5 [overflow-wrap:anywhere]">
      <Card className={!stale && overallStatus === "critical" ? "border-alert-fg" : undefined}>
        <CardHeader className="flex flex-wrap items-center justify-between gap-3 last:border-b-0">
          <CardTitle>Overall status</CardTitle>
          {stale ? (
            <Badge tone="neutral" dot>
              Last known: {statusLabel(overallStatus)}
            </Badge>
          ) : (
            <Badge tone={statusTone(overallStatus)} dot>
              {statusLabel(overallStatus)}
            </Badge>
          )}
        </CardHeader>
        <Metrics
          className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5"
          items={[
            ["Total calls", some(summary.total)],
            ["Success rate", pct(1 - summary.errorRate, summary.total)],
            ["Failed", some(summary.failed), true],
            // A tool that is off right now is the first alert below; it is not said again here.
            ["Shut-offs", some(summary.circuitOpenCount), true],
            ["Avg duration (ms)", some(summary.avgDurationMs)],
          ]}
        />
      </Card>

      {/* What is wrong comes right after the status that says something is. */}
      {alerts.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Active alerts</CardTitle>
          </CardHeader>
          <CardBody className="space-y-3">
            {alerts.map((alert, index) => (
              <div
                key={index}
                className={cn(
                  "rounded-md border-hairline p-4",
                  alert.severity === "critical"
                    ? "border-alert-fg bg-alert-bg"
                    : "border-zinc-300 bg-zinc-50",
                )}
              >
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <p className="font-medium text-zinc-900">{alert.title}</p>
                  <Badge tone={alert.severity === "critical" ? "alert" : "neutral"}>
                    {alert.severity === "critical" ? "Critical" : "Warning"}
                  </Badge>
                </div>
                <p className="text-ui-body text-ink-secondary">{alert.detail}</p>
              </div>
            ))}
          </CardBody>
        </Card>
      )}

      <PdfRendererCard pdfRenderer={pdfRenderer} />

      <section aria-labelledby="agent-health-heading">
        <h2 id="agent-health-heading" className="mb-3 text-18 leading-[1.35] font-medium text-zinc-900">
          Agent health
        </h2>
        <div className="grid items-start gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {agents.map((agent) => (
            <Card key={agent.source} className={agent.status === "critical" ? "border-alert-fg" : undefined}>
              <CardHeader className="flex flex-wrap items-center justify-between gap-2 last:border-b-0">
                <CardTitle>{agent.label}</CardTitle>
                <Badge tone={statusTone(agent.status)} dot>
                  {statusLabel(agent.status)}
                </Badge>
              </CardHeader>
              <Metrics
                className="grid grid-cols-3 gap-3"
                items={[
                  ["Calls", some(agent.total)],
                  ["Failed", some(agent.failed), true],
                  ["Avg (ms)", some(agent.avgDurationMs)],
                ]}
              >
                <p className="mt-3 text-ui-caption text-ink-secondary">
                  Last call {formatRelative(agent.lastCallAt)}
                </p>
              </Metrics>
            </Card>
          ))}
        </div>
      </section>

      <section aria-labelledby="contexts-heading">
        <h2 id="contexts-heading" className="mb-3 text-18 leading-[1.35] font-medium text-zinc-900">
          Tools by context
        </h2>
        <div className="space-y-3">
          {contexts.map((context, index) => (
            <ContextCard
              key={context.context}
              context={context}
              sourceNames={sourceNames}
              panelId={`tool-context-${index}`}
              isOpen={expanded[context.context] !== undefined ? expanded[context.context] : context.failed > 0}
              onToggle={() =>
                setExpanded((current) => ({
                  ...current,
                  [context.context]: !(current[context.context] !== undefined
                    ? current[context.context]
                    : context.failed > 0),
                }))
              }
            />
          ))}
        </div>
      </section>

      <section aria-labelledby="recent-errors-heading">
        <div className="mb-3 flex items-center gap-2">
          <h2 id="recent-errors-heading" className="text-18 leading-[1.35] font-medium text-zinc-900">
            Recent errors
          </h2>
          {/* The route sends the latest 30 failures; summary.failed counts them all. */}
          {recentErrors.length > 0 && (
            <Badge tone="neutral">
              {summary.failed > recentErrors.length
                ? `Latest ${recentErrors.length} of ${summary.failed.toLocaleString()}`
                : recentErrors.length}
            </Badge>
          )}
        </div>
        {recentErrors.length > 0 && (
          <Card>
            <div className="divide-y divide-zinc-200">
              {recentErrors.map((error) => (
                <RecentErrorRow key={error.id} err={error} sourceNames={sourceNames} />
              ))}
            </div>
          </Card>
        )}
      </section>

      {/* A failed refresh is said once, in the red line at the top, with which view is on screen and how old it is. */}
      {!stale && (
        <p className="pb-5 text-center text-ui-caption text-ink-secondary">
          Updated {formatRelative(data.generatedAt)}
        </p>
      )}
    </div>
  );
}

// items: [label, value, alert]. A value of null is left out; with none left the card is its title and status alone.
function Metrics({ items, className, children }) {
  const shown = items.filter(([, value]) => value != null);
  if (shown.length === 0) return null;
  return (
    <CardBody>
      <dl className={className}>
        {shown.map(([label, value, alert]) => (
          <div key={label}>
            <dt className="text-ui-caption text-ink-secondary">{label}</dt>
            <dd className={cn("mt-1 text-22 leading-[1.3] font-medium u-nums", alert && "text-alert-fg")}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {children}
    </CardBody>
  );
}

function ContextCard({ context, sourceNames, panelId, isOpen, onToggle }) {
  const status = context.failed > 0
    ? context.errorRate >= 0.2 ? "critical" : "warning"
    : "ok";
  const ExpandIcon = isOpen ? ChevronDown : ChevronRight;

  return (
    <Card className={status === "critical" ? "border-alert-fg" : undefined}>
      <CardHeader className="p-0">
        <Button
          variant="ghost"
          aria-expanded={isOpen}
          aria-controls={panelId}
          onClick={onToggle}
          className="h-auto min-h-14 w-full justify-start rounded-none px-4 py-3 text-left"
        >
          <ExpandIcon size={18} strokeWidth={1.8} aria-hidden className="shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block text-ui-body font-medium text-zinc-900">
              {context.context}
            </span>
            <span className="mt-1 block text-ui-caption font-normal text-ink-secondary u-nums">
              {count(context.toolsUsed, "tool")} · {count(context.total, "call")}
              {context.failed > 0 && ` · ${context.failed.toLocaleString()} failed`}
            </span>
          </span>
          <Badge tone={statusTone(status)} dot className="shrink-0">
            {statusLabel(status)}
          </Badge>
        </Button>
      </CardHeader>
      {isOpen && (
        <CardBody id={panelId} className="p-0">
          <Table layout="records" aria-label={`${context.context} tool health`}>
            <THead>
              <TR>
                <TH>Tool</TH>
                <TH>Source</TH>
                <TH>Calls</TH>
                <TH>Failed</TH>
                <TH>Error rate</TH>
                <TH>Avg (ms)</TH>
              </TR>
            </THead>
            <TBody>
              {context.tools
                .slice()
                .sort((a, b) => b.failed - a.failed || b.total - a.total)
                .map((tool) => (
                  <TR key={`${tool.toolName}-${tool.source}`}>
                    <TD data-label="Tool" className="font-medium">{tool.toolName}</TD>
                    <TD data-label="Source" className="text-ink-secondary">{sourceNames[tool.source] || tool.source}</TD>
                    <TD data-label="Calls" nums>{tool.total.toLocaleString()}</TD>
                    <TD data-label="Failed" nums className={cn("text-alert-fg", DROP_EMPTY)}>{some(tool.failed)}</TD>
                    <TD data-label="Error rate" nums className={DROP_EMPTY}>
                      {tool.failed > 0 ? pct(tool.errorRate, tool.total) : null}
                    </TD>
                    <TD data-label="Avg (ms)" nums className={DROP_EMPTY}>{some(tool.avgDurationMs)}</TD>
                  </TR>
                ))}
            </TBody>
          </Table>
        </CardBody>
      )}
    </Card>
  );
}

function RecentErrorRow({ err, sourceNames }) {
  const [open, setOpen] = useState(false);
  const msg = err.errorMessage || "";
  const canExpand = msg.length > 120 || msg.includes("\n");
  const content = (
    <>
      <span className="text-ui-caption text-ink-secondary u-nums">
        {formatRelative(err.at)}
      </span>
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 font-medium text-zinc-900">{err.toolName}</span>
          {err.circuitOpen && (
            <Badge tone="alert" className="shrink-0">
              Shut off
            </Badge>
          )}
        </span>
        <span className="block text-ui-caption text-ink-secondary">
          {err.context || sourceNames[err.source] || err.source}
        </span>
      </span>
      <span
        className={cn(
          "min-w-0 whitespace-pre-wrap text-ui-body text-zinc-700",
          canExpand && !open && "max-h-11 overflow-hidden",
        )}
      >
        {msg}
      </span>
    </>
  );
  const rowClassName = "grid w-full grid-cols-1 gap-2 px-4 py-3 text-left min-[720px]:grid-cols-[80px_170px_minmax(0,1fr)] min-[720px]:gap-3";

  if (!canExpand) return <div className={rowClassName}>{content}</div>;

  return (
    <Button
      variant="ghost"
      aria-expanded={open}
      onClick={() => setOpen((current) => !current)}
      className={cn(rowClassName, "h-auto min-h-11 items-start justify-start rounded-none")}
    >
      {content}
    </Button>
  );
}
