import { useEffect, useState } from "react";

/** Formats elapsed recording seconds as M:SS (e.g. 0:05, 1:23). */
export function formatElapsed(seconds) {
  const safe = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

function rmsFromBytes(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const centered = (bytes[i] - 128) / 128;
    sum += centered * centered;
  }
  return Math.min(1, Math.sqrt(sum / bytes.length) * 3.5);
}

/**
 * Tracks elapsed recording seconds and a 0..1 microphone audio level while a
 * MediaStream is actively recording. Zero network/API cost; fails silently to
 * level 0 when Web Audio is unavailable.
 */
export default function useMicMeter(stream, active) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);

  useEffect(() => {
    if (!active) {
      setElapsedSeconds(0);
      return undefined;
    }
    const startedAt = Date.now();
    setElapsedSeconds(0);
    const id = setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    return () => clearInterval(id);
  }, [active]);

  useEffect(() => {
    if (!active || !stream || typeof window === "undefined") {
      setAudioLevel(0);
      return undefined;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return undefined;
    let ctx;
    let source;
    let analyser;
    try {
      ctx = new AudioCtx();
      Promise.resolve(ctx.resume?.()).catch(() => {});
      source = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
    } catch {
      try { ctx?.close(); } catch { /* ignore */ }
      return undefined;
    }
    const buf = new Uint8Array(analyser.fftSize);
    const poll = setInterval(() => {
      try {
        analyser.getByteTimeDomainData(buf);
        setAudioLevel(rmsFromBytes(buf));
      } catch {
        /* ignore */
      }
    }, 100);
    return () => {
      clearInterval(poll);
      try { source?.disconnect(); } catch { /* ignore */ }
      try { ctx?.close(); } catch { /* ignore */ }
      setAudioLevel(0);
    };
  }, [stream, active]);

  return { elapsedSeconds, audioLevel };
}
