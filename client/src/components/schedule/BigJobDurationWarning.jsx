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
        padding: '6px 10px',
        borderRadius: 6,
        border: '1px solid #FCD34D',
        background: '#FFFBEB',
        color: '#92400E',
        fontSize: 14,
        lineHeight: 1.4,
        fontWeight: 500,
      }}
    >
      {warning}
    </div>
  );
}
