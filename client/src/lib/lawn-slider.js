// Pure frame selection helpers shared by LawnProgressionSlider (web report)
// and BeforeAfterSlider (customer portal).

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

export function resolveProgressionSelection(frames, { selectedBeforeIdx = null, defaultBeforeIndex = null, showLightMatched = true, print = false } = {}) {
  const list = Array.isArray(frames) ? frames.filter((f) => f && f.url) : [];
  if (list.length < 2) return null;
  const priors = list.slice(0, -1);
  const flaggedIdx = priors.findIndex((f) => f.isDefaultBaseline);
  const rawDefault = defaultBeforeIndex != null ? defaultBeforeIndex : (flaggedIdx >= 0 ? flaggedIdx : 0);
  const defaultIdx = Math.min(Math.max(0, rawDefault), priors.length - 1);
  const activeIdx = selectedBeforeIdx != null && selectedBeforeIdx >= 0 && selectedBeforeIdx < priors.length ? selectedBeforeIdx : defaultIdx;
  const before = print ? list[0] : priors[activeIdx];
  const after = list[list.length - 1];
  const hasLightMatch = !print && Boolean(before.lightMatchedUrl || after.lightMatchedUrl);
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
