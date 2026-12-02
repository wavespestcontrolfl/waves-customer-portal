export const BIG_JOB_WARNING_PATTERN =
  /\b(?:exclusion|sanitation|wire\s*mesh|bird\s*box|bed\s*bug|trench(?:ing)?|liquid\s*termite|bora[- ]?care|pre[- ]?slab|pre[- ]?treat|top\s*dressing|plugging|dethatch(?:ing)?)\b|(?:termite|misting).*?\b(?:install(?:ation)?|setup)\b/i;

export const BIG_JOB_DEFAULT_DURATION_WARNING =
  'Big jobs usually run over 60 min — double-check hours so route gaps stay accurate.';

export function isBigJobDefaultDuration(serviceType, durationMinutes) {
  const name = String(serviceType || '').trim();
  const mins = Number(durationMinutes);
  if (!name || !Number.isFinite(mins) || mins <= 0 || mins > 60) return false;
  return BIG_JOB_WARNING_PATTERN.test(name);
}

export function bigJobDurationWarningText(serviceType, durationMinutes) {
  return isBigJobDefaultDuration(serviceType, durationMinutes)
    ? BIG_JOB_DEFAULT_DURATION_WARNING
    : null;
}
