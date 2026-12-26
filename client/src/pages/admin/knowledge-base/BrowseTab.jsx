// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { swipeHold } from "../../../components/admin/PageSwipe";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  CardTitle,
  Field,
  SearchInput,
  Select,
  Textarea,
  cn,
  useConfirmDialog,
} from "../../../components/ui";
import ActionSlider from "../../../components/admin/ActionSlider";
import MobileListFilters from "../../../components/admin/MobileListFilters";
import SafeMarkdown from "../../../components/SafeMarkdown";
import { useUnsavedLeaveGuard } from "../../../hooks/useUnsavedLeaveGuard";
import { adminFetch } from "../../../utils/admin-fetch";
import { ADMIN_ARTICLE_TEXT, ADMIN_ARTICLE_THEME, LEAVE_UNSAVED, confidenceLabel, formatDate, parseArray, plainLabel, withoutRepeatedTitle } from "./config";

const WRITTEN_EXCLUDE_SOURCES = "auto-sync,wiki-sync,wiki-import,email-division-fact-register,lawn-archive";

const VIEW_PARAMS = {
  "lawn-archive": ["source", "lawn-archive"],
  research: ["source", "email-division-fact-register"],
  written: ["excludeSources", WRITTEN_EXCLUDE_SOURCES],
};

function isReadOnlyView(view) {
  return view === "ops-rules" || view === "research";
}

function readOnlyNotice(view) {
  if (view === "ops-rules") return "Read-only · Tested in code (wiki/*.md)";
  if (view === "research") return "Read-only · Pest Insider Fact Register";
  return "";
}

function errorForEntry(error, id) {
  return error?.id === String(id) ? error.message : "";
}

const PAGE_SIZE = 50;
const SEARCH_PAUSE_MS = 250;

function buildKbParams({ canEdit, view, filterStatus, page = 1 }) {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (page > 1) params.set("page", String(page));
  if (filterStatus) params.set("status", filterStatus);
  if (canEdit) {
    const [key, value] = VIEW_PARAMS[view] || VIEW_PARAMS.written;
    params.set(key, value);
  }
  return params;
}

// Every typed word must be somewhere in the rule: its title, file, category or text.
function filterLocalRules(rules, searchQuery) {
  const words = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rules.filter((rule) => {
    const text = [rule.title, rule.path, rule.category, rule.content].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

// One page of the list and the count of all that match: the ops rules kept in
// code, a search, or the plain list.
async function fetchEntryPage({ canEdit, view, filterStatus, searchQuery, page }) {
  if (canEdit && view === "ops-rules") {
    const data = await adminFetch("/admin/knowledge/ops-rules");
    const rules = filterLocalRules(data.rules || [], searchQuery);
    return { entries: rules, total: rules.length };
  }
  const params = buildKbParams({ canEdit, view, filterStatus, page });
  const words = searchQuery.trim();
  const data = words
    ? await adminFetch(`/admin/kb/search?q=${encodeURIComponent(words)}&${params}`)
    : await adminFetch(`/admin/kb?${params}`);
  return { entries: data.results || data.entries || [], total: data.total || 0 };
}

// The box shows every key at once; the list follows when typing pauses, so a
// word is one request and not one per letter.
function useSettledValue(value, pauseMs) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), pauseMs);
    return () => clearTimeout(timer);
  }, [value, pauseMs]);
  return settled;
}

