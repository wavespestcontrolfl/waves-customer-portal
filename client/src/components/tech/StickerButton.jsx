// admin-ui-standard: v1
import React, { Suspense, useState } from 'react';
import { ActionFeedback, Button } from '../ui';
import { lazyPanel } from '../LazyPanel';

const StickerSheet = lazyPanel(() => import('./StickerSheet'), { dialog: 'Sticker preview' });

// Opens the sticker over the form. It shows what the boxes hold now: nothing is saved or sent.
export default function StickerButton({ disabled, children, ...sticker }) {
  const [shown, setShown] = useState(false);
  return (
    <>
      <Button disabled={disabled} onClick={() => setShown(true)}>{children}</Button>
      {shown && (
        <Suspense fallback={<ActionFeedback>Loading the sticker…</ActionFeedback>}>
          <StickerSheet {...sticker} onClose={() => setShown(false)} />
        </Suspense>
      )}
    </>
  );
}
