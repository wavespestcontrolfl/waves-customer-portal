// Look and small parts shared by the "Customer info" card (CustomerInfoCard.jsx) and its second-contact section.
// Inline styles on the field tokens with light fallbacks: the card also sits on screens with their own button sizes.
export const C = {
  card: 'var(--tfx-card, var(--surface-primary, #ffffff))',
  border: 'var(--tfx-border, var(--border-default, #d7e4ef))',
  amber: 'var(--tfx-amber, #854d0e)',
  red: 'var(--tfx-red, #a32d2d)',
  text: 'var(--tfx-text, var(--waves-navy, #1b2c5b))',
  muted: 'var(--tfx-muted, var(--text-secondary, #475569))',
};
export const frameStyle = { border: `1px solid ${C.border}`, borderRadius: 14, padding: '8px 12px', margin: '0 0 14px', background: C.card };
export const headingStyle = { fontSize: 16, fontWeight: 500, lineHeight: 1.4, color: C.text };
export const mutedStyle = { fontSize: 14, lineHeight: 1.5, color: C.muted, margin: '3px 0 0' };
export const btnStyle = { minHeight: 48, padding: '8px 16px', borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: 'pointer' };
export const primaryBtn = { ...btnStyle, border: '1px solid var(--waves-gold-border, #e0bd00)', background: 'var(--waves-gold, #ffd700)', color: 'var(--waves-gold-ink, #04395e)' };
export const quietBtn = { ...btnStyle, border: 'none', background: 'transparent', color: C.text };
export const inputStyle = { width: '100%', boxSizing: 'border-box', minHeight: 48, padding: '8px 10px', borderRadius: 6, border: `1px solid ${C.border}`, background: C.card, color: C.text, fontSize: 16, fontFamily: 'inherit' };
export const btnRow = { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 };
// Three or more actions stay on one line and swipe sideways on a phone.
export const btnSlideRow = { ...btnRow, flexWrap: 'nowrap', overflowX: 'auto' };
export const slideBtn = { flex: '0 0 auto', whiteSpace: 'nowrap' };

// A section's name, with its one button on the right: Edit, or Add where nothing is on file.
export const SectionHead = ({ title, children }) => <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 48 }}><div style={headingStyle}>{title}</div>{children}</div>;
export const SectionButton = (props) => <button type="button" {...props} style={{ ...primaryBtn, minWidth: 96 }} />;

export const isBlank = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);

export function Labeled({ label, children }) {
  return (
    <label style={{ display: 'block', fontSize: 14, color: C.text, minWidth: 0 }}>
      <span style={{ display: 'block', marginBottom: 4 }}>{label}</span>
      {children}
    </label>
  );
}

// Only what is on file shows.
export const onFile = (rows) => rows.filter(([, value]) => !isBlank(value));

export function FactRows({ rows }) {
  return (
    <dl style={{ margin: 0 }}>
      {onFile(rows).map(([label, value]) => (
        <div key={label} style={{ display: 'flex', gap: 8, fontSize: 14, lineHeight: 1.6 }}>
          <dt style={{ color: C.muted, flex: '0 0 128px' }}>{label}</dt>
          <dd style={{ margin: 0, color: C.text, minWidth: 0, overflowWrap: 'anywhere' }}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

// customer_contact_requests.relationship: the server's list (utils/intake-normalize.js SECONDARY_CONTACT_ROLES, no 'unknown').
export const RELATIONSHIPS = [
  ['spouse_partner', 'Spouse or partner'], ['family_member', 'Family member'], ['tenant', 'Tenant'], ['landlord', 'Landlord'],
  ['property_manager', 'Property manager'], ['real_estate_agent', 'Real estate agent'], ['home_buyer', 'Home buyer'],
  ['home_seller', 'Home seller'], ['lender', 'Lender'], ['other', 'Someone else'],
];
export const relationshipLabel = (value) => (RELATIONSHIPS.find(([key]) => key === value) || [null, String(value || '').replace(/_/g, ' ')])[1];