function useKnowledgeEntries({ canEdit, view, filterStatus, searchQuery, page, setPage, refreshToken }) {
  const [entries, setEntries] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const requestSequence = useRef(0);

  const load = useCallback(async () => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setLoadError("");
    try {
      const found = await fetchEntryPage({ canEdit, view, filterStatus, searchQuery, page });
      if (sequence !== requestSequence.current) return;
      // A page a delete emptied: step back to the last page that has entries.
      if (page > 1 && found.entries.length === 0 && found.total > 0) {
        setPage((current) => Math.max(1, current - 1));
        return;
      }
      setEntries(found.entries);
      setTotal(found.total);
    } catch {
      if (sequence !== requestSequence.current) return;
      setEntries([]);
      setTotal(0);
      setLoadError("Knowledge base entries could not be loaded.");
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, [canEdit, view, filterStatus, searchQuery, page, setPage]);

  useEffect(() => {
    load();
  }, [load, refreshToken]);

  return { entries, total, loading, loadError, load };
}

// The open article. A Health issue names one by id: it opens whether or not the list's page holds it.
function useSelectedEntry(openId, showFeedback) {
  const [selected, setSelected] = useState(null);
  const awaited = useRef(null);
  useEffect(() => {
    if (!openId) return undefined;
    const request = {};
    awaited.current = request;
    const stillAwaited = () => awaited.current === request;
    adminFetch(`/admin/kb/${openId}`)
      .then((data) => { if (stillAwaited() && data?.entry) setSelected(data.entry); })
      .catch(() => { if (stillAwaited()) showFeedback?.("That article could not be opened.", true); });
    return () => { if (stillAwaited()) awaited.current = null; };
  }, [openId, showFeedback]);
  // The person's own move (a row, Back, another collection) ends the wait:
  // an answer that comes later opens nothing, in any collection.
  const select = useCallback((entry) => {
    awaited.current = null;
    setSelected(entry);
  }, []);
  return [selected, setSelected, select];
}

const entryIdOf = (key) => key.split(":").slice(1).join(":");

// One write per article at a time: a second press, on the same button or on
// another, is refused until the first has answered, so two answers never
// cross. A write resolves to the article as the server saved it.
function useEntryWrites({ showFeedback, onWritten }) {
  const writesRef = useRef(new Set());
  const [writeKeys, setWriteKeys] = useState(new Set());
  const [actionError, setActionError] = useState(null);

  const runEntryWrite = async (key, request, successMessage) => {
    const id = entryIdOf(key);
    if ([...writesRef.current].some((held) => entryIdOf(held) === id)) return false;
    writesRef.current.add(key);
    setWriteKeys(new Set(writesRef.current));
    setActionError(null);
    try {
      const saved = await request();
      showFeedback?.(successMessage);
      onWritten();
      return saved && typeof saved === "object" ? saved : {};
    } catch (error) {
      const message = error.message || "The entry could not be updated.";
      setActionError({ id, message });
      showFeedback?.(message, true);
      return false;
    } finally {
      writesRef.current.delete(key);
      setWriteKeys(new Set(writesRef.current));
    }
  };

  const busy = (key) => writeKeys.has(key);
  const writing = (id) => [...writeKeys].some((key) => entryIdOf(key) === String(id));
  return { runEntryWrite, busy, writing, actionError, setActionError };
}

// The editor belongs to one article, so an answer that comes late for another
// article never opens or closes it. Unsaved typing is asked about on every way
// out: `leaveThen` for moves inside the page, the leave guard for the rest.
function useEntryEditor(selected, confirm) {
  const [editingId, setEditingId] = useState(null);
  const [editContent, setEditContent] = useState("");
  const editing = Boolean(selected) && editingId === selected.id;
  const dirty = editing && (editContent || "") !== (selected.content || "");
  useUnsavedLeaveGuard(dirty);

  // Makes the move at once when nothing is unsaved; otherwise asks first.
  const leaveThen = useCallback(async (move) => {
    const stay = dirty && !(await confirm(...LEAVE_UNSAVED));
    if (!stay) move();
  }, [dirty, confirm]);

  return { editing, setEditingId, editContent, setEditContent, leaveThen };
}

// The page asks through this before it shows another collection or section.
function useLeaveHandle(leaveGuardRef, leave) {
  useEffect(() => {
    if (!leaveGuardRef) return undefined;
    leaveGuardRef.current = leave;
    return () => { leaveGuardRef.current = null; };
  });
}

// What an article is, in plain words. Active is the normal state, so only the other states are named.
function EntryTags({ entry, showAudience }) {
  return (
    <>
      {entry.category && <Badge>{plainLabel(entry.category)}</Badge>}
      {entry.confidence && entry.confidence !== "high" && <Badge>{confidenceLabel(entry.confidence)}</Badge>}
      {entry.status && entry.status !== "active" && (
        <Badge tone={entry.status === "flagged" ? "alert" : "neutral"}>{plainLabel(entry.status)}</Badge>
      )}
      {showAudience && (
        <Badge tone={entry.visible_to_techs ? "strong" : "neutral"}>
          {entry.visible_to_techs ? "Techs" : "Office only"}
        </Badge>
      )}
    </>
  );
}

function EntryDetailMeta({ selected, readOnlyLabel, showAudience }) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      <EntryTags entry={selected} showAudience={showAudience} />
      {readOnlyLabel && <Badge>{readOnlyLabel}</Badge>}
      {selected.readOnly && <span className="text-ui-caption text-ink-secondary">{selected.path}</span>}
    </div>
  );
}

