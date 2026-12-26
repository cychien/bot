import { type ImgHTMLAttributes, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Stage } from "./Stage";
import type { Still } from "./still";

/** Told of what shows the file once it has its size on screen; gives back what undoes it. */
export type OnStand = (surface: HTMLElement) => () => void;

interface Props {
  src: string;
  name: string;
  drawing?: boolean;
  /** Its own size, when that is known before it has loaded. */
  size?: Still["size"] | undefined;
  /** Given when the picture is all there is to see of the file, not drawn from what is in it. */
  onStand?: OnStand;
  onError: () => void;
}

/** Never larger than its own size at 100%, except a drawing, which stays sharp. */
export function Picture({ src, name, drawing = false, size, onStand, onError }: Props) {
  const [natural, setNatural] = useState(size);
  return (
    <Stage>
      {({ width, height, zoom }) => {
        const fit = natural && Math.min(width / natural.width, height / natural.height, drawing ? 2 : 1);
        return (
          <Sized src={src} alt={name} ready={natural !== undefined} onStand={onStand} onError={onError}
            onLoad={event => setNatural({ width: event.currentTarget.naturalWidth || 800, height: event.currentTarget.naturalHeight || 600 })}
            className={drawing ? "block" : "block rounded-xl"}
            style={fit ? { width: natural.width * fit * zoom, height: natural.height * fit * zoom } : { visibility: "hidden", maxWidth: width }} />
        );
      }}
    </Stage>
  );
}

function Sized({ ready, onStand, ...props }: ImgHTMLAttributes<HTMLImageElement> & { ready: boolean; onStand: OnStand | undefined }) {
  const image = useRef<HTMLImageElement>(null);
  const stand = useEffectEvent(() => onStand?.(image.current!));
  useLayoutEffect(() => {
    if (ready) return stand();
  }, [ready]);
  return <img ref={image} data-surface={onStand ? true : undefined} data-page={onStand ? undefined : true} decoding="sync" draggable={false} {...props} />;
}
