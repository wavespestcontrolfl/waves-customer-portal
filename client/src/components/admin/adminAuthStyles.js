// admin-ui-standard: v1
// Shared look for the staff auth pages (sign in, two-step, forgot, reset and
// change password). They render outside AdminLayoutV2, so they keep inline
// styles. The light values here are the Waves Admin palette (admin-waves.css);
// nobody is signed in yet, so no saved dark-mode choice is known and the dark
// values follow the device setting. Those and the focus rings live in
// index.css (.admin-auth-page).

// A direct sign-in visit never mounts AdminLayoutV2, which normally loads the gold tokens.
import '../../styles/admin-waves.css';

export const AUTH = {
  page: 'var(--auth-page, #f3f7fa)',
  card: 'var(--auth-card, #ffffff)',
  sunken: 'var(--auth-sunken, #edf5fb)',
  border: 'var(--auth-border, #d7e4ef)',
  control: 'var(--auth-control, #bfd2e2)',
  text: 'var(--auth-text, #1b2c5b)',
  muted: 'var(--auth-muted, #475569)',
  alertBg: 'var(--auth-alert-bg, #fef2f2)',
  alertText: 'var(--auth-alert-text, #b91c1c)',
};

export const ADMIN_FONT = "'Roboto', Arial, sans-serif";

export const authPageStyle = {
  background: AUTH.page,
  color: AUTH.text,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  fontFamily: ADMIN_FONT,
};

export const authTitleStyle = { fontSize: 22, fontWeight: 500, margin: 0, color: AUTH.text };
export const authIntroStyle = { fontSize: 14, lineHeight: 1.5, color: AUTH.muted, margin: '8px 0 0' };
export const authCardStyle = { background: AUTH.card, borderRadius: 14, padding: 28, border: `1px solid ${AUTH.border}` };
export const authLabelStyle = { display: 'block', color: AUTH.text, fontSize: 14, fontWeight: 500, marginBottom: 6 };

export const authInputStyle = {
  width: '100%',
  padding: '12px 14px',
  borderRadius: 6,
  border: `1px solid ${AUTH.control}`,
  fontSize: 16,
  fontFamily: ADMIN_FONT,
  color: AUTH.text,
  background: AUTH.card,
  boxSizing: 'border-box',
};

export const authErrorStyle = { marginTop: 14, padding: '10px 14px', borderRadius: 6, background: AUTH.alertBg, color: AUTH.alertText, fontSize: 14 };
export const authNoticeStyle = { marginBottom: 16, padding: '10px 14px', borderRadius: 6, background: AUTH.card, border: `1px solid ${AUTH.border}`, color: AUTH.text, fontSize: 14 };

export function authPrimaryButton(busy) {
  return {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
    minHeight: 48,
    marginTop: 18,
    border: '1px solid var(--waves-gold-border)',
    borderRadius: 6,
    background: 'var(--waves-gold)',
    color: 'var(--waves-gold-ink)',
    fontSize: 14,
    fontWeight: 500,
    fontFamily: ADMIN_FONT,
    cursor: busy ? 'wait' : 'pointer',
    opacity: busy ? 0.7 : 1,
    transition: 'background-color 0.15s ease, opacity 0.15s ease',
  };
}

export const authSecondaryButton = {
  minHeight: 44,
  border: '1px solid var(--waves-gold-border)',
  borderRadius: 6,
  background: 'var(--waves-gold)',
  color: 'var(--waves-gold-ink)',
  fontSize: 14,
  fontWeight: 500,
  fontFamily: ADMIN_FONT,
  cursor: 'pointer',
};

// Text links and link-style buttons: primary ink, underlined, 44px target.
export const authLinkStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minHeight: 44,
  color: AUTH.text,
  fontSize: 14,
  textDecoration: 'underline',
  textUnderlineOffset: 2,
};