function EntryBodySection({ editing, editable, selected, editContent, setEditContent, setEditing, onSave, busy, writing, isMobile }) {
  if (editing && editable) {
    return (
      <div className="space-y-3">
        <Textarea
          aria-label="Content"
          value={editContent}
          // A save on its way took the text as it was: more typing would be dropped when it answers.
          readOnly={busy(`save:${selected.id}`)}
          onChange={(event) => setEditContent(event.target.value)}
          rows={isMobile ? 14 : 20}
        />
        <ActionSlider
          label="Editing actions"
          actions={[
            { key: "save", label: "Save", loading: busy(`save:${selected.id}`), disabled: writing, onClick: onSave },
            { key: "cancel", label: "Cancel", quiet: true, disabled: busy(`save:${selected.id}`), onClick: () => setEditing(false) },
          ]}
        />
      </div>
    );
  }
  return <SafeMarkdown markdown={withoutRepeatedTitle(selected.content, selected.title)} className={ADMIN_ARTICLE_TEXT} style={ADMIN_ARTICLE_THEME} />;
}

function KnowledgeEntryDetail({
  selected,
  editing,
  editContent,
  setEditing,
  setEditContent,
  onClose,
  onVerify,
  onFlag,
  onToggleTech,
  onDelete,
  onSave,
  isMobile,
  busy,
  writing,
  actionError,
  canEdit = true,
  readOnlyLabel = "",
}) {
  const tags = parseArray(selected.tags);
  const editable = canEdit && !readOnlyLabel && !selected.readOnly;
  const verifiedText = selected.last_verified_at
    ? `${formatDate(selected.last_verified_at)} by ${selected.verified_by}`
    : "never";

  return (
    <Card>
      <CardHeader className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle className="text-18 break-words">{selected.title}</CardTitle>
          <EntryDetailMeta selected={selected} readOnlyLabel={readOnlyLabel} showAudience={editable} />
        </div>
        {!isMobile && (
          <Button variant="ghost" aria-label="Close entry details" onClick={onClose} className="shrink-0">
            Close
          </Button>
        )}
      </CardHeader>

      <CardBody>
        <EntryBodySection
          editing={editing}
          editable={editable}
          selected={selected}
          editContent={editContent}
          setEditContent={setEditContent}
          setEditing={setEditing}
          onSave={onSave}
          busy={busy}
          writing={writing}
          isMobile={isMobile}
        />

        <dl className="mt-4 flex flex-wrap gap-x-5 gap-y-1 text-ui-caption text-ink-secondary">
          {!selected.readOnly && (
            <div>
              <dt className="inline font-medium text-zinc-700">Verified: </dt>
              <dd className="inline">{verifiedText}</dd>
            </div>
          )}
          <div>
            <dt className="inline font-medium text-zinc-700">Updated: </dt>
            <dd className="inline u-nums">{formatDate(selected.updated_at || selected.updatedAt)}</dd>
          </div>
          {tags.length > 0 && (
            <div>
              <dt className="inline font-medium text-zinc-700">Tags: </dt>
              <dd className="inline">{tags.join(", ")}</dd>
            </div>
          )}
        </dl>

        {actionError && <ActionFeedback error className="mt-4">{actionError}</ActionFeedback>}
      </CardBody>

      {editable && !editing && (
        <EntryActions
          selected={selected}
          busy={busy}
          writing={writing}
          onEdit={() => { setEditing(true); setEditContent(selected.content); }}
          onVerify={onVerify}
          onFlag={onFlag}
          onToggleTech={onToggleTech}
          onDelete={onDelete}
        />
      )}
    </Card>
  );
}

