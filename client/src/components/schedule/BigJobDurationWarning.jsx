import { bigJobDurationWarningText } from '../../utils/bigJobDurationWarning';

export default function BigJobDurationWarning({ serviceType, fallbackServiceType, durationMinutes }) {
  const warning = bigJobDurationWarningText(serviceType || fallbackServiceType, durationMinutes);
  if (!warning) return null;
  return (
    <div
      role="status"
      data-testid="big-job-duration-warning"
      style={{
        marginTop: 6,
        padding: 12,
        borderRadius: 14,
        border: '1px solid var(--waves-tint-warn-border)',
        background: 'var(--waves-tint-warn-bg)',
        color: 'var(--waves-tint-warn-ink)',
        fontSize: 14,
        lineHeight: 1.4,
        fontWeight: 500,
      }}
    >
      {warning}
    </div>
  );
}
