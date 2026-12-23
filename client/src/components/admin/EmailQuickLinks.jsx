// admin-ui-standard: v1
import { useEffect, useState } from "react";
import useLinkLibrary from "../../hooks/useLinkLibrary";
import { STATIC_COMPOSER_LINKS, STATIC_BOOKING_LINKS, libraryLinkClause } from "../../lib/composerLinks";
import { HOW_TO_CAPTION, HOW_TO_GUIDE_LINKS } from "../../lib/howToGuides";
import { Link2 } from "lucide-react";
import BoxButton from "../../pages/admin/email/BoxButton";
import InsertLinkSheet from "./InsertLinkSheet";

export default function EmailQuickLinks({ active, recipient, disabled, onInsert }) {
  const [open, setOpen] = useState(false);
  const library = useLinkLibrary(active && open);
  useEffect(() => {
    setOpen(false);
  }, [active, recipient]);

  const pick = (link) => {
    // The email send endpoint does not own SMS bearer activation/consent.
    // Only the public library, referral partners, login and how-to links enter
    // this draft; guide delivery remains the existing send-prep action inside
    // the shared sheet.
    if (link.category === "partners") {
      onInsert({
        url: link.url || "",
        clause: libraryLinkClause(link),
        category: link.category,
        phone: link.phone || "",
        guide: null,
        subject: null,
      });
      setOpen(false);
      return;
    }
    const url = /^https?:\/\//i.test(link.url) ? link.url : `https://${link.url}`;
    const resolved = { ...link, url };
    // A how-to guide also offers its title as the subject of a new email.
    const guide = Array.isArray(link.steps) ? resolved : null;
    onInsert({ url, clause: libraryLinkClause(resolved), guide, subject: guide ? guide.title : null });
    setOpen(false);
  };

  return <>
    <BoxButton label="Quick Links" icon={Link2} disabled={disabled} aria-haspopup="dialog"
      onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setOpen(true); }} />
    <InsertLinkSheet open={active && open} onClose={() => setOpen(false)}
      layer={1100} links={[...STATIC_COMPOSER_LINKS, ...(library.referralPartners || []), ...STATIC_BOOKING_LINKS, ...HOW_TO_GUIDE_LINKS, ...library.labels, ...(library.links || [])]}
      loading={library.loading} error={library.error} onRetry={library.retry}
      recipientSearch={recipient} prepChannel="email" onPick={pick}
      groupCaptions={{ customer: "Account links open after the customer signs in.", partners: "Local pros you refer out — name, phone, and optional link.", howto: HOW_TO_CAPTION }} />
  </>;
}
