import { useEffect, useState } from "react";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle, UiSurface } from "../../../components/ui";
import { adminFetch, isForbiddenError } from "../../../utils/admin-fetch";
import { formatDate } from "../knowledge-base/config";

// Linter severities map onto the §3.3 dot tones: high is a genuine alert,
// medium is the filled primary dot, low the neutral one.
const SEVERITY_TONE = { high: "alert", medium: "strong", low: "neutral" };

function scoreBandClass(score) {
  if (typeof score !== "number") return "border-zinc-300 bg-zinc-50 text-zinc-900";
  if (score < 60) return "border-alert-fg bg-alert-bg text-alert-fg";
  if (score < 80) return "border-zinc-900 bg-zinc-50 text-zinc-900";
  return "border-zinc-300 bg-zinc-50 text-zinc-900";
}

function LoadingState({ children }) {
  return (
    <UiSurface className="min-h-40 rounded-md border-hairline border-zinc-200 bg-white p-4">
      <ActionFeedback className="h-full justify-center">{children}</ActionFeedback>
    </UiSurface>
  );
}

// One issue the check found. An issue the server tied to an article opens that article.
function IssueRow({ issue, onOpen }) {
  const body = (
    <>
      <Badge dot tone={SEVERITY_TONE[issue.severity] || "neutral"} className="uppercase tracking-label">
        {issue.severity || "issue"}
      </Badge>
      <span className="min-w-0 flex-1">
        <span className="font-medium text-zinc-900">
          {issue.title || issue.article}
        </span>{" "}
        <span className="text-ink-secondary">— {issue.detail}</span>
      </span>
    </>
  );
  if (!issue.id || !onOpen) {
    return <div className="flex flex-wrap items-start gap-2 rounded-md bg-zinc-50 px-3 py-2 text-ui-body">{body}</div>;
  }
  return (
    <Button
      variant="ghost"
      className="h-auto min-h-11 w-full justify-start whitespace-normal rounded-md bg-zinc-50 px-3 py-2 text-left"
      onClick={() => onOpen(issue)}
    >
      <span className="flex w-full min-w-0 flex-wrap items-start gap-2 text-ui-body">{body}</span>
    </Button>
  );
}

export function HealthCheck({ onOpenArticle }) {
  const [health, setHealth] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [forbidden, setForbidden] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    adminFetch("/admin/knowledge/health")
      .then((data) => {
        if (active) setHealth(data);
      })
      .catch((requestError) => {
        if (!active) return;
        // The endpoint is requireAdmin; a stale cached role can still reach
        // this panel. Spec §5.7: render blank off the 403 — a retry cannot
        // succeed, so offering one would misreport the failure.
        if (isForbiddenError(requestError)) {
          setForbidden(true);
          return;
        }
        setError(requestError?.message || "Could not run the health check.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  if (loading) return <LoadingState>Running health check…</LoadingState>;
  if (forbidden) return null;
  if (error || !health) {
    return (
      <UiSurface>
        <ActionFeedback error onRetry={() => setAttempt((value) => value + 1)}>
          {error || "Could not run the health check."}
        </ActionFeedback>
      </UiSurface>
    );
  }

  const issuesAvailable = Array.isArray(health.issues);
  const issues = issuesAvailable ? health.issues : [];
  const gaps = Array.isArray(health.gaps) ? health.gaps : [];
  const corpora = Array.isArray(health.corpora) ? health.corpora : [];

  return (
    <div className="space-y-4">
      <UiSurface as={Card}>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-4">
            <div
              className={`flex h-16 w-16 items-center justify-center rounded-md border text-22 font-medium u-nums ${scoreBandClass(health.healthScore)}`}
              aria-label={`Wiki health score: ${health.healthScore ?? "unavailable"}`}
            >
              {health.healthScore ?? "—"}
            </div>
            <div>
              <CardTitle className="text-18">Knowledge health & freshness</CardTitle>
              <p className="mt-1 text-ui-caption text-ink-secondary u-nums">
                {health.totalArticles ?? "Unavailable"} written articles • {issuesAvailable ? issues.length : "Unavailable"} issues
                {typeof health.techVisibleCount === "number" ? ` • ${health.techVisibleCount} tech-visible` : ""}
                {typeof health.citedResearchCount === "number" ? ` • ${health.citedResearchCount} cited facts` : ""}
              </p>
            </div>
          </div>
        </CardHeader>
        <CardBody>
          {!issuesAvailable ? (
            <ActionFeedback error>Health issues are unavailable.</ActionFeedback>
          ) : issues.length > 0 ? (
            <div className="space-y-2">
              {issues.map((issue, index) => (
                <IssueRow key={`${issue.article || issue.title || "issue"}-${index}`} issue={issue} onOpen={onOpenArticle} />
              ))}
            </div>
          ) : (
            <ActionFeedback>No issues found</ActionFeedback>
          )}
        </CardBody>
      </UiSurface>

      <UiSurface as={Card}>
        <CardHeader>
          <CardTitle className="text-18">Unanswered knowledge gaps (last 30 days)</CardTitle>
          <p className="mt-1 text-ui-caption text-ink-secondary">
            Questions our assistants could not fully answer — free signal for what SOP to write next.
          </p>
        </CardHeader>
        <CardBody>
          {gaps.length === 0 ? (
            <ActionFeedback>No unanswered knowledge gaps in the last 30 days.</ActionFeedback>
          ) : (
            <div className="space-y-2">
              {gaps.map((gap, index) => (
                <div
                  key={`${gap.question}-${index}`}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-md bg-zinc-50 px-3 py-2 text-ui-body"
                >
                  <span className="min-w-0 flex-1 font-medium text-zinc-900">{gap.question}</span>
                  <span className="flex flex-wrap items-center gap-2 text-ui-caption text-ink-secondary u-nums">
                    <Badge tone={gap.coverage === "none" ? "alert" : "strong"}>
                      {gap.coverage === "none" ? "Unanswered" : "Partial"}
                    </Badge>
                    <span>{gap.count}×</span>
                    {gap.lastAskedAt && <span>{formatDate(gap.lastAskedAt)}</span>}
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </UiSurface>

      {corpora.length > 0 && (
        <UiSurface as={Card}>
          <CardHeader>
            <CardTitle className="text-18">Live search index corpora</CardTitle>
            <p className="mt-1 text-ui-caption text-ink-secondary">
              Direct live connectors synced nightly at $0 (no KB mirror copies).
            </p>
          </CardHeader>
          <CardBody>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
              {corpora.map((corpus) => (
                <div
                  key={corpus.source}
                  className="rounded-md border-hairline border-zinc-200 bg-zinc-50 px-3 py-2"
                >
                  <div className="text-ui-body font-medium text-zinc-900">{corpus.source}</div>
                  <div className="mt-0.5 text-ui-caption text-ink-secondary u-nums">
                    {corpus.docs} docs · {corpus.chunks} chunks
                  </div>
                  {corpus.lastSyncedAt && (
                    <div className="mt-0.5 text-ui-caption text-ink-secondary u-nums">
                      Synced {formatDate(corpus.lastSyncedAt, true)}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </CardBody>
        </UiSurface>
      )}
    </div>
  );
}
