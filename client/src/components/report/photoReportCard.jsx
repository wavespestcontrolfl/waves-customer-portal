import { FONTS } from '../../theme-brand';
import { estimateCard } from '../estimate/cardStyles';

// Card shell shared by the photo lawn and pest reports (customer surface).
// Canonical glass ink (owner ruling 2026-07-05); both pages are glass-only.
export const TEXT = '#04395E';
export const BODY = '#3F4A65';

export function SectionCard({ children, style, ...rest }) {
  // data-glass is inert without html[data-glass-theme]; rest props carry role/aria.
  // A word longer than the card (a pasted link in a staff-written summary) wraps instead of being cut off.
  return (
    <section {...rest} data-glass="card" style={estimateCard({ overflowWrap: 'anywhere', ...style })}>
      {children}
    </section>
  );
}

export function SectionTitle({ children }) {
  return <h2 style={{ fontFamily: FONTS.serif, fontSize: 24, fontWeight: 500, lineHeight: 1.2, color: TEXT, margin: '0 0 12px' }}>{children}</h2>;
}
