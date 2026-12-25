// "Do on site" at the top of a stop's brief (owner 2026-12-24): who has to say yes, where the problem is, the price to say, what
// needs an OK first (facts.visit_context.do_on_site from GET /admin/schedule/:id/visit-brief). Staff only; nothing on an
// ordinary visit. The Schedule's brief and the tech Visit Brief both show it.
const titleStyle = { margin: 0, fontSize: 16, fontWeight: 600, lineHeight: 1.4, color: 'var(--tfx-text, currentColor)' };
const rowStyle = { display: 'grid', gridTemplateColumns: '88px minmax(0, 1fr)', gap: 10, padding: '6px 0', fontSize: 15, lineHeight: 1.35 };
const labelStyle = { color: 'var(--tfx-muted, currentColor)' };
const textStyle = { margin: 0, fontWeight: 500, color: 'var(--tfx-text, currentColor)', overflowWrap: 'anywhere' };

const rowsOf = (member) => member.facts?.visit_context?.do_on_site || [];

// Services at one stop share rows: the same words show once.
function mergedRows(memberBits) {
  const rows = new Map();
  for (const row of memberBits.flatMap(rowsOf)) rows.set(`${row.label}: ${row.text}`, row);
  return [...rows.entries()];
}

// The visit's note without a line this block already shows.
export function noteWithoutOnSite(note, member) {
  return rowsOf(member).reduce((text, { replaces }) => (replaces ? text.replace(replaces, '') : text), note).trim();
}

export default function DoOnSiteSection({ memberBits, style }) {
  const rows = mergedRows(memberBits);
  if (!rows.length) return null;
  return (
    <section aria-label="Do on site" style={style}>
      <h3 style={titleStyle}>Do on site</h3>
      <dl style={{ margin: 0, padding: 0 }}>
        {rows.map(([key, { label, text }]) => (
          <div key={key} style={rowStyle}>
            <dt style={labelStyle}>{label}</dt>
            <dd style={textStyle}>{text}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