// The saved article's actions. While one write is on its way the other buttons
// wait. A flagged article has no Flag: it is flagged already, Verify clears it.
// The row is not shown while the editor is open: Save and Cancel are the moves there.
function EntryActions({ selected, busy, writing, onEdit, onVerify, onFlag, onToggleTech, onDelete }) {
  const key = (action) => `${action}:${selected.id}`;
  const waits = (action) => writing && !busy(key(action));
  const action = (name, label, onClick) => ({ key: name, label, loading: busy(key(name)), disabled: waits(name), onClick });
  return (
    <CardFooter>
      <ActionSlider
        label="Article actions"
        actions={[
          { key: "edit", label: "Edit", disabled: writing, onClick: onEdit },
          action("tech", selected.visible_to_techs ? "Hide from techs" : "Show to techs", () => onToggleTech(selected)),
          action("verify", "Verify", () => onVerify(selected.id)),
          selected.status !== "flagged" && action("flag", "Flag", () => onFlag(selected.id)),
          { ...action("delete", "Delete", onDelete), quiet: true },
        ]}
      />
    </CardFooter>
  );
}

function ArticleRowCard({ entry, selectedId, canEdit, readOnly, onSelect }) {
  const verified = entry.last_verified_at ? `Verified ${formatDate(entry.last_verified_at)}` : "Not verified";
  const dateText = entry.readOnly ? `Updated ${formatDate(entry.updatedAt)}` : verified;

  return (
    <li className={cn("min-w-0 max-w-full border-b border-zinc-200 last:border-b-0", selectedId === entry.id && "bg-[var(--waves-ice)]")}>
      <Button
        variant="ghost"
        className="h-auto min-h-11 w-full max-w-full min-w-0 justify-start whitespace-normal [overflow-wrap:anywhere] rounded-none px-4 py-3 text-left"
        aria-pressed={selectedId === entry.id}
        onClick={() => onSelect(entry)}
      >
        <span className="block w-full min-w-0">
          <span className="block break-words [overflow-wrap:anywhere] text-ui-body font-medium text-zinc-900">
            {entry.title}
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <EntryTags entry={entry} showAudience={canEdit && !readOnly} />
            {readOnly && <Badge>Read-only</Badge>}
            <span className="w-full text-ui-caption text-ink-secondary u-nums md:ml-auto md:w-auto">{dateText}</span>
          </span>
        </span>
      </Button>
    </li>
  );
}

// Search first: it reaches the category and the tags too. Status is the one
// thing typing cannot answer, and only where the list holds more than one: a
// technician is sent active articles alone, and ops rules have no status.
function BrowseFilters({ isMobile, showStatus, searchQuery, setSearchQuery, filterStatus, setFilterStatus }) {
  const controlDensity = isMobile ? "touch" : undefined;
  const statusSelect = showStatus ? (
    <Select data-swipe-free
      aria-label="Status"
      density={controlDensity}
      value={filterStatus}
      onChange={(event) => setFilterStatus(event.target.value)}
    >
      <option value="">All Status</option>
      <option value="active">Active</option>
      <option value="flagged">Flagged</option>
      <option value="archived">Archived</option>
    </Select>
  ) : null;
  if (isMobile && showStatus) {
    return (
      <MobileListFilters
        className="mb-3"
        search={searchQuery}
        onSearchChange={setSearchQuery}
        searchLabel="Search knowledge base"
        activeFilterCount={Number(Boolean(filterStatus))}
        onClearFilters={() => setFilterStatus("")}
      >
        <Field label="Status">{statusSelect}</Field>
      </MobileListFilters>
    );
  }
  return (
    <div className={`mb-3 grid gap-3 ${showStatus ? "grid-cols-[minmax(0,1fr)_minmax(0,160px)]" : "grid-cols-1"}`}>
      <SearchInput
        aria-label="Search knowledge base"
        density={controlDensity}
        value={searchQuery}
        onChange={(event) => setSearchQuery(event.target.value)}
      />
      {statusSelect}
    </div>
  );
}

