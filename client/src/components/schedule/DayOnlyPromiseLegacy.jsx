// The "Told: ..." badge for the Edit appointment window, which uses inline styles and a `D` palette.
import { toldBadgeText } from './dayOnlyPromise';

export function ToldBadgeLegacy({ told, currentDate, colors, style }) {
  const text = toldBadgeText(told, currentDate);
  if (!text) return null;
  return (
    <span
      data-testid="told-badge"
      style={{
        display: 'inline-block', fontSize: 12, fontWeight: 500, padding: '2px 8px', borderRadius: 4,
        border: `1px solid ${colors?.border || '#E4E4E7'}`, color: colors?.text || '#18181B', ...style,
      }}
    >
      {text}
    </span>
  );
}
