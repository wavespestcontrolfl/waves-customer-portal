// admin-ui-standard: v1
/**
 * Intelligence Bar Shell — shared V2 UI consumed by every per-page IB wrapper.
 * client/src/components/admin/IntelligenceBarShell.jsx
 *
 * Single source of truth for: command input, Ask button, quick-action chips,
 * loading skeleton, markdown response render, follow-up input, Clear, recents.
 * State/API/keyboard lives in `useIntelligenceBar` hook — this file is chrome.
 *
 * Props:
 *   context              — IB context string, forwarded to the hook
 *   buildPageData        — fn → pageData (called per-submit)
 *   fallbackActions      — quick-actions fallback if API fails
 *   onAfterSubmit        — (responseData) =>void, runs on every success
 *   placeholder          — main input placeholder
 *   followupPlaceholder  — follow-up input placeholder
 *   askLabel             — main button label (default 'Ask ↵')
 *   loadingLabel         — loading indicator text (default 'analyzing…')
 *   headerSlot           — ReactNode | (state) =>ReactNode — right of input
 *   responseSlot         — (structuredData) =>ReactNode, rendered under response
 *   responseMaxHeight    — CSS max-height for response pane (default '520px')
 *   promotions           — {actionId: {reason}} — surfaces chips as suggested
 *   skeletonBars         — widths array for loading skeleton bars
 *   bodyClassName        — extra classes on outer container
 *
 * Recents + favorites (Pinned) are persisted in localStorage per context by
 * the hook; Pinned prompts per staff account (utils/ibStorage).
 */

import { useRef } from "react";
import { Button, cn } from "../ui";
import { useAdminPortalShellClass, useFieldPortalClass } from "../tech/fieldPortal";
import { useIntelligenceBar } from "../../hooks/useIntelligenceBar";
import PendingActionsCard from "./PendingActionsCard";
import IntelligenceTaskCard from "./IntelligenceTaskCard";
import { renderAnswerInline } from "./answerInline";

// Bold, links and `code` in answer text (components/admin/answerInline).
const ANSWER_INLINE = {
  strong: { className: "text-ink-primary font-medium" },
  code: { className: "u-nums text-14 bg-zinc-100 text-ink-primary px-1.5 py-px rounded-xs" },
};

export function renderMarkdown(text) {
  if (!text) return null;
  const lines = text.split("\n");
  const elements = [];
  let key = 0;
  for (const line of lines) {
    if (line.startsWith("### ")) {
      elements.push(
        <div
          key={key++}
          className="text-14 font-medium text-ink-primary mt-3 mb-1"
        >
          {line.slice(4)}
        </div>,
      );
      continue;
    }
    if (line.startsWith("## ")) {
      elements.push(
        <div
          key={key++}
          className="text-16 font-medium text-ink-primary mt-4 mb-2"
        >
          {line.slice(3)}
        </div>,
      );
      continue;
    }
    if (line.match(/^[-•*]\s/)) {
      elements.push(
        <div key={key++} className="flex gap-2 pl-1 mb-1">
          {" "}
          <span className="u-dot u-dot--filled mt-1.5 flex-shrink-0" />{" "}
          <span>{renderAnswerInline(line.replace(/^[-•*]\s/, ""), ANSWER_INLINE)}</span>{" "}
        </div>,
      );
      continue;
    }
    if (line.match(/^\d+\.\s/)) {
      const num = line.match(/^(\d+)\./)[1];
      elements.push(
        <div key={key++} className="flex gap-2 pl-1 mb-1">
          {" "}
          <span className="u-nums text-14 font-medium text-ink-primary min-w-[1.25rem]">
            {num}.
          </span>{" "}
          <span>{renderAnswerInline(line.replace(/^\d+\.\s/, ""), ANSWER_INLINE)}</span>{" "}
        </div>,
      );
      continue;
    }
    if (!line.trim()) {
      elements.push(<div key={key++} className="h-2" />);
      continue;
    }
    elements.push(
      <div key={key++} className="mb-1">
        {renderAnswerInline(line, ANSWER_INLINE)}
      </div>,
    );
  }
  return elements;
}

