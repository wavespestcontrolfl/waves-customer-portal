import { useCallback, useEffect, useRef, useState } from 'react';
import useDictationPending from './dictationPending';

/**
 * Sends a Waves AI question once its spoken words are in the box (owner
 * 2026-12-22: "It should automatically send after we click the microphone
 * button"). Give the returned function to DictationButton's `onDone`. The send
 * waits until the mic has let go and the box is not `busy` (a photo attaching). One
 * recording sends once: a request that fails keeps its words for a manual retry.
 */
export default function useSendWhenSpoken(send, busy) {
  const dictating = useDictationPending();
  const [spoken, setSpoken] = useState(false);
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    if (!spoken || dictating || busy) return;
    setSpoken(false);
    sendRef.current();
  }, [spoken, dictating, busy]);
  return useCallback(() => setSpoken(true), []);
}
