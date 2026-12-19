import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./icons";

export const MOTION_DURATION_MS = {
  "game-inserted": 1500,
  "sign-in-complete": 595,
  "saved-on-device": 300,
  "cloud-backup-syncing": 800,
  "cloud-backup-complete": 498,
  "link-connected": 902,
  "waiting-for-friend": 1494,
  "friend-added": 595,
  "resume-game": 400,
  "game-paused": 700,
} as const;

export type MotionName = keyof typeof MOTION_DURATION_MS;
type Cue = { name: MotionName; id: number; label?: string; compact?: boolean };
/** `compact` shows a small badge in the corner instead of the full-screen art, so it never covers the running game. */
type CueOptions = { label?: string; holdMs?: number; compact?: boolean };

/**
 * Run a one-shot decorative cue without delaying the action it celebrates. `holdMs` keeps a short
 * cue up long enough to read; it rests on its last frame.
 */
export function useMotionCue() {
  const [cue, setCue] = useState<Cue | null>(null);
  const nextId = useRef(0);
  const timer = useRef<number | null>(null);
  const play = useCallback((name: MotionName, { label, holdMs = 0, compact }: CueOptions = {}) => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    const id = ++nextId.current;
    setCue({ name, id, label, compact });
    timer.current = window.setTimeout(() => {
      setCue((current) => (current?.id === id ? null : current));
      timer.current = null;
    }, Math.max(MOTION_DURATION_MS[name] + 250, holdMs));
  }, []);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  return { cue, play };
}

/** Animated WebP, APNG fallback, and a still frame for either reduced-motion setting. */
export function MotionArt({ name, reduceMotion, className = "", onReady }: {
  name: MotionName;
  reduceMotion: boolean;
  className?: string;
  onReady?: () => void;
}) {
  const base = `/animations/${name}`;
  return (
    <picture className={`motion-art ${className}`} aria-hidden="true">
      <source media="(prefers-reduced-motion: reduce)" srcSet={`${base}-poster.png`} />
      {!reduceMotion && <source type="image/webp" srcSet={`${base}.webp`} />}
      <img src={reduceMotion ? `${base}-poster.png` : `${base}.apng`} width="384" height="256" alt="" onLoad={onReady} onError={onReady} />
    </picture>
  );
}

export function MotionCue({ cue, reduceMotion }: { cue: Cue | null; reduceMotion: boolean }) {
  if (cue?.compact) {
    return (
      <div key={cue.id} className="lcd-badge" aria-hidden="true">
        <Icon name="check" size={12} />
        <span className="px">{cue.label}</span>
      </div>
    );
  }
  return cue ? (
    <div className="motion-cue" aria-hidden="true">
      <MotionArt key={cue.id} name={cue.name} reduceMotion={reduceMotion} />
      {cue.label && <span className="px">{cue.label}</span>}
    </div>
  ) : null;
}
