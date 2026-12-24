// admin-ui-standard: v1
// Plays an alert's own sound (owner 2026-12-24: "a little icon where we can tap and hear what the sound is"). The files
// under /audio/alerts are the Waves Admin app's (ios/WavesPay/Resources/Sounds).
import { useEffect, useRef, useState } from "react";
import { Volume2 } from "lucide-react";
import { Button } from "../ui";

// One sound at a time, on the whole page.
let stopPlaying = () => {};

export default function AlertSoundButton({ sound, alertName }) {
  const [playing, setPlaying] = useState(false);
  const own = useRef(null);
  useEffect(() => () => own.current?.(), []);

  const play = () => {
    if (playing) return own.current?.();
    stopPlaying();
    const audio = new Audio(`/audio/alerts/${sound}.mp3`);
    const stop = () => {
      audio.pause();
      setPlaying(false);
    };
    own.current = stop;
    stopPlaying = stop;
    audio.onended = stop;
    setPlaying(true);
    return audio.play().catch(stop);
  };

  return (
    <Button variant="ghost" className="h-11 w-11 shrink-0 !px-0 !text-[color:var(--waves-ocean)]" aria-pressed={playing} aria-label={`Play the sound for ${alertName}`} onClick={play}>
      <Volume2 size={20} fill={playing ? "currentColor" : "none"} aria-hidden="true" />
    </Button>
  );
}
