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

export default function ServiceSearchResults({
  query,
  results,
  loading,
  onSelect,
  colors,
  priceFontStack = DEFAULT_FONT_STACK,
}) {
  const border = colors?.border || 'var(--border-default, #d7e4ef)';
  const card = colors?.card || 'var(--surface-primary, #fff)';
  const bg = colors?.bg || 'var(--surface-hover, #edf5fb)';
  const text = colors?.text || 'var(--text-primary, #1b2c5b)';
  const muted = colors?.muted || 'var(--text-secondary, #475569)';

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
        {results.map((svc, i) => {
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
        {!loading && results.length === 0 && (
          <div style={{ padding: '14px', textAlign: 'center', color: muted, fontSize: 14 }}>
            No services match &ldquo;{query}&rdquo;
          </div>
        )}
        {loading && results.length === 0 && (
          <div style={{ padding: '14px', textAlign: 'center', color: muted, fontSize: 14 }}>
            Searching…
          </div>
        )}
      </div>
      {results.length > 4 && (
        <div style={{ marginTop: 6, fontSize: 14, color: muted }}>
          {results.length} matches — scroll list for more
        </div>
      )}
      <TermiteInspectionHint query={query} style={{ borderColor: border, background: bg, color: muted }} />
    </>
  );
}
