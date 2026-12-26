import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { OnStand } from "./Picture";
import type { Still } from "./still";

/** How much larger than itself a small film is shown at most. */
const LARGEST = 2;

interface Props {
  src: string;
  name: string;
  still: Still | null;
  /** Whether it has its size on screen. */
  standing: boolean;
  autoPlay: boolean;
  onStand: OnStand;
  onError: () => void;
}

export function Film({ src, name, still, standing, autoPlay, onStand, onError }: Props) {
  const film = useRef<HTMLVideoElement>(null);
  const [{ width, height }, setSize] = useState(still?.size ?? { width: 1280, height: 720 });
  const stand = useEffectEvent(onStand);
  useLayoutEffect(() => stand(film.current!), []);
  useEffect(() => {
    // A browser that wants a press for sound leaves the film at its first frame, with its own play button.
    if (standing && autoPlay) film.current!.play().catch(() => {});
  }, [standing]);
  return (
    <video ref={film} data-surface src={`${src}?preview`} poster={still?.frame} controls={standing} playsInline aria-label={name} onError={onError}
      onLoadedMetadata={({ currentTarget: { videoWidth, videoHeight } }) => { if (videoWidth) setSize({ width: videoWidth, height: videoHeight }); }}
      className="viewer-film" style={{ aspectRatio: `${width} / ${height}`, "--ratio": width / height, "--largest": `${width * LARGEST}px` } as React.CSSProperties} />
  );
}
