// admin-ui-standard: v1
// The message box staff write a text in: the face, the words, Rewrite, Quick Links, a photo and the mic, with the photos
// added so far under it. The screen around it keeps the draft and sends it.
import { useRef } from "react";
import { Textarea } from "../ui";
import { useAutoGrowTextarea } from "../../hooks/useAutoGrowTextarea";
import SmsDictationAssist, { MESSAGE_BOX_MAX_HEIGHT, SmsTalkComposer, useSmsComposerDictation } from "./SmsDictationAssist";
import { useMicOffWhenHidden } from "./StaffChat";
import { TextPhotoTray, useTextPhotos } from "./TextPhotos";
import useTextBoxTools from "./TextBoxTools";

/** See useTextBoxTools for the fields shared with it. `draft` is what the box shows; getBody() is the draft right now. */
export function useTextBox({ photos, setPhotos, draft, sending, open = true, ...box }) {
  const { getBody, setBody, setLinks, report } = box;
  const inputRef = useRef(null);
  const photoTools = useTextPhotos({ attachments: photos, setAttachments: setPhotos, report });
  const tools = useTextBoxTools({ ...box, disabled: sending || photoTools.uploading });
  const dict = useSmsComposerDictation({
    selectedCustomerId: box.customerId, toNumber: box.phone, msgBody: draft, smsComposerRef: inputRef,
    setMsgBody: (next) => setBody(typeof next === "function" ? next(getBody()) : next),
  });
  useMicOffWhenHidden(open, dict.dictation);
  const markSent = (body, result) => {
    setPhotos([]);
    setLinks({});
    dict.markSubmitted(body);
    tools.recordSent(body, result);
  };
  return {
    photos, photoTools, tools, dict, inputRef, draft, sending, setBody, markSent,
    working: [sending, tools.working, photoTools.uploading, dict.hearing].some(Boolean),
    empty: !draft.trim() && !photos.length,
  };
}

/** The box itself. `children` go between the photos and what Quick Links draws. `toolsOnTap`: a box that opens already
 * written shows its buttons once tapped. `wordsOnly`: a set text whose send takes no photos or links: the mic alone. */
export default function TextBox({ box, id, label, inputClassName = "", onKeyDown, onFocus, onBlur, toolsOnTap, wordsOnly, children }) {
  const { dict, tools, photos, photoTools, inputRef, draft, sending } = box;
  useAutoGrowTextarea(inputRef, draft, MESSAGE_BOX_MAX_HEIGHT);
  return (
    <>
      <label htmlFor={id} className="sr-only">{label}</label>
      <SmsTalkComposer
        dict={dict}
        hasDraft={Boolean(draft.trim())}
        dictationSupported={dict.dictation.supported}
        disabled={sending || tools.working || dict.busy}
        busy={tools.working || photoTools.uploading || photos.length > 0}
        onToggle={dict.dictation.toggle}
        attaching={sending || photoTools.uploading}
        addAttachments={wordsOnly ? undefined : photoTools.addPhotos}
        extra={wordsOnly ? undefined : tools.buttons}
        keepOpen={toolsOnTap ? false : undefined}
      >
        {(inUse) => (
          <Textarea
            id={id}
            ref={inputRef}
            data-own-mic="true"
            rows={1}
            value={draft}
            onChange={(e) => { box.setBody(e.target.value); dict.clearTransient(); }}
            onFocus={onFocus}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
            placeholder={inUse ? "Type your message…" : undefined}
            className={`ask-bar__input ${inputClassName}`}
            readOnly={sending || tools.rewriting}
          />
        )}
      </SmsTalkComposer>
      <SmsDictationAssist dict={dict} busyFlags={[box.working]} />
      <TextPhotoTray attachments={photos} disabled={sending} onRemove={photoTools.removePhoto} />
      {children}
      {tools.below}
    </>
  );
}
