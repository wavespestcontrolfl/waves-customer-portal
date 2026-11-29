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
  return `/admin/estimates?estimateId=${encodeURIComponent(item.id)}`;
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
    if (next && !board && !loading) {
      void loadBoard("GET");
    }
  };

  const blocks = Array.isArray(board?.blocks) ? board.blocks : [];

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
          {board?.fillError ? (
            <ActionFeedback error onRetry={() => void loadBoard("POST")} className="mb-3">
              Could not match nearby quotes, leads, or visits right now ({board.fillError}).
            </ActionFeedback>
          ) : null}
          {loading && !board ? <ActionFeedback>Checking open route hours and nearby matches…</ActionFeedback> : null}
          {board && blocks.length === 0 ? (
            <p className="text-sm text-ink-secondary m-0">No open route blocks of 1+ hour in the next 7 days.</p>
          ) : null}
          {blocks.length > 0 ? (
            <div className="space-y-3">
              {blocks.map((block) => (
                <div key={`${block.day}-${block.techId}-${block.startMin}`} className="border border-line-subtle rounded-lg p-3 bg-surface-subtle">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="text-sm font-semibold text-ink-primary">
                      {block.dayLabel} &middot; {block.techName} &middot; {block.startLabel}&ndash;{block.endLabel}
                    </div>
                    <Badge tone="neutral">{block.openSpan} open</Badge>
                  </div>
                  {block.candidates.length === 0 ? (
                    board?.fillError ? null : (
                      <p className="text-sm text-ink-secondary m-0">No close fit matched this block yet.</p>
                    )
                  ) : (
                    <div className="space-y-2">
                      {block.candidates.map((item) => (
                        <div key={`${item.kind}-${item.id}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line-subtle bg-surface-primary px-3 py-2">
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-ink-primary">
                              {item.name} &middot; {item.label}
                              {item.priceLabel ? ` · ${item.priceLabel}` : item.priceDollars != null ? ` · $${item.priceDollars}` : ""}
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
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-line-subtle text-sm font-medium text-ink-primary hover:bg-surface-subtle"
                              >
                                <Phone className="w-3.5 h-3.5" />
                                Call
                              </a>
                            ) : null}
                            {item.phone ? (
                              <button
                                type="button"
                                onClick={() => navigate(composerUrl(item))}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-line-subtle bg-surface-primary text-sm font-medium text-ink-primary hover:bg-surface-subtle cursor-pointer"
                              >
                                <MessageSquare className="w-3.5 h-3.5" />
                                Draft text
                              </button>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => navigate(candidateActionUrl(item, block))}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-line-subtle bg-surface-primary text-sm font-medium text-ink-primary hover:bg-surface-subtle cursor-pointer"
                            >
                              <Calendar className="w-3.5 h-3.5" />
                              {item.kind === "visit" ? "Move earlier" : item.kind === "lead" ? "Open lead" : "Open quote"}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : null}
        </CardBody>
      ) : null}
    </UiSurface>
  );
}