function BrowseListBody({ loading, loadError, onRetry, entries, searchQuery, selectedId, canEdit, readOnly, onSelect }) {
  if (!loading && !loadError && entries.length === 0) {
    return (
      <Card>
        <CardBody className="py-10 text-center text-ink-secondary">
          {searchQuery ? "No results found" : "No entries yet"}
        </CardBody>
      </Card>
    );
  }
  return (
    <Card className="ui-tags-plain min-w-0 overflow-hidden"><ul className="m-0 list-none p-0" aria-label="Knowledge base entries">
      {entries.map((entry) => (
        <ArticleRowCard
          key={entry.id}
          entry={entry}
          selectedId={selectedId}
          canEdit={canEdit}
          readOnly={readOnly}
          onSelect={onSelect}
        />
      ))}
    </ul></Card>
  );
}

function BrowsePagination({ page, total, loading, hidden, onPageChange }) {
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (hidden || totalPages <= 1) return null;
  return (
    <nav
      aria-label="Article pages"
      className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border-hairline border-zinc-200 bg-white px-3 py-2"
    >
      <span className="text-ui-caption text-ink-secondary u-nums">
        Page {page} of {totalPages}
      </span>
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          disabled={loading || page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          Previous
        </Button>
        <Button
          variant="ghost"
          disabled={loading || page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          Next
        </Button>
      </div>
    </nav>
  );
}

export default function BrowseTab({
  showFeedback,
  isMobile,
  canEdit = true,
  view: officeView = "written",
  refreshToken = 0,
  leaveGuardRef,
  openId,
}) {
  // A technician has the written articles only, whatever collection the page last showed.
  const view = canEdit ? officeView : "written";
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const searchQuery = useSettledValue(query, SEARCH_PAUSE_MS);
  const [filterStatus, setFilterStatus] = useState("");
  const { entries, total, loading, loadError, load } = useKnowledgeEntries({
    canEdit, view, filterStatus, searchQuery, page, setPage, refreshToken,
  });
  const [selected, setSelected, select] = useSelectedEntry(openId, showFeedback);
  const [confirm, confirmDialog] = useConfirmDialog();
  const { runEntryWrite, busy, writing, actionError, setActionError } = useEntryWrites({ showFeedback, onWritten: load });
  const { editing, setEditingId, editContent, setEditContent, leaveThen } = useEntryEditor(selected, confirm);

  useEffect(() => {
    setPage(1);
  }, [view, searchQuery, filterStatus]);

  // A write answers with the article as saved (status, confidence, dates,
  // audience, text). The open article shows that, if it is still the one open.
  const showSaved = (id, saved) => saved && setSelected((current) => (current?.id === id ? { ...current, ...saved } : current));

  const handleVerify = async (id) => showSaved(id, await runEntryWrite(
    `verify:${id}`,
    () => adminFetch(`/admin/kb/${id}/verify`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
    "Marked as verified",
  ));

  const handleFlag = async (id) => showSaved(id, await runEntryWrite(
    `flag:${id}`,
    () => adminFetch(`/admin/kb/${id}/flag`, {
      method: "POST",
      body: JSON.stringify({ reason: "Flagged from admin UI" }),
    }),
    "Entry flagged for review",
  ));

  const handleToggleTech = async (entry) => {
    const nextValue = !entry.visible_to_techs;
    const saved = await runEntryWrite(
      `tech:${entry.id}`,
      () => adminFetch(`/admin/kb/${entry.id}`, {
        method: "PUT",
        body: JSON.stringify({ visible_to_techs: nextValue }),
      }),
      nextValue ? "Visible to technicians" : "Hidden from technicians (office only)",
    );
    showSaved(entry.id, saved && { visible_to_techs: nextValue, ...saved });
  };

  const handleSaveEdit = async () => {
    if (!selected) return;
    const { id } = selected;
    const saved = await runEntryWrite(
      `save:${selected.id}`,
      () => adminFetch(`/admin/kb/${selected.id}`, {
        method: "PUT",
        body: JSON.stringify({ content: editContent }),
      }),
      "Entry updated",
    );
    if (!saved) return;
    setEditingId((open) => (open === id ? null : open));
    showSaved(id, { content: editContent, ...saved });
  };

  const confirmDelete = async (entry) => {
    if (!(await confirm(`Delete "${entry.title}"?`, { confirmLabel: "Delete article" }))) return;
    const deleted = await runEntryWrite(
      `delete:${entry.id}`,
      () => adminFetch(`/admin/kb/${entry.id}`, { method: "DELETE" }),
      "Entry deleted",
    );
    if (deleted) setSelected((current) => (current?.id === entry.id ? null : current));
  };

  // Every move away from the open article: another row, the list, and what the page asks for (`move`).
  const openEntry = (entry, move) => leaveThen(() => {
    move?.();
    select(entry);
    setEditingId(null);
    setActionError(null);
  });
  const closeEntry = () => openEntry(null);
  useLeaveHandle(leaveGuardRef, (move) => openEntry(null, move));

  const detailProps = selected ? {
    selected,
    editing,
    editContent,
    setEditing: (open) => setEditingId(open ? selected.id : null),
    setEditContent,
    onClose: closeEntry,
    onVerify: handleVerify,
    onFlag: handleFlag,
    onToggleTech: handleToggleTech,
    onDelete: (event) => {
      event.currentTarget.focus({ preventScroll: true });
      confirmDelete(selected);
    },
    onSave: handleSaveEdit,
    isMobile,
    busy,
    writing: writing(selected.id),
    actionError: errorForEntry(actionError, selected.id),
    canEdit,
    readOnlyLabel: readOnlyNotice(view),
  } : null;

  if (isMobile && selected) {
    return (
      <div {...swipeHold(true)}>
        <Button variant="ghost" className="mb-3" onClick={closeEntry}>Back</Button>
        <KnowledgeEntryDetail {...detailProps} />
        {confirmDialog}
      </div>
    );
  }

  const readOnly = isReadOnlyView(view);

  return (
    <>
      <BrowseFilters
        isMobile={isMobile} showStatus={canEdit && view !== "ops-rules"}
        searchQuery={query} setSearchQuery={setQuery}
        filterStatus={filterStatus} setFilterStatus={setFilterStatus}
      />

      <div className={`grid gap-4 ${selected ? "md:grid-cols-2" : "grid-cols-1"}`}>
        <div className="min-w-0">
          <div className="mb-2 text-ui-caption text-ink-secondary u-nums">
            {total} entries
          </div>
          {loading && <ActionFeedback className="mb-3 min-h-11">Loading entries…</ActionFeedback>}
          {loadError && <ActionFeedback error onRetry={load} className="mb-3">{loadError}</ActionFeedback>}

          <BrowseListBody
            loading={loading}
            loadError={loadError}
            onRetry={load}
            entries={entries}
            searchQuery={searchQuery}
            selectedId={selected?.id}
            canEdit={canEdit}
            readOnly={readOnly}
            onSelect={openEntry}
          />
          <BrowsePagination
            page={page}
            total={total}
            loading={loading}
            hidden={view === "ops-rules"}
            onPageChange={setPage}
          />
        </div>

        {selected && (
          // Beside the list and in view wherever the list is scrolled, under the page header (two rows taller for the office).
          <div className={`min-w-0 self-start md:sticky md:overflow-y-auto ${canEdit ? "md:top-48 md:max-h-[calc(100dvh-14rem)]" : "md:top-24 md:max-h-[calc(100dvh-8rem)]"}`}>
            <KnowledgeEntryDetail {...detailProps} />
          </div>
        )}
      </div>
      {confirmDialog}
    </>
  );
}
