// admin-ui-standard: v1
import React, { Suspense, useState } from 'react';
import { ActionFeedback, Button } from '../ui';
import { lazyPanel } from '../LazyPanel';

const StickerSheet = lazyPanel(() => import('./StickerSheet'), { dialog: 'Sticker preview' });

// Opens the sticker over the form. It shows what the boxes hold now: nothing is saved or sent. `readInspector` gives
// the name typed beside the signature at that moment.
export default function StickerButton({ readInspector, disabled, children, ...sticker }) {
  const [shown, setShown] = useState(null);
  return (
    <>
      <Button disabled={disabled} onClick={() => setShown({ inspector: readInspector?.() })}>{children}</Button>
      {shown && (
        <Suspense fallback={<ActionFeedback>Loading the sticker…</ActionFeedback>}>
          <StickerSheet {...sticker} {...shown} onClose={() => setShown(null)} />
        </Suspense>
      )}
    </>
  );
}
