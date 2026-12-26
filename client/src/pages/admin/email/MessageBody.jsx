// admin-ui-standard: v1
import { useEffect, useMemo } from "react";
import { ActionFeedback } from "../../../components/ui/ActionFeedback";
import EmailBody from "./EmailBody";
import useEmailResource from "./useEmailResource";

const CID = /cid:([^"'\s)>]+)/gi;
const NONE = { pictures: [], missed: 0 };

// The name an email gives a picture in its HTML, as the picture's own header writes it.
function cidName(raw) {
  const name = raw.replace(/&amp;/gi, "&");
  try { return decodeURIComponent(name); } catch { return name; }
}

// Puts each picture where the email's HTML asks for it. The rest are only attached.
export function placePictures(html, pictures) {
  const byCid = new Map(pictures.filter((picture) => picture.cid).map((picture) => [picture.cid, picture]));
  const placed = new Set();
  const filled = String(html || "").replace(CID, (address, raw) => {
    const picture = byCid.get(cidName(raw));
    if (!picture) return address;
    placed.add(picture);
    return picture.src;
  });
  return { html: filled, attached: pictures.filter((picture) => !placed.has(picture)) };
}

function carriesPictures(message) {
  // A reply just sent has no saved copy until the mail sync brings it.
  if (String(message.id).startsWith("sent:")) return false;
  if (/cid:/i.test(message.body_html || "")) return true;
  // An email we sent is saved with no list of its files, only that it has some.
  if (!message.attachments?.length) return Boolean(message.has_attachments);
  return message.attachments.some((file) => /^image\//i.test(file.mime_type || ""));
}

function PicturedBody({ message }) {
  const [{ pictures = [], missed = 0 }, load, , state] = useEmailResource(`/api/admin/email/message/${message.id}/pictures`, NONE);
  useEffect(() => { load(); }, [load]);
  const { html, attached } = useMemo(() => placePictures(message.body_html, pictures), [message.body_html, pictures]);
  return <>
    <EmailBody html={html} text={message.body_text} />
    {(state.error || missed > 0) && <ActionFeedback error onRetry={load} className="mt-2">Some pictures did not load.</ActionFeedback>}
    {attached.length > 0 && <div className="mt-3 space-y-3">
      {attached.map((picture, index) => <img key={index} src={picture.src} alt={picture.name} className="block h-auto max-h-[70vh] max-w-full rounded-md"
        // A kind of picture this device cannot draw stays in the files under the email.
        onError={(event) => { event.currentTarget.hidden = true; }} />)}
    </div>}
  </>;
}

// One email of a conversation with its pictures, the ones in its text and the ones attached.
export default function MessageBody({ message }) {
  if (carriesPictures(message)) return <PicturedBody key={message.id} message={message} />;
  return <EmailBody html={message.body_html} text={message.body_text} />;
}
