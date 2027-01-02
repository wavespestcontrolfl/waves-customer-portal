// admin-ui-standard: v1
import KeptRows from "../../../components/admin/KeptRows";
import useKeptRead from "../../../hooks/useKeptRead";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle, UiSurface } from "../../../components/ui";
import { adminFetch, isForbiddenError } from "../../../utils/admin-fetch";
import { formatDate, plainLabel } from "../knowledge-base/config";

// Linter severities map onto the §3.3 dot tones: high is a genuine alert,
// medium is the filled primary dot, low the neutral one.
const SEVERITY_TONE = { high: "alert", medium: "strong", low: "neutral" };

function scoreBandClass(score) {
  if (typeof score !== "number") return "border-zinc-300 bg-zinc-50 text-zinc-900";
  if (score < 60) return "border-alert-fg bg-alert-bg text-alert-fg";
  if (score < 80) return "border-zinc-900 bg-zinc-50 text-zinc-900";
  return "border-zinc-300 bg-zinc-50 text-zinc-900";
}

// One issue the check found. An issue the server tied to an article opens that article.
function IssueRow({ issue, onOpen }) {
  const body = (
    <>
      <Badge dot tone={SEVERITY_TONE[issue.severity] || "neutral"} className="w-20 shrink-0">{plainLabel(issue.severity || "issue")}</Badge>
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-zinc-900">{issue.title || issue.article}</span>
        <span className="block text-ink-secondary">{issue.detail}</span>
      </span>
    </>
  );
  if (!issue.id || !onOpen) {
    return <div className="flex flex-wrap items-start gap-2 px-4 py-3 text-ui-body">{body}</div>;
  }
  return (
    <Button
      variant="ghost"
      className="h-auto min-h-11 w-full justify-start whitespace-normal rounded-none px-4 py-3 text-left"
      onClick={() => onOpen(issue)}
    >
      <span className="flex w-full min-w-0 flex-wrap items-start gap-2 text-ui-body">{body}</span>
    </Button>
  );
}

// One question the assistants could not answer: the question on its own line, then how it stands.
function GapRow({ gap }) {
  return (
    <div className="px-4 py-3 text-ui-body">
      <div className="font-medium text-zinc-900">{gap.question}</div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-caption text-ink-secondary u-nums">
        <Badge tone={gap.coverage === "none" ? "alert" : "strong"}>{gap.coverage === "none" ? "Unanswered" : "Partial"}</Badge>
        <span>Asked {gap.count}×</span>
        {gap.lastAskedAt && <span>Last {formatDate(gap.lastAskedAt)}</span>}
      </div>
    </div>
  );
}

const ANY_WIDTH = { anyWidth: true };
const readHealth = () => adminFetch("/admin/knowledge/health");

export function HealthCheck({ onOpenArticle }) {
  const read = useKeptRead("knowledge:health", readHealth, ANY_WIDTH);
  // The endpoint is requireAdmin; a stale cached role can still reach
  // this panel. Spec §5.7: render blank off the 403 — a retry cannot
  // succeed, so offering one would misreport the failure.
  if (isForbiddenError(read.error)) return null;
  const failed = (why, retry) => (
    <UiSurface><ActionFeedback error onRetry={retry}>{why || "Could not run the health check."}</ActionFeedback></UiSurface>
  );
  return <KeptRows read={read} what="the health check" failed={failed}><HealthReport health={read.value} onOpenArticle={onOpenArticle} /></KeptRows>;
}

function SearchIndex({ corpora }) {
  return (
    <UiSurface as={Card}>
      <CardHeader>
        <CardTitle className="text-18">Search index</CardTitle>
      </CardHeader>
      <div className="divide-x-0 divide-y divide-solid divide-zinc-200">
        {corpora.map((corpus) => (
          <div key={corpus.source} className="px-4 py-3">
            <div className="text-ui-body font-medium text-zinc-900">{plainLabel(corpus.source)}</div>
            <div className="mt-0.5 flex flex-wrap gap-x-3 text-ui-caption text-ink-secondary u-nums">
              <span>{corpus.docs} docs · {corpus.chunks} chunks</span>
              {corpus.lastSyncedAt && <span>Synced {formatDate(corpus.lastSyncedAt, true)}</span>}
            </div>
          </div>
        ))}
      </div>
    </UiSurface>
  );
}

function HealthReport({ health, onOpenArticle }) {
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
              className={`flex h-16 w-16 shrink-0 flex-col items-center justify-center rounded-md border u-nums ${scoreBandClass(health.healthScore)}`}
              aria-label={`Knowledge health score: ${health.healthScore ?? "unavailable"}`}
            >
              <span className="text-22 font-medium leading-none">{health.healthScore ?? "—"}</span>
              <span className="text-ui-caption leading-tight">of 100</span>
            </div>
            <div className="min-w-0 flex-1">
              <CardTitle className="text-18">Health score</CardTitle>
              <p className="mt-1 text-ui-caption text-ink-secondary u-nums">
                {[[health.totalArticles, health.totalArticles === 1 ? "written article" : "written articles"], [health.issues?.length, issues.length === 1 ? "issue" : "issues"],
                  [health.techVisibleCount, "tech-visible"], [health.citedResearchCount, health.citedResearchCount === 1 ? "cited fact" : "cited facts"]]
                  .filter(([count]) => typeof count === "number").map(([count, noun]) => `${count} ${noun}`).join(" • ")}
              </p>
            </div>
          </div>
        </CardHeader>
        {issues.length > 0 ? (
          <div className="divide-x-0 divide-y divide-solid divide-zinc-200">
            {issues.map((issue, index) => (
              <IssueRow key={`${issue.article || issue.title || "issue"}-${index}`} issue={issue} onOpen={onOpenArticle} />
            ))}
          </div>
        ) : (
          <CardBody>
            {issuesAvailable ? <ActionFeedback>No issues found</ActionFeedback> : <ActionFeedback error>Health issues are unavailable.</ActionFeedback>}
          </CardBody>
        )}
      </UiSurface>

      <UiSurface as={Card}>
        <CardHeader>
          <CardTitle className="text-18">Unanswered, last 30 days</CardTitle>
        </CardHeader>
        {gaps.length === 0 ? (
          <CardBody><ActionFeedback>No questions</ActionFeedback></CardBody>
        ) : (
          <div className="divide-x-0 divide-y divide-solid divide-zinc-200">
            {gaps.map((gap, index) => <GapRow key={`${gap.question}-${index}`} gap={gap} />)}
          </div>
        )}
      </UiSurface>

      {corpora.length > 0 && <SearchIndex corpora={corpora} />}
    </div>
  );
}
