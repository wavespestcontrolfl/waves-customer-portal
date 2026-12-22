// "The customer's email bounced" on a visit card (server: email-bounce-notice.js
// markBouncedEmails, open visits only). Only the office can edit a customer's
// email, so everyone else is told who to tell.
export default function EmailBouncedNote({ bounced, office = false, className, style }) {
  if (bounced !== true) return null;
  return (
    <div className={className} style={style}>
      {office ? 'Email bounced. Ask for a new one.' : 'Email bounced. Ask for a new one and tell the office.'}
    </div>
  );
}
