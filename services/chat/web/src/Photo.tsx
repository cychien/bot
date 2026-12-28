import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { OnStand } from "./Picture";
import { Loading } from "./previewFile";
import { fitted, type Still } from "./still";
import { useZoom } from "./useZoom";

interface Props {
  src: string;
  name: string;
  /** Its own size, when that is known before it has loaded. */
  size: Still["size"] | undefined;
  /** Whether it has its size on screen. */
  standing: boolean;
  onStand: OnStand;
  onTap: () => void;
  onAway: () => void;
  onError: () => void;
}

export function Photo({ src, name, size, standing, onStand, onTap, onAway, onError }: Props) {
  const image = useRef<HTMLImageElement>(null);
  const [natural, setNatural] = useState(size);
  const { zoomed, fingers } = useZoom(image, { onTap, onAway });
  const stand = useEffectEvent(onStand);
  const ready = natural !== undefined;
  useLayoutEffect(() => {
    if (ready) return stand(image.current!);
  }, [ready]);
  return (
    <div data-drag={!zoomed || undefined} className="viewer-room" {...(standing && fingers)}>
      {!ready && <Loading />}
      <img ref={image} data-surface src={src} alt={name} decoding="sync" draggable={false} className="viewer-photo" style={natural ? fitted(natural) : { visibility: "hidden" }}
        onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => setNatural({ width: naturalWidth, height: naturalHeight })} onError={onError} />
    </div>
  );
}
