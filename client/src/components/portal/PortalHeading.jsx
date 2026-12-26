// The one plain heading a portal card gets. It replaces the old chip label +
// title + subtitle stack (docs/design/decisions, 2026-12-26 portal).
import { COLORS as B, FONTS } from '../../theme-brand';

const PORTAL_HEADING = {
  margin: 0, fontSize: 20, fontWeight: 700, color: B.glassNavy, lineHeight: 1.25, fontFamily: FONTS.body,
};

export function PortalHeading({ as: Tag = 'h2', children, style, ...rest }) {
  return <Tag {...rest} style={{ ...PORTAL_HEADING, ...style }}>{children}</Tag>;
}
