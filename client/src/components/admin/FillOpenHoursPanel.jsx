import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ActionFeedback, Badge, Button, Card, CardBody, CardHeader, CardTitle, UiSurface } from "../ui";
import { ChevronDown, ChevronRight, Phone, MessageSquare, RefreshCw, Calendar } from "lucide-react";
import { adminFetch } from "../../utils/admin-fetch";

function candidateActionUrl(item, block) {
  if (item.kind === "visit") {
    const day = item.from?.day || block.day;
    return `/admin/schedule?date=${encodeURIComponent(day)}&appointment=${encodeURIComponent(item.id)}`;
  }
  if (item.kind === "lead") {
    return `/admin/leads?leadId=${encodeURIComponent(item.id)}`;
  }
  if (item.kind === "lapsed_customer") {
    return `/admin/customers?customerId=${encodeURIComponent(item.customerId || item.id)}`;
  }
  return `/admin/pipeline?tab=estimates&selectedQuote=${encodeURIComponent(item.id)}`;
}

function candidateActionLabel(kind) {
  if (kind === "visit") return "Move earlier";
  if (kind === "lead") return "Open lead";
  if (kind === "lapsed_customer") return "Open customer";
  return "Open quote";
}

function candidateKindBadge(kind) {
  if (kind === "expired_quote") return "Viewed expired";
  if (kind === "lapsed_customer") return "Lapsed customer";
  return null;
}

function visibleBlockItems(block, filter) {
  const openItems = Array.isArray(block?.candidates) ? block.candidates : [];
  const winbackItems = Array.isArray(block?.winbackCandidates) ? block.winbackCandidates : [];
  if (filter === "open") return openItems;
  if (filter === "expired_quote" || filter === "lapsed_customer") {
    return winbackItems.filter((item) => item.kind === filter);
  }
  return [...openItems, ...winbackItems];
}

function composerUrl(item) {
  const params = new URLSearchParams();
  if (item.phone) params.set("phone", item.phone);
  if (item.customerId) params.set("customerId", item.customerId);
  if (item.draftText) params.set("draft", item.draftText);
  return `/admin/communications?${params.toString()}#tab=sms`;
}

