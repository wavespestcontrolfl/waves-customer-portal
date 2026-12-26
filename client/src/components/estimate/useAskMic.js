import { useCallback, useEffect, useRef, useState } from 'react';
import { clipForm, createAudioRecorder, guardRecording, pickRecorderMime, requestMicStream, stopQuietly } from '../../hooks/clipRecorder';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
// The server hears the first 30 seconds (services/ask-voice-clip.js), so recording stops there too.
const MAX_MS = 30 * 1000;
const NOT_HEARD = 'We could not hear that. Try again, or type your question.';
const NO_MIC = 'Your microphone is off for this page. Type your question instead.';

export const canRecord = () => typeof window !== 'undefined' && Boolean(window.MediaRecorder && navigator.mediaDevices?.getUserMedia);

async function sendClip(blob, { token, askToken, signal }) {
  const response = await fetch(`${API_BASE}/public/estimates/${token}/ask-voice`, {
    method: 'POST', headers: { 'X-Estimate-Ask-Token': askToken || '' }, body: clipForm(blob), signal,
  });
  const body = await response.json().catch(() => ({}));
  const words = String(body.text || '').trim();
  if (response.ok && words) return words;
  throw new Error(response.status === 422 || response.status === 429 ? body.error : NOT_HEARD);
}

// Records one question on an estimate and hands its words to `onHeard`. phase: idle, starting, recording, sending.
export default function useAskMic({ token, askToken, onHeard, onProblem }) {
  const [phase, setPhase] = useState('idle');
  // The recording under way: { recorder, abort, keep }. Null at rest.
  const live = useRef(null);

  const cancel = useCallback(() => {
    const session = live.current;
    live.current = null;
    session?.abort.abort();
    stopQuietly(session?.recorder);
    setPhase('idle');
  }, []);
  useEffect(() => cancel, [cancel]);

  const send = async (session, blob) => {
    if (live.current !== session) return;
    setPhase('sending');
    let words = null;
    let problem = NOT_HEARD;
    try {
      words = await sendClip(blob, { token, askToken, signal: session.abort.signal });
    } catch (err) { problem = err.message || NOT_HEARD; }
    if (live.current !== session) return;
    live.current = null;
    setPhase('idle');
    if (words) onHeard(words);
    else onProblem(problem);
  };

  const record = (session, stream) => {
    const release = () => stream.getTracks().forEach((track) => track.stop());
    if (live.current !== session) return release();
    let recorder;
    try { recorder = createAudioRecorder(stream, pickRecorderMime()); } catch (err) { release(); throw err; }
    session.recorder = recorder;
    const chunks = [];
    const unguard = guardRecording(() => stopQuietly(recorder), MAX_MS);
    recorder.ondataavailable = (event) => { if (event.data?.size) chunks.push(event.data); };
    recorder.onstop = () => {
      unguard?.();
      release();
      void send(session, new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
    };
    if (!unguard) { release(); return cancel(); }
    recorder.start();
    return setPhase('recording');
  };

  const start = async () => {
    if (live.current) return;
    const session = { recorder: null, abort: new AbortController() };
    live.current = session;
    setPhase('starting');
    try {
      record(session, await requestMicStream());
    } catch {
      if (live.current !== session) return;
      cancel();
      onProblem(NO_MIC);
    }
  };

  return { phase, start, cancel, finish: () => stopQuietly(live.current?.recorder) };
}
