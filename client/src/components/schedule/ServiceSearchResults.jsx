import {
  isTermiteInspectionSearch,
  MEMBER_TERMITE_INSPECTION_HINT,
  servicePickerSubtitle,
} from '@service-search';

const DEFAULT_FONT_STACK = "'Roboto', -apple-system, BlinkMacSystemFont, sans-serif";

export function ServicePickerSubtitle({ service, className, style }) {
  const subtitle = servicePickerSubtitle(service);
  if (!subtitle) return null;
  return (
    <span className={className} style={{ display: 'block', fontSize: 14, fontWeight: 400, lineHeight: 1.3, ...style }}>
      {subtitle}
    </span>
  );
}

export function TermiteInspectionHint({ query, loading = false, error = null, className, style }) {
  if (loading || error || !isTermiteInspectionSearch(query)) return null;
  return (
    <div
      role="note"
      data-testid="member-termite-inspection-hint"
      className={className}
      style={{
        marginTop: 6,
        padding: '8px 12px',
        borderRadius: 14,
        border: '1px solid var(--border-default, #d7e4ef)',
        background: 'var(--surface-hover, #edf5fb)',
        color: 'var(--text-secondary, #475569)',
        fontSize: 14,
        lineHeight: 1.4,
        ...style,
      }}
    >
      {MEMBER_TERMITE_INSPECTION_HINT}
    </div>
  );
}

const DEFAULT_COLORS = {
  border: 'var(--border-default, #d7e4ef)',
  card: 'var(--surface-primary, #fff)',
  bg: 'var(--surface-hover, #edf5fb)',
  text: 'var(--text-primary, #1b2c5b)',
  muted: 'var(--text-secondary, #475569)',
};

function emptyNote({ loading, failed, query }) {
  if (loading) return 'Searching…';
  return failed ? 'Services could not be loaded. Change the search to try again.' : `No services match “${query}”`;
}

// `results` null = the search failed.
export default function ServiceSearchResults({
  query,
  results,
  loading,
  onSelect,
  colors,
  priceFontStack = DEFAULT_FONT_STACK,
}) {
  const failed = !loading && !results;
  const rows = results || [];
  const { border, card, bg, text, muted } = { ...DEFAULT_COLORS, ...colors };

  return (
    <>
      <div
        style={{
          marginTop: 8,
          background: card,
          border: `1px solid ${border}`,
          borderRadius: 14,
          maxHeight: 280,
          overflowWrap: 'anywhere',
          overflowY: 'auto',
          WebkitOverflowScrolling: 'touch',
        }}
      >
        {rows.map((svc, i) => {
          const price = svc.base_price ?? svc.priceMin;
          return (
            <button
              type="button"
              key={`${svc.id || svc.name}-${i}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSelect(svc)}
              className="appointment-result-row bg-transparent u-focus-ring"
              style={{
                width: '100%',
                textAlign: 'left',
                font: 'inherit',
                border: 'none',
                padding: '12px 14px',
                cursor: 'pointer',
                borderBottom: `1px solid ${border}`,
                fontSize: 14,
                color: text,
                minHeight: 48,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontWeight: 500 }}>{svc.name}</span>
                <ServicePickerSubtitle service={svc} style={{ color: muted }} />
              </span>
              {price != null && (
                <span style={{ color: text, fontFamily: priceFontStack, fontSize: 14, whiteSpace: 'nowrap' }}>
                  ${Number(price).toFixed(2)}
                </span>
              )}
            </button>
          );
        })}
        {!rows.length && (
          <div role={failed ? 'alert' : undefined} style={{ padding: '14px', textAlign: 'center', color: failed ? text : muted, fontSize: 14 }}>
            {emptyNote({ loading, failed, query })}
          </div>
        )}
      </div>
      {rows.length > 4 && (
        <div style={{ marginTop: 6, fontSize: 14, color: muted }}>
          {rows.length} matches — scroll list for more
        </div>
      )}
      <TermiteInspectionHint query={query} style={{ borderColor: border, background: bg, color: muted }} />
    </>
  );
}
