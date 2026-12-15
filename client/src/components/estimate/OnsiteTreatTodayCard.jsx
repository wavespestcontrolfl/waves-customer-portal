// On-site Waves Assessment "Treat today while tech is here" card
// (GATE_ESTIMATE_CONVERT_ONSITE_ASSESSMENT, owner ruling 2026-12-14).
// Always un-preselected on load; hides the future date picker only when the
// customer explicitly clicks "Treat today while tech is here".
const DEFAULT_PAYMENT_NOTE = 'If you choose today, payment follows the billing option you choose below after you confirm. Or pick any later day below.';
const CARD_STYLE = { border: '1.5px solid #0f6b5b', background: '#f2faf8', borderRadius: 12, padding: '14px 16px', marginBottom: 14 };
const EYEBROW_STYLE = { fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: '#0f6b5b', marginBottom: 4 };
const SELECTED_STYLE = { background: '#e6f4f1', border: '1px solid #0f6b5b', color: '#0b4f43', borderRadius: 8, padding: '9px 12px', fontSize: 13.5, fontWeight: 600, marginBottom: 10 };
const BASE_BTN = { borderRadius: 10, padding: '12px 14px', fontSize: 14, fontWeight: 600 };

export default function OnsiteTreatTodayCard({
  offer,
  selected,
  disabled = false,
  onSelectToday,
  onPickOtherDay,
}) {
  if (!offer?.visitId) return null;
  const serviceLabel = offer.serviceLabel || 'Visit 1';
  const note = offer.paymentNote || DEFAULT_PAYMENT_NOTE;
  const cursorStyle = { cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.55 : 1 };

  return (
    <div data-testid="onsite-treat-today-card" style={CARD_STYLE}>
      <div style={EYEBROW_STYLE}>Your tech is on site now</div>
      <div style={{ fontSize: 16, fontWeight: 700, color: '#1B2C5B', marginBottom: 4 }}>
        Want us to do Visit 1 ({serviceLabel}) today?
      </div>
      <p style={{ margin: '0 0 10px', fontSize: 13.5, lineHeight: 1.5, color: '#334155' }}>{note}</p>
      {selected ? (
        <div data-testid="onsite-treat-today-selected" style={SELECTED_STYLE}>
          Selected: Treating today while your tech is here. Choose payment below to finish.
        </div>
      ) : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {!selected ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSelectToday(offer.visitId)}
            style={{ ...BASE_BTN, ...cursorStyle, flex: '1 1 200px', background: '#1B2C5B', color: '#fff', border: '2px solid #1B2C5B' }}
          >
            Treat today while tech is here
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            onClick={onPickOtherDay}
            style={{ ...BASE_BTN, ...cursorStyle, flex: '1 1 180px', background: '#fff', color: '#1B2C5B', border: '2px solid #E7E2D7' }}
          >
            Pick a different day
          </button>
        )}
      </div>
    </div>
  );
}
