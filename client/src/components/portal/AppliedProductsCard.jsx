import { COLORS as B, FONTS } from '../../theme-brand';
import Icon from '../Icon';

export const PRODUCTS_SAFETY_URL = 'https://www.wavespestcontrol.com/products-and-safety/';
export const APPLIED_PRODUCTS_CHIP = 'Products & Safety';
export const APPLIED_PRODUCTS_HEADING = 'Products applied during your visits';

export function safeExternalHttpsUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function formatAppliedDate(dateStr) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!match) return null;
  const parsed = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export default function AppliedProductsCard({
  items = null,
  data = null,
  compact = false,
  card,
  subtle,
  sectionTitle,
  secondaryButton,
  muted = '#475569',
}) {
  const rawItems = items !== null ? items : data?.appliedProducts;
  const list = Array.isArray(rawItems) ? rawItems : [];

  return (
    <section id="portal-products-safety" data-glass="card" style={{ ...card, padding: 20, fontFamily: FONTS.body }}>
      <div style={{ marginBottom: 14 }}>
        <div data-glass="chip" style={sectionTitle}>
          <Icon name="flask" size={14} strokeWidth={2} />
          {APPLIED_PRODUCTS_CHIP}
        </div>
        <h2 style={{ margin: '8px 0 4px', fontSize: 20, fontWeight: 700, color: B.glassNavy }}>
          {APPLIED_PRODUCTS_HEADING}
        </h2>
        <div style={{ fontSize: 14, color: muted, lineHeight: 1.45 }}>
          Active ingredients, EPA numbers, and official labels for products logged on your completed visits.
        </div>
      </div>

      {!list.length ? (
        <div style={{
          padding: 14,
          borderRadius: 8,
          background: subtle,
          border: '1px solid #E7E2D7',
          fontSize: 14,
          color: muted,
          lineHeight: 1.5,
        }}>
          Applied product labels will appear here after your completed visits.
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 10 }}>
          {list.map((item) => {
            const labelHref = safeExternalHttpsUrl(item.labelUrl);
            const sdsHref = safeExternalHttpsUrl(item.sdsUrl);
            const appliedOn = formatAppliedDate(item.lastAppliedDate);
            const details = [
              `EPA Reg: ${item.epaReg || 'Not EPA-registered'}`,
              item.activeIngredient ? `Active: ${item.activeIngredient}` : null,
              item.signalWord ? `Signal: ${item.signalWord}` : null,
              appliedOn ? `Last applied: ${appliedOn}` : null,
            ].filter(Boolean).join(' · ');

            return (
              <article
                key={item.key || item.name}
                style={{
                  padding: 14,
                  borderRadius: 8,
                  background: subtle,
                  border: '1px solid #E7E2D7',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: compact ? 'stretch' : 'center',
                  flexDirection: compact ? 'column' : 'row',
                  gap: 12,
                }}
              >
                <div style={{ minWidth: 0, flex: compact ? '1 1 auto' : '1 1 220px' }}>
                  <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>{item.name}</div>
                  <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.45 }}>{details}</div>
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                  {labelHref && (
                    <a
                      href={labelHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-glass-accent=""
                      style={{
                        ...secondaryButton,
                        textDecoration: 'none',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <Icon name="document" size={14} strokeWidth={2} />
                      <span>EPA Label</span>
                    </a>
                  )}
                  {sdsHref && (
                    <a
                      href={sdsHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-glass-accent=""
                      style={{
                        ...secondaryButton,
                        textDecoration: 'none',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <Icon name="document" size={14} strokeWidth={2} />
                      <span>SDS Sheet</span>
                    </a>
                  )}
                  {!labelHref && !sdsHref && (
                    <span style={{ fontSize: 14, color: muted }}>On file with Waves Pest Control</span>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      <div style={{ marginTop: 14 }}>
        <a
          href={PRODUCTS_SAFETY_URL}
          target="_blank"
          rel="noopener noreferrer"
          data-glass-accent=""
          style={{
            ...secondaryButton,
            textDecoration: 'none',
            width: compact ? '100%' : 'auto',
            boxSizing: 'border-box',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
          }}
        >
          <Icon name="shield" size={14} strokeWidth={2} />
          <span>View Waves Products &amp; Safety Guide</span>
        </a>
      </div>
    </section>
  );
}
