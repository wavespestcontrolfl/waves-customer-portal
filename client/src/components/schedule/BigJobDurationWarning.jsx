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
        color: 'var(--waves-ring-alert, var(--status-red, #b91c1c))',
        fontSize: 14,
        lineHeight: 1.4,
        fontWeight: 500,
      }}
    >
      {warning}
    </div>
  );
}
