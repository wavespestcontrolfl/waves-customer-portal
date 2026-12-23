import { useEffect, useRef, useState } from 'react';

// The Ask Waves box's text and its marks. Each page mounts a fresh box. `askDraft`,
// held by the admin frame, hands it the text left unsent on the page before. A
// question already sent never carries over: it could run twice.
export default function useAskText(askDraft, loading) {
  const [prompt, setPrompt] = useState(() => askDraft?.text || '');
  const sentRef = useRef('');
  const dictationUsedRef = useRef(askDraft?.dictated === true);
  const pastedRef = useRef(askDraft?.pasted === true);
  // Every render: a send can start and fail without changing the text.
  useEffect(() => {
    if (!askDraft) return;
    const text = loading || prompt.trim() === sentRef.current ? '' : prompt;
    const kept = text !== '';
    Object.assign(askDraft, { text, dictated: kept && dictationUsedRef.current, pasted: kept && pastedRef.current });
  });
  return { prompt, setPrompt, sentRef, dictationUsedRef, pastedRef };
}
