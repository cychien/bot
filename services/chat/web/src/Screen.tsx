import { ArrowExpand01Icon, ArrowLeft01Icon, ArrowShrink01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import RFB from "@novnc/novnc";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { BotView, CardView } from "../../src/clientwire";
import { SCREEN_SIZE } from "../../src/wire";
import { ApiError, openScreen } from "./api";
import RichText from "./RichText";
import { pinchOn, touchOn, typeInto } from "./screenInput";
import { ScreenLink, type ScreenState } from "./screenLink";
import { type Box, type Point, WHOLE, fitting, pinched } from "./screenMoves";
import { ScreenVideo, decodesVideo, showWith } from "./screenVideo";
import { Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { KeyboardIcon } from "./ui/icon";
import { isTouch } from "./ui/media";
import { BarButton } from "./ui/page";
import { Spinner } from "./ui/spinner";

/** How long the page may be out of sight before the machine may sleep: long enough to fetch a code from another app. */
const AWAY_MS = 60_000;
const RESIZED_MS = 250;

interface Props {
  bot: BotView;
  /** A reply is on its way: the bot has the screen, and the owner watches. */
  working: boolean;
  offline: boolean;
  /** The open question of this conversation, where the chat that shows it is out of view. */
  question: CardView | null;
  /** The owner's computer whose internet connection the bot may use, by name. */
  lender: string | null;
  /** The chat is beside it, or could be. */
  beside: boolean;
  full: boolean;
  onFull: () => void;
  onStop: () => void;
  onAnswer: (text: string) => void;
  onClose: () => void;
}

/** The bot's screen, for the owner to watch, and to use while the bot does not. */
export function Screen({ bot, working, offline, question, lender, beside, full, onFull, onStop, onAnswer, onClose }: Props) {
  const frame = useRef<HTMLDivElement>(null);
  const lifted = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const [state, setState] = useState<ScreenState>({ at: "opening" });
  const [view, setView] = useState<{ rfb: RFB; canvas: HTMLCanvasElement } | null>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [shown, setShown] = useState(0);
  const density = useDensity();
  const [typingAt, setTypingAt] = useState<Point>({ x: 0, y: 0 });
  const [composing, setComposing] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const [taking, setTaking] = useState(false);
  const [waits, setWaits] = useState<string | null>(null);
  const [touch] = useState(isTouch);
  const live = state.at === "live";
  const control = live && !working;

  const link = useMemo(
    () =>
      new ScreenLink({
        open: () =>
          openScreen(bot.id).catch((error) => {
            if (error instanceof ApiError) return { why: error.message };
            throw error;
          }),
        dial: (ticket) => new WebSocket(`${location.origin.replace(/^http/, "ws")}/v1/client/screen/${ticket}`),
        decodes: decodesVideo,
        draw: (socket) =>
          new Promise((drawn) => {
            const rfb = new RFB(host.current!, socket);
            const video = new ScreenVideo(() => link.restart());
            showWith(rfb, video);
            rfb.viewOnly = true;
            rfb.scaleViewport = true;
            rfb.focusOnClick = false;
            rfb.background = "transparent";
            rfb.addEventListener("connect", () => {
              setView({ rfb, canvas: host.current!.querySelector("canvas")! });
              drawn();
            });
            rfb.addEventListener("disconnect", () => {
              video.close();
              setView((shown) => (shown?.rfb === rfb ? null : shown));
            });
          }),
        report: setState,
        waits: setWaits,
      }),
    [bot.id],
  );

  useEffect(() => {
    let away: ReturnType<typeof setTimeout> | undefined;
    let left = false;
    const turned = () => {
      clearTimeout(away);
      if (!document.hidden) {
        if (left) link.start();
        left = false;
      } else if (link.going) {
        away = setTimeout(() => {
          left = true;
          link.stop();
        }, AWAY_MS);
      }
    };
    link.start();
    document.addEventListener("visibilitychange", turned);
    return () => {
      clearTimeout(away);
      document.removeEventListener("visibilitychange", turned);
      link.stop();
    };
  }, [link]);

  // A phone's keyboard covers the screen for a while, and does not make it smaller.
  useEffect(() => {
    const area = frame.current!;
    const measure = () => {
      setShown(area.clientHeight);
      const keyboard = document.documentElement.clientHeight - document.getElementById("root")!.clientHeight;
      if (!(touch && document.activeElement === keys.current)) setBox({ width: area.clientWidth, height: area.clientHeight + keyboard });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [touch, typing]);

  useEffect(() => {
    const size = working ? SCREEN_SIZE : box && fitting(box, touch, density);
    if (!size) return;
    const timer = setTimeout(() => link.fit(size), live ? RESIZED_MS : 0);
    return () => clearTimeout(timer);
  }, [link, box, touch, density, working, live]);

  useEffect(() => {
    if (!box) return;
    let at = WHOLE;
    const zoom = (next: typeof at) => {
      at = next;
      host.current!.style.transform = `translate(${at.x}px, ${at.y}px) scale(${at.zoom})`;
    };
    zoom(WHOLE);
    return pinchOn(frame.current!, (was, now) => {
      const { left, top } = lifted.current!.getBoundingClientRect();
      const inBox = ({ x, y }: Point) => ({ x: x - left, y: y - top });
      zoom(pinched(at, box, [inBox(was[0]), inBox(was[1])], [inBox(now[0]), inBox(now[1])]));
    });
  }, [box?.width, box?.height]);

  useEffect(() => {
    if (!view) return;
    view.rfb.viewOnly = !control;
    if (!control) return;
    const area = frame.current!;
    const point = (at: Point) => {
      const { left, top } = lifted.current!.getBoundingClientRect();
      setTypingAt({ x: at.x - left, y: at.y - top });
    };
    const pressed = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      point(e);
      keys.current!.focus({ preventScroll: true });
    };
    const stopTyping = typeInto(keys.current!, view.rfb, view.canvas, (text) => link.type(text), setComposing);
    const stopTouching = touchOn(area, view.canvas, point);
    area.addEventListener("pointerdown", pressed, true);
    return () => {
      stopTyping();
      stopTouching();
      area.removeEventListener("pointerdown", pressed, true);
    };
  }, [link, view, control]);

  useEffect(() => setTaking(false), [working]);

  const covered = box ? Math.max(0, box.height - shown) : 0;
  const lift = Math.min(covered, Math.max(0, typingAt.y - shown / 2));

  return (
    <section aria-label={`${bot.name}'s screen`} className="flex h-full min-h-0 flex-col bg-white font-sans text-14 text-ink antialiased">
      <header className="flex shrink-0 items-center gap-1 pt-[var(--inset-top)] pr-2.5 pl-[var(--chat-inset,10px)] shadow-[inset_0_-1px_var(--color-line)] max-md:gap-2 max-md:px-4 max-md:pb-1.5 max-md:shadow-none">
        {!beside && <BarButton icon={ArrowLeft01Icon} label="Back to chat" onClick={onClose} />}
        <div className={cx("flex h-10 min-w-0 flex-1 items-center gap-2 max-md:h-14 max-md:flex-col max-md:items-start max-md:justify-center max-md:gap-0", beside && "pl-1.5")}>
          <h2 className="m-0 text-14 font-medium max-md:text-16 max-md:leading-5 max-md:font-semibold">Screen</h2>
          {live && <p className="m-0 truncate text-13 text-ink-3">{working ? `${bot.name} is using it` : "You have control"}</p>}
        </div>
        {live && working && (
          <Button size="sm" loading={taking} onClick={() => { setTaking(true); onStop(); }}>
            Stop and take over
          </Button>
        )}
        {control && touch && (
          <BarButton
            icon={KeyboardIcon}
            iconSize={20}
            label="Keyboard"
            aria-pressed={typing}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => (typing ? keys.current!.blur() : keys.current!.focus({ preventScroll: true }))}
          />
        )}
        {beside && (
          <>
            <IconButton icon={full ? ArrowShrink01Icon : ArrowExpand01Icon} label={full ? "Show chat" : "Hide chat"} onClick={onFull} />
            <IconButton icon={Cancel01Icon} label="Close screen" onClick={onClose} />
          </>
        )}
      </header>
      {live && waits && <Waits site={waits} lender={lender} onDismiss={() => setWaits(null)} />}
      {question && <Question card={question} onAnswer={onAnswer} onChat={beside ? onFull : onClose} />}
      <div ref={frame} className={cx("relative min-h-0 flex-1 touch-none overflow-hidden bg-[#ecece8] select-none [-webkit-touch-callout:none]", live && !control && "cursor-default")}>
        <div ref={lifted} className={cx("absolute inset-x-0 top-0 transition-[translate] duration-200", !live && "opacity-0")} style={{ height: box?.height ?? "100%", translate: `0 ${-lift}px` }}>
          <div ref={host} className="h-full origin-top-left" />
        </div>
        <textarea
          ref={keys}
          aria-label="Type on the screen"
          tabIndex={control ? 0 : -1}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onFocus={() => setTyping(true)}
          onBlur={() => setTyping(false)}
          className={cx(
            "absolute z-10 m-0 h-8 resize-none overflow-hidden rounded-md border-0 bg-white px-2 py-1 font-sans text-16 text-ink outline-none",
            composing ? "shadow-pop" : "pointer-events-none opacity-0",
          )}
          style={composingAt(touch, typingAt, box, composing)}
        />
        {state.at !== "live" && (
          <Notice>
            {state.at === "opening" && <Waiting title="Opening the screen" />}
            {state.at === "installing" && <Waiting title="Setting up the screen">The first time takes about a minute.</Waiting>}
            {state.at === "paused" && (
              <Stopped title="Paused while nobody used it" action="Resume" disabled={offline} onAct={() => link.start()}>
                An open screen keeps {bot.name}’s computer running, which uses compute hours.
              </Stopped>
            )}
            {state.at === "failed" && (
              <Stopped title="The screen did not open" action="Try again" disabled={offline} onAct={() => link.start()}>
                {state.why}
              </Stopped>
            )}
          </Notice>
        )}
      </div>
    </section>
  );
}

/** How many pixels of the device one of the page takes. It changes as the window goes to another display. */
function useDensity(): number {
  const [density, setDensity] = useState(window.devicePixelRatio);
  useEffect(() => {
    const same = window.matchMedia(`(resolution: ${density}dppx)`);
    const changed = () => setDensity(window.devicePixelRatio);
    same.addEventListener("change", changed);
    return () => same.removeEventListener("change", changed);
  }, [density]);
  return density;
}

const COMPOSED_WIDTH = 220;

/** Where an input method shows what it is putting together: at the last click, or above a phone's keyboard. */
function composingAt(touch: boolean, at: Point, box: Box | null, composing: string | null): CSSProperties {
  if (touch) return composing ? { insetInline: 8, bottom: 8 } : { left: 0, top: 0, width: 1 };
  return { left: Math.max(0, Math.min(at.x, (box?.width ?? 0) - COMPOSED_WIDTH)), top: Math.max(0, Math.min(at.y, (box?.height ?? 0) - 32)), width: COMPOSED_WIDTH };
}

function Waits({ site, lender, onDismiss }: { site: string; lender: string | null; onDismiss: () => void }) {
  return (
    <div role="status" className="flex shrink-0 items-center gap-2 bg-wash py-1.5 pr-2.5 pl-4 text-13 text-wash-ink">
      <p className="m-0 min-w-0 flex-1">To load {site}, open the Bucky app on {lender ?? "your computer"}.</p>
      <IconButton icon={Cancel01Icon} iconSize={13} label="Dismiss" onClick={onDismiss} />
    </div>
  );
}

function Question({ card, onAnswer, onChat }: { card: CardView; onAnswer: (text: string) => void; onChat: () => void }) {
  const options = card.data.multi === true || !Array.isArray(card.data.options) ? [] : card.data.options.map(String);
  return (
    <div role="group" aria-label="Question" className="flex shrink-0 flex-col gap-2 px-4 py-2.5 shadow-[inset_0_-1px_var(--color-line)]">
      <div className="max-h-24 overflow-y-auto text-14 [&_p]:m-0">
        <RichText>{String(card.data.question ?? "")}</RichText>
      </div>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <Button key={option} size="sm" variant={options.length === 1 ? "primary" : "secondary"} onClick={() => onAnswer(option)}>
            {option}
          </Button>
        ))}
        <Button size="sm" variant="ghost" onClick={onChat}>
          Answer in chat
        </Button>
      </div>
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="absolute inset-0 z-20 grid place-items-center p-6">
      <div className="flex max-w-80 flex-col items-center gap-1 text-center">{children}</div>
    </div>
  );
}

function Waiting({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <>
      <Spinner size={20} />
      <p className="m-0 mt-2 font-medium">{title}</p>
      {children && <p className="m-0 text-13 text-ink-2">{children}</p>}
    </>
  );
}

function Stopped({ title, action, disabled, onAct, children }: { title: string; action: string; disabled: boolean; onAct: () => void; children: ReactNode }) {
  return (
    <>
      <p className="m-0 font-medium">{title}</p>
      <p className="m-0 text-13 text-ink-2">{children}</p>
      <Button size="sm" className="mt-3" disabled={disabled} onClick={onAct}>
        {action}
      </Button>
    </>
  );
}
