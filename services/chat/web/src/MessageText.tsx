import { createContext, lazy, memo, Suspense, useLayoutEffect, useRef, useState } from "react";
import { type Live, liveReply } from "./store";
import { FADE_MS, STAGGER_MS, TextReveal } from "./textReveal";

/** The bot whose workspace the links in a message name files of. */
export const BotFiles = createContext<string | null>(null);

const PlainText = ({ children }: { children: string }) => <span className="whitespace-pre-wrap">{children}</span>;
const loadRichText = () => import("./RichText").catch(() => ({ default: PlainText }));
const RichText = lazy(loadRichText);

export const MessageText = memo(function MessageText({ children }: { children: string }) {
  return (
    <Suspense fallback={<PlainText>{children}</PlainText>}>
      <RichText>{children}</RichText>
    </Suspense>
  );
});

// The Desk sends "finished" and the saved reply in separate frames.
export function useReplyTransition(live: Live | null) {
  const turn = live?.turn.id;
  const latest = useRef(live);
  const [closing, setClosing] = useState<Live | null>(null);
  const [reveal, setReveal] = useState<ReplyMotion>();
  useLayoutEffect(() => {
    if (live) latest.current = live;
  }, [live]);
  useLayoutEffect(() => {
    if (turn) {
      setClosing(null);
      void loadRichText();
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
      if (reduced.matches || !Element.prototype.animate) {
        setReveal(undefined);
        return;
      }
      setReveal(new ReplyMotion(turn, !liveReply(live!).text));
      const stop = () => setReveal(undefined);
      reduced.addEventListener("change", stop);
      return () => reduced.removeEventListener("change", stop);
    }
    if (!latest.current) return;
    setClosing(latest.current);
    latest.current = null;
    const timer = window.setTimeout(() => {
      setClosing(null);
      setReveal(undefined);
    }, FADE_MS + STAGGER_MS);
    return () => window.clearTimeout(timer);
  }, [turn]);
  // The effect above keeps the reply one render after the turn ends; until then the last one stands in, so its row stays.
  return { closing: closing ?? (live ? null : latest.current), reveal };
}

interface ReplyProps {
  children: string;
  streaming: boolean;
  reveal?: ReplyMotion;
}

export class ReplyMotion {
  private words = new TextReveal();
  private height: number | undefined;
  private resize?: Animation;
  private running = new WeakMap<HTMLElement, { start: number; animation: Animation }>();

  /** `fresh`: nothing of the reply shows yet, so its first line grows in like the rest. */
  constructor(readonly turn: string, fresh: boolean) {
    this.height = fresh ? 0 : undefined;
  }

  resizeToFit(el: HTMLElement) {
    const resizing = this.resize?.playState === "running" && (this.resize.effect as KeyframeEffect).target === el;
    const height = resizing ? el.getBoundingClientRect().height : this.height;
    this.resize?.cancel();
    const target = el.getBoundingClientRect().height;
    this.height = target;
    if (height !== undefined && height !== target) {
      this.resize = el.animate(
        { height: [height + "px", target + "px"], overflow: ["clip", "clip"] },
        { duration: 120, easing: target - height > 120 ? "linear" : "ease-out" },
      );
    }
  }

  fadeWords(el: HTMLElement, text: string) {
    const spans = Array.from(el.querySelectorAll<HTMLElement>("[data-word]"));
    const now = performance.now();
    const starts = this.words.schedule(text, spans.map((span) => Number(span.dataset.word)), now);
    for (const span of spans) {
      const start = starts.get(Number(span.dataset.word));
      const previous = this.running.get(span);
      if (previous?.start === start) continue;
      previous?.animation.cancel();
      if (start === undefined) {
        this.running.delete(span);
        continue;
      }
      const animation = span.animate(
        [{ opacity: 0, filter: "blur(2px)" }, { opacity: 1, filter: "blur(0)" }],
        { duration: FADE_MS, delay: start - now, fill: "backwards", easing: "cubic-bezier(.22,.61,.36,1)" },
      );
      this.running.set(span, { start, animation });
    }
    return starts.size > 0;
  }
}

function AnimatedReply({ children, streaming, reveal }: ReplyProps) {
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || !reveal) return;
    reveal.resizeToFit(el);
    const fading = reveal.fadeWords(el, children);
    if (!streaming || !fading) return;
    el.setAttribute("data-revealing", "");
    const timer = window.setTimeout(() => el.removeAttribute("data-revealing"), FADE_MS);
    return () => {
      window.clearTimeout(timer);
      el.removeAttribute("data-revealing");
    };
  }, [children, reveal, streaming]);
  return (
    <div ref={body} aria-busy={streaming} className={streaming ? "reply streaming" : "reply"}>
      <RichText animate={!!reveal}>{children}</RichText>
    </div>
  );
}

export const ReplyText = memo(function ReplyText(props: ReplyProps) {
  return (
    <Suspense fallback={<div className="reply"><PlainText>{props.children}</PlainText></div>}>
      <AnimatedReply {...props} />
    </Suspense>
  );
});
