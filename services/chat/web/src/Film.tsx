import { PlayIcon } from "@hugeicons/core-free-icons";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { OnStand } from "./Picture";
import { fitted, type Still } from "./still";
import { Icon } from "./ui/icon";
import { isIPhone } from "./ui/media";
import { Spinner } from "./ui/spinner";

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

/** An iPhone plays it in its own player, over the whole screen, and here it only rests. Elsewhere it plays here, clear of the bar. */
export function Film({ src, name, still, standing, autoPlay, onStand, onError }: Props) {
  const surface = useRef<HTMLDivElement>(null);
  const film = useRef<HTMLVideoElement>(null);
  const [size, setSize] = useState(still?.size ?? { width: 1280, height: 720 });
  const [resting, setResting] = useState(!autoPlay);
  const [played, setPlayed] = useState(false);
  const apart = isIPhone();
  const stand = useEffectEvent(onStand);
  useLayoutEffect(() => stand(surface.current!), []);
  // A browser that wants a press for sound leaves the film at its first frame, with its own play button.
  const play = () => void film.current!.play().catch(() => setResting(true));
  useEffect(() => {
    if (standing && autoPlay) play();
  }, [standing]);
  useEffect(() => {
    if (!apart) return;
    const { current: video } = film;
    // Safari leaves its controls over the film after its player, until it is told again that there are none.
    const bare = () => {
      video!.controls = true;
      video!.controls = false;
    };
    video!.addEventListener("webkitendfullscreen", bare);
    return () => video!.removeEventListener("webkitendfullscreen", bare);
  }, [apart]);
  // Safari's player does not fit a film to a turned screen when the page has only drawn its poster, so on an iPhone the still lies over it.
  return (
    <div data-drag data-empty className="viewer-room">
      <div ref={surface} data-surface data-apart={apart || undefined} className="viewer-film" style={fitted(size)}>
        <video ref={film} src={`${src}?preview`} poster={apart ? undefined : still?.frame} controls={standing && !apart} playsInline={!apart} aria-label={name} onError={onError}
          onPlay={() => setResting(false)} onPlaying={() => setPlayed(true)} onPause={() => setResting(true)}
          onLoadedMetadata={({ currentTarget: { videoWidth, videoHeight } }) => { if (videoWidth) setSize({ width: videoWidth, height: videoHeight }); }} />
        {apart && !played && still?.frame && <img src={still.frame} alt="" />}
        {apart && standing && !resting && !played && <span role="status" aria-label={`Loading ${name}`} className="animate-[fade-in_180ms_250ms_both]"><span className="poster-play"><Spinner size={26} /></span></span>}
        {apart && standing && resting && <button type="button" data-drag onClick={play} aria-label={`Play ${name}`} className="animate-fade-in"><span className="poster-play"><Icon icon={PlayIcon} size={26} /></span></button>}
      </div>
    </div>
  );
}
