// One row for the portal: label, short detail, value.
import Icon from '../Icon';
import { COLORS as B, FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE as SHELL } from '../../theme-customer';

function RowBody({ label, sub, value, valueColor = B.glassNavy }) {
  return (
    <>
      <span style={{ minWidth: 0, flex: '1 1 0' }}>
        <span style={{ display: 'block', fontSize: 16, fontWeight: 700, color: B.glassNavy, lineHeight: 1.3 }}>{label}</span>
        {sub && <span style={{ display: 'block', marginTop: 2, fontSize: 14, color: SHELL.muted, lineHeight: 1.4 }}>{sub}</span>}
      </span>
      {value != null && value !== '' && (
        <span style={{ fontSize: 16, fontWeight: 600, color: valueColor, textAlign: 'right', flexShrink: 0, maxWidth: '58%', overflowWrap: 'anywhere' }}>{value}</span>
      )}
    </>
  );
}

// A row with onClick is a button and shows an arrow; without it, plain text.
export function PortalRow({ label, sub, value, valueColor, onClick, first = false }) {
  const style = {
    display: 'flex', alignItems: 'center', gap: 12, width: '100%', minHeight: 56, padding: '10px 0', boxSizing: 'border-box',
    border: 'none', borderTop: first ? 'none' : `1px solid ${SHELL.border}`, borderRadius: 0,
    background: 'transparent', textAlign: 'left', fontFamily: FONTS.body, position: 'relative',
  };
  const body = <RowBody label={label} sub={sub} value={value} valueColor={valueColor} />;
  if (!onClick) return <div style={style}>{body}</div>;
  return (
    <button type="button" onClick={onClick} style={{ ...style, cursor: 'pointer' }}>
      {body}
      <Icon name="chevronRight" size={18} strokeWidth={2} style={{ color: SHELL.muted, flexShrink: 0 }} />
    </button>
  );
}