// Lazy-loaded on expand so /admin/dashboard page-load requests never change.
export default function FillOpenHoursPanel() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [board, setBoard] = useState(null);
  const [filter, setFilter] = useState("all");

  const loadBoard = useCallback(async (method = "GET") => {
    const isRefresh = method === "POST";
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError("");
    try {
      const data = isRefresh
        ? await adminFetch("/admin/schedule/open-hours-fill/refresh", { method: "POST" })
        : await adminFetch("/admin/schedule/open-hours-fill");
      setBoard(data);
    } catch (err) {
      setError(err?.message || "Could not load open hours right now.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !board && !loading) void loadBoard("GET");
  };

  const { blocks = [], fillError, winbackFailed } = board || {};
  const winbackAll = blocks.flatMap((b) => (Array.isArray(b.winbackCandidates) ? b.winbackCandidates : []));
  const expiredCount = winbackAll.filter((item) => item.kind === "expired_quote").length;
  const lapsedCount = winbackAll.filter((item) => item.kind === "lapsed_customer").length;
  const count = (n) => (winbackFailed ? "" : ` (${n})`); // a failed check is not "(0)"
  const filterOptions = [
    { key: "all", label: "All" },
    { key: "open", label: "Open fits" },
    { key: "expired_quote", label: `Viewed expired${count(expiredCount)}` },
    { key: "lapsed_customer", label: `Lapsed / one-time${count(lapsedCount)}` },
  ];

  return (
    <UiSurface as={Card} className="mb-4" data-testid="fill-open-hours-panel">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="flex items-center gap-2 text-left bg-transparent border-0 p-0 cursor-pointer min-h-[44px]"
        >
          {open ? <ChevronDown className="w-4 h-4 text-ink-secondary" /> : <ChevronRight className="w-4 h-4 text-ink-secondary" />}
          <CardTitle>Fill Open Hours</CardTitle>
          <span className="text-sm text-ink-secondary">
            nearby quotes, leads &amp; visits to pull forward
          </span>
        </button>
        <div className="flex items-center gap-2">
          {board ? (
            <Badge tone="neutral">{board.totalOpenHours}h open ({board.slots} slots)</Badge>
          ) : null}
          {open ? (
            <Button
              type="button"
              variant="secondary"
              disabled={loading || refreshing}
              onClick={() => void loadBoard("POST")}
              className="text-sm min-h-[36px]"
            >
              <RefreshCw className={`w-3.5 h-3.5 mr-1 ${refreshing ? "animate-spin" : ""}`} />
              {refreshing ? "Refreshing…" : "Refresh"}
            </Button>
          ) : null}
        </div>
      </CardHeader>

      {open ? (
        <CardBody>
          {error ? (
            <ActionFeedback error onRetry={() => void loadBoard("GET")} className="mb-3">
              {error}
            </ActionFeedback>
          ) : null}
          {[
            fillError && `Could not match nearby quotes, leads, or visits right now (${fillError}).`,
            winbackFailed && "Expired quotes and lapsed customers could not be checked.",
          ].filter(Boolean).map((text) => (
            <ActionFeedback key={text} error onRetry={() => void loadBoard("POST")} className="mb-3">{text}</ActionFeedback>
          ))}
          {loading && !board ? <ActionFeedback>Checking open route hours and nearby matches…</ActionFeedback> : null}
          {board && blocks.length === 0 ? (
            <p className="text-sm text-ink-secondary m-0">No open route blocks of 1+ hour in the next 7 days.</p>
          ) : null}
          {blocks.length > 0 ? (
            <div className="space-y-3">
              <div className="flex md:flex-wrap items-center gap-2 u-mobile-slider" role="group" aria-label="Open hours fill filters">
                {filterOptions.map((opt) => {
                  const active = filter === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFilter(opt.key)}
                      className={active
                        ? "px-3 py-1.5 rounded-full text-sm font-semibold border border-ink-primary bg-ink-primary text-white cursor-pointer"
                        : "px-3 py-1.5 rounded-full text-sm font-medium border border-line-subtle bg-surface-primary text-ink-primary hover:bg-surface-subtle cursor-pointer"}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              {blocks.map((block) => {
                const items = visibleBlockItems(block, filter);
                return (
                <div key={`${block.day}-${block.techId}-${block.startMin}`} className="border border-line-subtle rounded-lg p-3 bg-surface-subtle">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="text-sm font-semibold text-ink-primary">
                      {block.dayLabel} &middot; {block.techName} &middot; {block.startLabel}&ndash;{block.endLabel}
                    </div>
                    <Badge tone="neutral">{block.openSpan} open</Badge>
                  </div>
                  {items.length === 0 ? (
                    fillError || winbackFailed ? null : (
                      <p className="text-sm text-ink-secondary m-0">No close fit matched this block yet.</p>
                    )
                  ) : (
                    <div className="space-y-2">
                      {items.map((item) => {
                        const kindBadge = candidateKindBadge(item.kind);
                        return (
                        <div key={`${item.kind}-${item.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-subtle bg-surface-primary px-3 py-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink-primary">
                              <span>
                                {item.name} &middot; {item.label}
                                {item.priceLabel ? ` · ${item.priceLabel}` : item.priceDollars != null ? ` · $${item.priceDollars}` : ""}
                              </span>
                              {kindBadge ? <Badge tone="neutral">{kindBadge}</Badge> : null}
                            </div>
                            <div className="text-sm text-ink-secondary">
                              +{item.addedDriveMin} min drive &middot; {item.lengthMin} min stop
                              {item.from ? ` · currently ${item.from.dayLabel}${item.from.startLabel ? ` ${item.from.startLabel}` : ""}` : ""}
                              {item.inRain ? " · rain-safe" : ""}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {item.phone ? (
                              <a
                                href={`tel:${item.phone}`}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-zinc-300 bg-white text-sm font-medium text-ink-primary no-underline hover:bg-zinc-50"
                              >
                                <Phone className="w-3.5 h-3.5" />
                                Call
                              </a>
                            ) : null}
                            {item.phone ? (
                              <button
                                type="button"
                                onClick={() => navigate(composerUrl(item))}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-zinc-300 bg-white text-sm font-medium text-ink-primary hover:bg-zinc-50 cursor-pointer"
                              >
                                <MessageSquare className="w-3.5 h-3.5" />
                                Draft text
                              </button>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => navigate(candidateActionUrl(item, block))}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-zinc-300 bg-white text-sm font-medium text-ink-primary hover:bg-zinc-50 cursor-pointer"
                            >
                              <Calendar className="w-3.5 h-3.5" />
                              {candidateActionLabel(item.kind)}
                            </button>
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  )}
                </div>
                );
              })}
            </div>
          ) : null}
        </CardBody>
      ) : null}
    </UiSurface>
  );
}
