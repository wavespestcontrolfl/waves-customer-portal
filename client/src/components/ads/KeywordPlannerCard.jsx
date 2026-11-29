import { useRef, useState } from "react";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  Field,
  Input,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

async function defaultFetchIdeas({ keywords, url, pageToken }) {
  const params = new URLSearchParams();
  if (keywords) params.set("keywords", keywords);
  if (url) params.set("url", url);
  if (pageToken) params.set("pageToken", pageToken);
  const res = await fetch(`${API_BASE}/admin/ads/keyword-ideas?${params.toString()}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  return body;
}

const COMPETITION_TONE = {
  LOW: "neutral",
  MEDIUM: "neutral",
  HIGH: "strong",
};

function parseKeywords(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatSearches(value) {
  if (value == null || value === "" || !Number.isFinite(Number(value))) return "—";
  return Number(value).toLocaleString("en-US");
}

function formatBid(value) {
  if (value == null || value === "" || !Number.isFinite(Number(value))) return "—";
  return `$${Number(value).toFixed(2)}`;
}

function formatCompetition(row) {
  const label = row?.competition || "UNKNOWN";
  if (row?.competitionIndex != null && row.competitionIndex !== "") {
    return `${label} (${row.competitionIndex})`;
  }
  return label;
}

function validatePlannerInput(keywordsInput, urlInput) {
  const cleanedKeywords = parseKeywords(keywordsInput);
  const cleanedUrl = urlInput.trim();
  if (!cleanedKeywords.length && !cleanedUrl) {
    return { error: "Enter at least one seed keyword or a landing-page URL." };
  }
  if (cleanedUrl && !/^https?:\/\/\S+/i.test(cleanedUrl)) {
    return { error: "Landing-page URL must start with http:// or https://." };
  }
  return {
    query: {
      keywords: cleanedKeywords.join(","),
      url: cleanedUrl || undefined,
    },
  };
}

/**
 * On-demand SWFL Google Ads Keyword Planner lookup card for the Ads Advisor tab.
 * Never issues requests on mount; fetches only on explicit user submit or pagination.
 */
export default function KeywordPlannerCard({ fetchIdeas = defaultFetchIdeas }) {
  const [keywordsInput, setKeywordsInput] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const [ideas, setIdeas] = useState([]);
  const [nextPageToken, setNextPageToken] = useState(null);
  const [totalSize, setTotalSize] = useState(0);
  const [configured, setConfigured] = useState(true);
  const [hasSearched, setHasSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");

  const activeQueryRef = useRef(null);
  const requestSeq = useRef(0);

  async function handleSubmit(event) {
    event.preventDefault();
    if (loading || loadingMore) return;

    const validation = validatePlannerInput(keywordsInput, urlInput);
    if (validation.error) {
      setError(validation.error);
      return;
    }

    const { query } = validation;
    activeQueryRef.current = query;
    const seq = ++requestSeq.current;

    setLoading(true);
    setError("");
    setIdeas([]);
    setNextPageToken(null);
    setTotalSize(0);
    setHasSearched(false);

    try {
      const data = await fetchIdeas(query);
      if (seq !== requestSeq.current) return;
      const rows = Array.isArray(data?.ideas) ? data.ideas : [];
      setIdeas(rows);
      setNextPageToken(data?.nextPageToken || null);
      const parsedTotal = Number(data?.totalSize);
      setTotalSize(Number.isFinite(parsedTotal) ? parsedTotal : rows.length);
      setConfigured(data?.configured !== false);
      setHasSearched(true);
    } catch (err) {
      if (seq === requestSeq.current) {
        setError(err?.message || "Could not load SWFL keyword ideas.");
      }
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }

  async function handleLoadMore() {
    if (!nextPageToken || loading || loadingMore || !activeQueryRef.current) return;
    const seq = ++requestSeq.current;
    setLoadingMore(true);
    setError("");

    try {
      const data = await fetchIdeas({
        ...activeQueryRef.current,
        pageToken: nextPageToken,
      });
      if (seq !== requestSeq.current) return;
      const rows = Array.isArray(data?.ideas) ? data.ideas : [];
      setIdeas((prev) => [...prev, ...rows]);
      setNextPageToken(data?.nextPageToken || null);
      if (Number.isFinite(Number(data?.totalSize))) {
        setTotalSize(Number(data.totalSize));
      }
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(err?.message || "Could not load the next page of keyword ideas.");
    } finally {
      if (seq === requestSeq.current) setLoadingMore(false);
    }
  }

  function handleClear() {
    ++requestSeq.current;
    activeQueryRef.current = null;
    setKeywordsInput("");
    setUrlInput("");
    setIdeas([]);
    setNextPageToken(null);
    setTotalSize(0);
    setConfigured(true);
    setHasSearched(false);
    setLoading(false);
    setLoadingMore(false);
    setError("");
  }

  return (
    <Card className="p-6" aria-label="SWFL Keyword Planner">
      <div className="flex flex-col [gap:16px]">
        <div className="flex flex-col [gap:4px]">
          <div className="text-ui-body font-medium text-zinc-900">SWFL Keyword Planner</div>
          <div className="text-ui-body text-ink-secondary">
            Check Google Ads search volume and top-of-page bids across Manatee &amp; Sarasota counties
            (Bradenton, Sarasota, Lakewood Ranch, Parrish, Venice).
          </div>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col [gap:12px]">
          <div className="grid grid-cols-1 md:grid-cols-2 [gap:12px]">
            <Field label="Seed keywords" help="Comma-separated (up to 20)">
              <Input
                value={keywordsInput}
                onChange={(e) => setKeywordsInput(e.target.value)}
                placeholder="pest control bradenton, lawn care sarasota"
                disabled={loading || loadingMore}
              />
            </Field>
            <Field label="Landing-page URL (optional)">
              <Input
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="https://wavespestcontrol.com"
                disabled={loading || loadingMore}
              />
            </Field>
          </div>

          <div className="flex flex-wrap items-center [gap:8px]">
            <Button type="submit" loading={loading} disabled={loadingMore}>
              {loading ? "Checking..." : "Check SWFL search volume"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={handleClear}
              disabled={loading || loadingMore}
            >
              Clear
            </Button>
          </div>
        </form>

        {error && <ActionFeedback error>{error}</ActionFeedback>}

        {hasSearched && !configured && (
          <ActionFeedback>
            Google Ads Keyword Planner is not configured yet (missing GOOGLE_ADS_* credentials).
          </ActionFeedback>
        )}

        {hasSearched && configured && ideas.length === 0 && (
          <div className="text-ui-body text-ink-secondary">
            No SWFL keyword ideas found for that query.
          </div>
        )}

        {ideas.length > 0 && (
          <div className="flex flex-col [gap:12px]">
            <div className="text-ui-caption text-ink-secondary">
              Showing {ideas.length.toLocaleString("en-US")}
              {totalSize > ideas.length ? ` of ${totalSize.toLocaleString("en-US")}` : ""} SWFL
              keyword {ideas.length === 1 ? "idea" : "ideas"}
            </div>

            <Table aria-label="SWFL keyword ideas">
              <THead>
                <TR>
                  <TH>Keyword</TH>
                  <TH align="right">Avg Monthly Searches</TH>
                  <TH>Competition</TH>
                  <TH align="right">Low Top-of-Page Bid</TH>
                  <TH align="right">High Top-of-Page Bid</TH>
                </TR>
              </THead>
              <TBody>
                {ideas.map((row, index) => (
                  <TR key={`${row.keyword}-${index}`}>
                    <TD className="font-medium text-zinc-900">{row.keyword || "—"}</TD>
                    <TD align="right" nums>
                      {formatSearches(row.avgMonthlySearches)}
                    </TD>
                    <TD>
                      <Badge tone={COMPETITION_TONE[row.competition] || "neutral"}>
                        {formatCompetition(row)}
                      </Badge>
                    </TD>
                    <TD align="right" nums>
                      {formatBid(row.lowTopOfPageBidDollars)}
                    </TD>
                    <TD align="right" nums>
                      {formatBid(row.highTopOfPageBidDollars)}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>

            {nextPageToken && (
              <div>
                <Button
                  type="button"
                  variant="secondary"
                  loading={loadingMore}
                  disabled={loading}
                  onClick={handleLoadMore}
                >
                  {loadingMore ? "Loading..." : "Load next page"}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