export function AttachIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="8.5" cy="8.5" r="1.5" />
      <path d="M21 15l-5-5L5 21" />
    </svg>
  );
}

export function QuickChip({ label, onClick, title, promoted = false }) {
  return (
    <Button variant="primary" density="comfortable"
      onClick={onClick}
      title={title}
      aria-label={title ? `${label} — ${title}` : label}
      className="shrink-0 whitespace-nowrap"
    >
      {promoted && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />}
      {label}
    </Button>
  );
}

function groupActions(actions) {
  const groups = [];
  const seen = new Map();
  for (const a of actions) {
    const key = a.group || null;
    if (!seen.has(key)) {
      seen.set(key, groups.length);
      groups.push({ group: key, items: [] });
    }
    groups[seen.get(key)].items.push(a);
  }
  return groups;
}

export default function IntelligenceBarShell({
  context,
  buildPageData,
  fallbackActions,
  onAfterSubmit,
  placeholder = "Questions? Ask Waves AI…",
  followupPlaceholder = "Follow up…",
  askLabel = "Ask ↵",
  loadingLabel = "analyzing…",
  headerSlot = null,
  responseSlot = null,
  responseMaxHeight = "520px",
  skeletonBars = [92, 75, 88, 60],
  bodyClassName = "",
  promotions = null,
}) {
  const {
    prompt,
    setPrompt,
    loading,
    response,
    structuredData,
    pendingActions,
    activeTask,
    savedTasks,
    tasksAvailable,
    taskHistoryError,
    loadTasks,
    refreshTask,
    onActionResolved,
    conversationHistory,
    quickActions,
    expanded,
    setExpanded,
    recentPrompts,
    favorites,
    toggleFavorite,
    attachments,
    attachmentsLoading,
    addAttachments,
    removeAttachment,
    submit,
    clear,
    handleKeyDown,
  } = useIntelligenceBar({
    context,
    buildPageData,
    fallbackActions,
    onAfterSubmit,
  });

  // The job card mounts on document.body, outside both workspace roots.
  const adminShell = useAdminPortalShellClass();
  const fieldPortal = useFieldPortalClass();
  const inputRef = useRef(null);
  const fileInputRef = useRef(null);
  const isError = response && response.startsWith("Error:");
  const resolvedHeader =
    typeof headerSlot === "function"
      ? headerSlot({ expanded, loading, hasResponse: !!response })
      : headerSlot;

  return (
    <div
      className={cn(
        adminShell, fieldPortal, fieldPortal && "tech-field",
        "bg-white border-hairline border-zinc-200 rounded-xl mb-4 overflow-hidden",
        bodyClassName,
      )}
    >
      {/* Command bar */}
      <div className="flex flex-wrap items-center gap-2 px-3 py-3">
        <input
          ref={inputRef}
          aria-label="Ask Waves AI"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={handleKeyDown}
          onFocus={() => setExpanded(true)}
          placeholder={placeholder}
          className="min-w-0 basis-full sm:flex-1 sm:min-w-[200px] h-12 px-3 bg-white border-hairline border-zinc-200 rounded-lg text-16 text-ink-primary placeholder-ink-tertiary u-focus-ring"
        />
        {loading ? (
          <span className="text-14 text-ink-secondary px-2 animate-pulse">{loadingLabel}</span>
        ) : (
          <Button
            variant="primary"
            density="comfortable"
            className="flex-1 sm:flex-none"
            onClick={() => submit()}
            disabled={!prompt.trim() || attachmentsLoading}
          >
            {askLabel}
          </Button>
        )}
        <Button
          variant="primary"
          density="comfortable"
          onClick={() => fileInputRef.current?.click()}
          disabled={loading || attachmentsLoading}
          title="Attach a photo"
          aria-label="Attach a photo"
          className="min-w-12 !px-3"
        >
          <AttachIcon />
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            addAttachments(e.target.files);
            e.target.value = "";
          }}
        />
        {resolvedHeader}
        {(response || activeTask || pendingActions.length > 0 || conversationHistory.length > 0) && (
          <Button variant="ghost" density="touch" className="!px-2" onClick={clear}>
            Clear
          </Button>
        )}
      </div>
      {attachmentsLoading && (
        <div role="status" className="px-4 pb-3 text-14 text-ink-secondary">
          Attaching photo…
        </div>
      )}
      {(tasksAvailable || taskHistoryError) && <details className="px-4 pb-3 text-14 text-ink-secondary" onToggle={event => { if (event.currentTarget.open) void loadTasks(); }}>
        <summary className="!min-h-12 flex items-center cursor-pointer u-focus-ring">Saved requests</summary>
        <p className="mb-2">Clearing a chat does not cancel actions.</p>
        {taskHistoryError && <div role="status"><p>{taskHistoryError}</p><Button variant="primary" density="comfortable" onClick={() => loadTasks()}>Retry saved requests</Button></div>}
        {savedTasks.map(task => <button key={task.id} type="button" disabled={loading}
          onClick={() => refreshTask(task.id)} className="block w-full !min-h-12 border-0 bg-transparent p-2 text-left text-ink-primary rounded-lg hover:bg-zinc-50 u-focus-ring">
          {task.target?.target?.label || 'Platform request'} · {task.state.replaceAll('_', ' ')}
        </button>)}
        {!savedTasks.length && !taskHistoryError && <p>No saved requests.</p>}
      </details>}
      {/* Attached photos */}
      {attachments.length > 0 && (
        <div className="px-4 pb-3 flex flex-wrap gap-2">
          {attachments.map((a, i) => (
            <div
              key={i}
              className="inline-flex items-center gap-1"
            >
              <img
                src={a.previewUrl}
                alt={a.name}
                className="w-14 h-14 rounded-lg object-cover"
              />
              <button
                type="button"
                onClick={() => removeAttachment(i)}
                title="Remove"
                aria-label={`Remove ${a.name}`}
                className="h-12 w-12 border-0 bg-transparent rounded-lg text-ink-primary text-18 u-focus-ring hover:bg-zinc-50"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      {/* Pinned favorites */}
      {expanded && !response && !loading && favorites.length > 0 && (
        <div className="px-4 pb-3">
          {" "}
          <div className="text-14 uppercase tracking-label font-medium text-ink-tertiary mb-1.5">Pinned</div>{" "}
          <div className="flex gap-2 u-mobile-slider md:flex-wrap">
            {favorites.map((p, i) => (
              <div
                key={i}
                className="inline-flex shrink-0 items-center gap-1"
              >
                {" "}
                <Button density="comfortable" variant="primary"
                  onClick={() => {
                    setPrompt(p);
                    submit(p);
                  }}
                  title={p}
                  aria-label={p}
                  className="max-w-[220px]"
                >
                  <span className="truncate">{p}</span>
                </Button>{" "}
                <button
                  onClick={() => toggleFavorite(p)}
                  title="Unpin"
                  aria-label={`Unpin ${p}`}
                  className="!min-h-12 min-w-12 border-0 bg-transparent px-2 text-14 text-ink-primary hover:bg-zinc-50 u-focus-ring"
                >
                  Unpin
                </button>{" "}
              </div>
            ))}
          </div>{" "}
        </div>
      )}

      {/* Quick actions */}
      {expanded && !response && !loading && quickActions.length > 0 && (
        <div className="px-4 pb-3">
          {groupActions(quickActions).map((g, gi) => (
            <div key={g.group ?? `g-${gi}`} className={gi === 0 ? "" : "mt-2"}>
              {g.group && (
                <div className="text-14 uppercase tracking-label font-medium text-ink-tertiary mb-1.5">
                  {g.group}
                </div>
              )}
              <div className="flex gap-2 u-mobile-slider md:flex-wrap">
                {g.items.map((a) => {
                  const promo = promotions?.[a.id];
                  const title = promo?.reason
                    ? `Suggested — ${promo.reason} · ${a.prompt}`
                    : a.prompt;
                  return (
                    <QuickChip
                      key={a.id}
                      label={a.label}
                      title={title}
                      promoted={!!promo}
                      onClick={() => {
                        setPrompt(a.prompt);
                        submit(a.prompt);
                      }}
                    />
                  );
                })}
              </div>{" "}
            </div>
          ))}
        </div>
      )}

      {/* Recents */}
      {expanded && !response && !loading && recentPrompts.length > 0 && (
        <div className="px-4 pb-3">
          {" "}
          <div className="text-14 uppercase tracking-label font-medium text-ink-tertiary mb-1.5">Recent</div>
          {recentPrompts.map((p, i) => {
            const isFav = favorites.includes(p);
            return (
              <div
                key={i}
                className="flex items-center gap-1 px-2 py-1 rounded-xs hover:bg-zinc-50 transition-colors"
              >
                {" "}
                <button
                  onClick={() => {
                    setPrompt(p);
                    submit(p);
                  }}
                  className="min-w-0 flex-1 !min-h-12 border-0 bg-transparent text-left text-14 text-ink-secondary hover:text-ink-primary truncate u-focus-ring"
                >
                  {p}
                </button>{" "}
                <button
                  onClick={() => toggleFavorite(p)}
                  aria-pressed={isFav}
                  title={isFav ? "Unpin" : "Pin"}
                  aria-label={isFav ? `Unpin ${p}` : `Pin ${p}`}
                  className={cn(
                    "h-12 min-w-12 border-0 bg-transparent px-1.5 flex items-center justify-center text-14 rounded-xs u-focus-ring transition-colors",
                    isFav
                      ? "text-ink-primary"
                      : "text-ink-tertiary hover:text-ink-primary",
                  )}
                >
                  {isFav ? "Unpin" : "Pin"}
                </button>{" "}
              </div>
            );
          })}
        </div>
      )}

      {/* Loading skeleton */}
      {loading && (
        <div className="px-4 pb-4" role="status" aria-live="polite" aria-label="Thinking">
          {" "}
          <div className="flex flex-col gap-1.5">
            {skeletonBars.map((w, i) => (
              <div
                key={i}
                className="h-3 bg-zinc-100 rounded-xs animate-pulse"
                style={{ width: `${w}%` }}
              />
            ))}
          </div>{" "}
        </div>
      )}

      {/* Response */}
      {(response || activeTask || pendingActions.length > 0) && !loading && (
        <div
          className="px-4 pb-4 pt-1 border-t border-hairline border-zinc-200 overflow-y-auto"
          style={{ maxHeight: responseMaxHeight }}
          aria-live="polite"
        >
          {" "}
          <div
            role={isError ? "alert" : undefined}
            className={cn(
              "text-14 leading-relaxed mt-3",
              isError ? "text-alert-fg" : "text-ink-primary",
            )}
          >
            {renderMarkdown(response)}
          </div>
          {activeTask ? <IntelligenceTaskCard task={activeTask}
            onSelectTarget={candidate => refreshTask(activeTask.taskId, 'select-target', candidate)}
            onRefresh={() => refreshTask()} onContinue={() => refreshTask(activeTask.taskId, 'resume')}
            onResolved={onActionResolved} />
            : <PendingActionsCard actions={pendingActions} variant="light" onResolved={onActionResolved} />}
          {responseSlot && responseSlot(structuredData)}
          {/* Follow-up */}
          <div className="mt-3 flex gap-2">
            {" "}
            <input
              aria-label="Follow-up question"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={followupPlaceholder}
              className="min-w-0 flex-1 h-12 px-3 bg-white border-hairline border-zinc-200 rounded-lg text-16 text-ink-primary placeholder-ink-tertiary u-focus-ring"
            />{" "}
            <Button
              variant="primary"
              density="comfortable"
              onClick={() => submit()}
              disabled={!prompt.trim() || loading}
            >
              Send
            </Button>{" "}
          </div>{" "}
        </div>
      )}
    </div>
  );
}
