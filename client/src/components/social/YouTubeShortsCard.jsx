import { useState, useCallback } from "react";
import { formatETDate } from "../../lib/timezone";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  CardTitle,
  Input,
  Select,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  Textarea,
} from "../ui";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

function safeHttpHref(url) {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

async function youtubeAdminFetch(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

function toSentencePhrase(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
}

function defaultClipForm(clip) {
  const rawLabel = clip.tagLabel || clip.tagCode || "Field service clip";
  const baseLabel = toSentencePhrase(rawLabel);
  const areaText = clip.locationArea ? ` (${String(clip.locationArea).trim().toLowerCase()})` : "";
  const title = `${baseLabel}${areaText} — Waves Pest Control`.slice(0, 100);
  const servicePart = clip.serviceType ? ` (${String(clip.serviceType).trim().toLowerCase()})` : "";
  const description = `Field clip showing ${String(rawLabel).trim().toLowerCase()}${servicePart} by Waves Pest Control.`;
  return {
    title,
    description,
    tagsText: [clip.serviceType ? String(clip.serviceType).trim().toLowerCase() : null, "pest control", "Waves Pest Control"].filter(Boolean).join(", "),
    privacyStatus: "unlisted",
  };
}

function parseTagsInput(tagsText) {
  return String(tagsText || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

function ChannelStatsSection({ configured, stats, statsError }) {
  if (statsError) {
    return (
      <ActionFeedback error>
        Channel stats unavailable: {statsError}
      </ActionFeedback>
    );
  }
  if (!configured) return null;

  const totals = stats?.totals || null;
  if (!totals) {
    return (
      <div className="text-ui-body text-ink-secondary">
        YouTube channel metrics unavailable (check OAuth scopes or refresh token).
      </div>
    );
  }

  const recentVideos = stats?.recentVideos || stats?.videos || [];
  const summaryCards = [
    { label: "Views", value: totals.views ?? 0 },
    { label: "Watch Time (min)", value: totals.estimatedMinutesWatched ?? 0 },
    { label: "Avg View Duration (s)", value: totals.averageViewDuration ?? 0 },
    { label: "Subscribers Gained", value: totals.subscribersGained ?? 0 },
  ];

  return (
    <div className="space-y-3">
      <div className="text-ui-body font-medium text-zinc-900">
        Channel Totals ({stats?.days || 28}-Day Window)
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        {summaryCards.map((metric) => (
          <div
            key={metric.label}
            className="p-3 bg-zinc-50 rounded-md border-hairline border-zinc-200 text-center"
          >
            <div className="text-18 font-medium text-zinc-900 u-nums">{metric.value}</div>
            <div className="text-ui-body text-ink-secondary mt-0.5">{metric.label}</div>
          </div>
        ))}
      </div>

      {recentVideos.length > 0 && (
        <div>
          <div className="text-ui-body font-medium text-zinc-900 mb-2">Recent Videos</div>
          <Table>
            <THead>
              <TR>
                <TH>Title</TH>
                <TH>Published</TH>
                <TH align="right">Views</TH>
                <TH align="right">Likes</TH>
                <TH align="right">Comments</TH>
              </TR>
            </THead>
            <TBody>
              {recentVideos.map((video) => {
                const safeUrl = safeHttpHref(video.url);
                const label = video.title || video.videoId;
                return (
                  <TR key={video.videoId || label}>
                    <TD className="max-w-[320px] truncate">
                      {safeUrl ? (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-zinc-900 underline hover:text-zinc-700"
                        >
                          {label}
                        </a>
                      ) : (
                        label
                      )}
                    </TD>
                    <TD className="text-ink-secondary whitespace-nowrap">
                      {video.publishedAt ? formatETDate(video.publishedAt) : "—"}
                    </TD>
                    <TD nums align="right">{video.views ?? 0}</TD>
                    <TD nums align="right">{video.likes ?? 0}</TD>
                    <TD nums align="right">{video.comments ?? 0}</TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </div>
      )}
    </div>
  );
}

function EligibleClipRow({ clip, form, uploadGateLive, isUploading, feedback, onFieldChange, onUpload }) {
  const titleId = `yt-title-${clip.id}`;
  const descId = `yt-desc-${clip.id}`;
  const tagsId = `yt-tags-${clip.id}`;
  const privacyId = `yt-privacy-${clip.id}`;

  return (
    <div className="p-3 bg-zinc-50 rounded-md border-hairline border-zinc-200 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-ui-body font-medium text-zinc-900">
            {clip.tagLabel || clip.tagCode || "Field Clip"}
          </span>
          {clip.serviceType && <Badge>{clip.serviceType}</Badge>}
          {clip.locationArea && <Badge>{clip.locationArea}</Badge>}
          {clip.mediaDurationSeconds != null && <Badge>{clip.mediaDurationSeconds}s</Badge>}
        </div>
        <div className="text-12 text-ink-secondary">
          {clip.youtubeOkAt ? `Approved ${formatETDate(clip.youtubeOkAt)}` : "Approved"}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div className="sm:col-span-2">
          <label htmlFor={titleId} className="block text-12 font-medium text-zinc-700 mb-1">
            Short Title
          </label>
          <Input
            id={titleId}
            size="sm"
            maxLength={100}
            value={form.title || ""}
            onChange={(e) => onFieldChange(clip.id, "title", e.target.value)}
          />
        </div>

        <div className="sm:col-span-2">
          <label htmlFor={descId} className="block text-12 font-medium text-zinc-700 mb-1">
            Description
          </label>
          <Textarea
            id={descId}
            rows={2}
            value={form.description || ""}
            onChange={(e) => onFieldChange(clip.id, "description", e.target.value)}
          />
        </div>

        <div>
          <label htmlFor={tagsId} className="block text-12 font-medium text-zinc-700 mb-1">
            Tags (comma-separated)
          </label>
          <Input
            id={tagsId}
            size="sm"
            value={form.tagsText || ""}
            onChange={(e) => onFieldChange(clip.id, "tagsText", e.target.value)}
          />
        </div>

        <div>
          <label htmlFor={privacyId} className="block text-12 font-medium text-zinc-700 mb-1">
            Privacy
          </label>
          <Select
            id={privacyId}
            size="sm"
            value={form.privacyStatus || "unlisted"}
            onChange={(e) => onFieldChange(clip.id, "privacyStatus", e.target.value)}
          >
            <option value="unlisted">Unlisted</option>
            <option value="private">Private</option>
            <option value="public">Public</option>
          </Select>
        </div>
      </div>

      {feedback?.error && <ActionFeedback error>{feedback.message}</ActionFeedback>}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={!uploadGateLive || isUploading}
          loading={isUploading}
          onClick={() => onUpload(clip)}
        >
          Upload Short
        </Button>
        {!uploadGateLive && (
          <span className="text-12 text-ink-secondary">GATE_YOUTUBE_AUTO_POST is off</span>
        )}
      </div>
    </div>
  );
}

export default function YouTubeShortsCard() {
  const [overview, setOverview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [forms, setForms] = useState({});
  const [uploadingId, setUploadingId] = useState(null);
  const [uploadFeedback, setUploadFeedback] = useState({});

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await youtubeAdminFetch("/admin/social-media/youtube/overview");
      setOverview(data);
      const clips = Array.isArray(data?.eligibleClips) ? data.eligibleClips : [];
      setForms((prev) => {
        const next = { ...prev };
        for (const clip of clips) {
          if (!next[clip.id]) next[clip.id] = defaultClipForm(clip);
        }
        return next;
      });
    } catch (err) {
      setLoadError(err?.message || "Failed to load YouTube Shorts & stats");
    } finally {
      setLoading(false);
    }
  }, []);

  const updateClipField = (clipId, field, value) => {
    setForms((prev) => ({
      ...prev,
      [clipId]: { ...(prev[clipId] || {}), [field]: value },
    }));
  };

  const handleUpload = async (clip) => {
    if (!overview?.uploadGateLive) return;
    const form = forms[clip.id] || defaultClipForm(clip);
    setUploadingId(clip.id);
    setUploadFeedback((prev) => ({ ...prev, [clip.id]: null }));

    try {
      const result = await youtubeAdminFetch(
        `/admin/social-media/youtube/upload/${encodeURIComponent(clip.id)}`,
        {
          method: "POST",
          body: JSON.stringify({
            title: form.title,
            description: form.description,
            tags: parseTagsInput(form.tagsText),
            privacyStatus: form.privacyStatus || "unlisted",
          }),
        },
      );

      if (result?.uploaded) {
        setUploadFeedback((prev) => ({
          ...prev,
          [clip.id]: {
            error: false,
            message: `Uploaded Short (${result.videoId})`,
            url: safeHttpHref(result.url),
          },
        }));
        setOverview((prev) =>
          prev
            ? { ...prev, eligibleClips: (prev.eligibleClips || []).filter((c) => c.id !== clip.id) }
            : prev,
        );
      } else {
        setUploadFeedback((prev) => ({
          ...prev,
          [clip.id]: {
            error: false,
            message: `Upload skipped (${result?.skipped || "not_uploaded"})`,
            url: safeHttpHref(result?.url),
          },
        }));
      }
    } catch (err) {
      setUploadFeedback((prev) => ({
        ...prev,
        [clip.id]: { error: true, message: err?.message || "Upload failed" },
      }));
    } finally {
      setUploadingId(null);
    }
  };

  const eligibleClips = Array.isArray(overview?.eligibleClips) ? overview.eligibleClips : [];
  const uploadedResults = Object.entries(uploadFeedback).filter(([, fb]) => fb && !fb.error);

  return (
    <Card className="p-4 mt-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div>
          <CardTitle>YouTube Shorts &amp; Stats</CardTitle>
          <p className="text-ui-body text-ink-secondary mt-0.5">
            Technician-approved field clips ready for Shorts and 28-day channel metrics.
          </p>
        </div>
        <Button
          variant={overview ? "secondary" : "primary"}
          size="sm"
          loading={loading}
          onClick={loadOverview}
        >
          {overview ? "Refresh YouTube Shorts & Stats" : "Load YouTube Shorts & Stats"}
        </Button>
      </div>

      {loadError && (
        <ActionFeedback error onRetry={loadOverview} className="mb-3">
          YouTube overview unavailable: {loadError}
        </ActionFeedback>
      )}

      {overview && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={overview.configured ? "strong" : "warn"} dot>
              {overview.configured ? "OAuth configured" : "Missing YOUTUBE_REFRESH_TOKEN"}
            </Badge>
            <Badge tone={overview.uploadGateLive ? "strong" : "neutral"} dot>
              {overview.uploadGateLive ? "Upload Gate: Live" : "Upload Gate: Off (dark)"}
            </Badge>
          </div>

          <ChannelStatsSection
            configured={overview.configured}
            stats={overview.stats}
            statsError={overview.statsError}
          />

          {uploadedResults.map(([clipId, fb]) => (
            <ActionFeedback key={`done-${clipId}`}>
              {fb.message}
              {fb.url && (
                <>
                  {" — "}
                  <a
                    href={fb.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline text-zinc-900"
                  >
                    Watch on YouTube
                  </a>
                </>
              )}
            </ActionFeedback>
          ))}

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-ui-body font-medium text-zinc-900">
                Field Clips Ready for Shorts ({eligibleClips.length})
              </div>
              {!overview.uploadGateLive && (
                <span className="text-ui-body text-ink-secondary">
                  Uploads disabled: GATE_YOUTUBE_AUTO_POST is off
                </span>
              )}
            </div>

            {eligibleClips.length === 0 ? (
              <div className="p-3 bg-zinc-50 rounded-md border-hairline border-zinc-200 text-ui-body text-ink-secondary">
                No technician-approved field video clips waiting for Shorts upload.
              </div>
            ) : (
              <div className="space-y-3">
                {eligibleClips.map((clip) => (
                  <EligibleClipRow
                    key={clip.id}
                    clip={clip}
                    form={forms[clip.id] || defaultClipForm(clip)}
                    uploadGateLive={overview.uploadGateLive}
                    isUploading={uploadingId === clip.id}
                    feedback={uploadFeedback[clip.id]}
                    onFieldChange={updateClipField}
                    onUpload={handleUpload}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
