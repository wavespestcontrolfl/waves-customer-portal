// Pure frame selection helpers for ProgressSliderCard (web reports and customer portal).

export function pickFrameSrc(frame, fallbackUrl, showLightMatched) {
  if (!frame) return fallbackUrl || null;
  if (showLightMatched && frame.lightMatchedUrl) return frame.lightMatchedUrl;
  return frame.originalUrl || frame.url || fallbackUrl || null;
}

export function formatFrameMeta(frame, includeLabel = false) {
  if (!frame) return '';
  const parts = includeLabel ? [frame.label, frame.timeEt, frame.lightLabel] : [frame.timeEt, frame.lightLabel];
  return parts.filter(Boolean).join(' · ');
}

export function resolveProgressionSelection(frames, { selectedBeforeIdx = null, showLightMatched = true, print = false } = {}) {
  const list = Array.isArray(frames) ? frames.filter((f) => f && f.url) : [];
  if (list.length < 2) return null;
  const priors = list.slice(0, -1);
  const flaggedIdx = priors.findIndex((f) => f.isDefaultBaseline);
  const defaultIdx = Math.max(0, flaggedIdx);
  const activeIdx = selectedBeforeIdx != null && selectedBeforeIdx >= 0 && selectedBeforeIdx < priors.length ? selectedBeforeIdx : defaultIdx;
  const before = priors[activeIdx];
  const after = list[list.length - 1];
  // Both photos corrected or neither: one corrected beside one untouched is not a fair comparison (owner 2026-12-22).
  const hasLightMatch = !print && Boolean(before.lightMatchedUrl && after.lightMatchedUrl);
  const useLm = hasLightMatch && showLightMatched;
  return {
    priors,
    activeIdx,
    before,
    after,
    hasLightMatch,
    beforeSrc: pickFrameSrc(before, null, useLm),
    afterSrc: pickFrameSrc(after, null, useLm),
  };
}

// A report photo list without the photo the slider above already shows (the server flags it), so it is not shown twice.
export function outsideSlider(photos) {
  return (Array.isArray(photos) ? photos : []).filter((p) => p && p.url && !p.inSlider);
}
