import { COLORS as B, FONTS } from '../../theme-brand';

// Customer-facing bounced-email banner (no auto-send, links to existing ProfileEditCard).
export default function EmailBounceBanner({ emailBounce, onUpdateEmail, canEditEmail }) {
  if (!emailBounce?.bounced) return null;
  const allowEdit = typeof canEditEmail === 'object' ? canEditEmail?.profileEdit === true : canEditEmail !== false;
  const masked = emailBounce.maskedEmail || 'your email';
  const openEditor = () => {
    if (typeof onUpdateEmail === 'function') {
      onUpdateEmail();
      return;
    }
    window.dispatchEvent(new CustomEvent('waves:open-account-menu'));
  };
  return (
    <div
      data-testid="email-bounce-banner"
      role="alert"
      style={{
        marginTop: 14,
        padding: '12px 14px',
        borderRadius: 10,
        background: '#FEF2F2',
        border: '1px solid #FECACA',
        color: '#7F1D1D',
        fontFamily: FONTS.body,
        fontSize: 15,
        lineHeight: 1.5,
      }}
    >
      <div>
        Emails to <strong>{masked}</strong> bounced, so you may miss service reports and receipts.
      </div>
      {allowEdit ? (
        <button
          type="button"
          onClick={openEditor}
          style={{
            marginTop: 10,
            minHeight: 40,
            padding: '8px 14px',
            borderRadius: 8,
            border: '1px solid #FCA5A5',
            background: '#FFFFFF',
            color: B.glassNavy,
            fontFamily: FONTS.body,
            fontSize: 14,
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          Update email
        </button>
      ) : (
        <div style={{ marginTop: 6, fontSize: 14 }}>
          Call (941) 297-5749 or message us to update your email.
        </div>
      )}
    </div>
  );
}
