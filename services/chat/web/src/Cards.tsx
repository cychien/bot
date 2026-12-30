// A card an ability shows in a bot's chat, drawn from its view in the catalog (spec/ability.md, Views): a json-render
// spec over Bucky's own components, so every ability's cards look like the rest of the app, and every button is one of
// the effects the spec lists.
import { defineCatalog } from "@json-render/core";
import { JSONUIProvider, Renderer, type Spec, defineRegistry, useBoundProp, useStateValue } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ApprovalCard } from "./ApprovalCard";
import { AutomationCard } from "./AutomationCard";
import { CardHead } from "./cardParts";
import { ConnectCard } from "./ConnectCard";
import { QuestionCard } from "./QuestionCard";
import RichText from "./RichText";
import { z } from "zod";
import { BUILT_IN } from "../../src/abilityFormat";
import { cardView } from "../../src/catalog";
import type { CardView } from "../../src/clientwire";
import { type ShareKind, shareKind } from "../../src/wire";
import { cardAction, explain } from "./api";
import { pickedOptions } from "./cardAnswer";
import { CheckIcon, GitMergeIcon, GitPullRequestIcon } from "@hugeicons/core-free-icons";
import { Button, ButtonAnchor } from "./ui/button";
import { Pill } from "./ui/panel";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { Checkbox } from "./ui/field";
import { SmoothHeight } from "./ui/motion";

const tone = z.enum(["normal", "muted", "warn", "good"]).nullish();
const gap = z.enum(["s", "m", "l"]).nullish();
const text = z.string().nullish();

const catalog = defineCatalog(schema, {
  components: {
    Stack: { props: z.object({ gap }), slots: ["default"], description: "Children top to bottom" },
    Row: { props: z.object({ gap, align: z.enum(["start", "end", "between"]).nullish() }), slots: ["default"], description: "Children side by side" },
    PullRequest: { props: z.object({ title: text, repo: text, number: z.number(), additions: z.number().nullish(), deletions: z.number().nullish(), preview: text, open: z.boolean() }), description: "GitHub pull request and optional preview" },
    Question: { props: z.object({ question: text, context: text, options: z.array(z.string()).nullish(), multi: z.boolean().nullish(), screen: z.boolean().nullish(), chrome: z.boolean().nullish(), value: z.unknown() }), description: "Bucky's question; emits choose, dismiss, screen and chrome" },
    Connect: { props: z.object({ id: text, title: text, reason: text, address: text }), description: "Bucky's request for a connection; emits dismiss" },
    Approval: { props: z.object({ title: text, detail: text, machine: text, url: text }), description: "Bucky's request for the owner's approval" },
    Automation: { props: z.object({ title: text, on: text, when: text, at: z.number().nullish(), timezone: text, paused: z.boolean().nullish() }), description: "An automation the bot set up; emits open" },
    Heading: { props: z.object({ text }), description: "A heading" },
    Text: { props: z.object({ text, tone }), description: "A line of text" },
    Markdown: { props: z.object({ text }), description: "Markdown, without raw HTML or images" },
    Badge: { props: z.object({ text, tone }), description: "A short label" },
    Facts: { props: z.object({ items: z.array(z.object({ label: z.string(), value: z.unknown() })).nullish() }), description: "Label and value pairs" },
    List: { props: z.object({ items: z.array(z.unknown()).nullish(), ordered: z.boolean().nullish() }), description: "A list" },
    Image: { props: z.object({ src: text, alt: text }), description: "An image by https URL" },
    Gallery: { props: z.object({ images: z.array(z.unknown()).nullish() }), description: "Images side by side" },
    Progress: { props: z.object({ value: z.number().nullish(), label: text }), description: "Progress from 0 to 1" },
    Divider: { props: z.object({}), description: "A line between parts" },
    Link: { props: z.object({ label: text, href: text }), description: "An https link" },
    Button: { props: z.object({ label: text, tone: z.enum(["primary", "normal", "danger"]).nullish(), disabled: z.boolean().nullish() }), description: "Emits press" },
    TextInput: { props: z.object({ label: text, value: z.unknown(), placeholder: text, multiline: z.boolean().nullish() }), description: "Text bound to state" },
    Select: { props: z.object({ label: text, value: z.unknown(), options: z.array(z.object({ value: z.unknown(), label: z.string() })).nullish() }), description: "One of several" },
    Toggle: { props: z.object({ label: text, value: z.unknown() }), description: "On or off" },
    Choices: { props: z.object({ options: z.array(z.string()).nullish(), multi: z.boolean().nullish(), value: z.unknown() }), description: "Pick one, or several then Send; emits choose" },
  },
  actions: {},
});

/** The options the owner picked in a question, once they answered with them. */
const Picked = createContext<string[] | null>(null);
const Said = createContext<string | null>(null);
const Resolving = createContext(false);
type CardState = { id: string; share?: ShareKind; open: boolean; outcome: string | null; screenClosed: boolean; chromeHere: boolean | null; offline: boolean };
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

/** How long a picked option shows its tick before its card folds. */
const TICK_MS = 420;
const FOLD_MS = 220;

const https = (url: unknown): string | null => (typeof url === "string" && /^https:\/\//.test(url) ? url : null);
const shown = (value: unknown): string => (value === null || value === undefined ? "" : String(value));

const { registry } = defineRegistry(catalog, {
  components: {
    Stack: ({ props, children }) => <div className={`jr-stack jr-gap-${props.gap ?? "m"}`}>{children}</div>,
    Row: ({ props, children }) => <div className={`jr-row jr-gap-${props.gap ?? "s"} jr-align-${props.align ?? "start"}`}>{children}</div>,
    PullRequest: ({ props: { title, repo, number, additions, deletions, preview, open } }) => {
      const merged = useStateValue<string>("/card/outcome") === "Merged";
      const url = repo && /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.split("/").some(part => part === "." || part === "..") && Number.isSafeInteger(number) && number > 0
        ? `https://github.com/${repo}/pull/${number}` : null;
      return (
        <>
          <CardHead
            mark={<Icon icon={merged ? GitMergeIcon : GitPullRequestIcon} size={20} />}
            tile={merged ? "merged" : open ? "open" : "bot"}
            title={title}
            detail={<>{repo} #{number}
              {additions != null && deletions != null && <> · <span className="whitespace-nowrap"><span className="text-ok-ink">+{additions}</span> <span className="text-bad-ink">-{deletions}</span></span></>}
            </>}
            trail={merged && <Pill tone="merged">Merged</Pill>}
          />
          <div className="flex flex-wrap gap-2">
            {url && <ButtonAnchor variant={merged ? "secondary" : "primary"} size="sm" href={url} target="_blank" rel="noreferrer">View PR</ButtonAnchor>}
            {open && https(preview) && <ButtonAnchor size="sm" href={preview!} target="_blank" rel="noreferrer">Preview</ButtonAnchor>}
          </div>
        </>
      );
    },
    Question: ({ props, bindings, emit }) => {
      const [, setAnswer] = useBoundProp<string[]>(props.value as string[] | undefined, bindings?.value);
      const picked = useContext(Picked);
      const said = useContext(Said);
      const { id, open, outcome, screenClosed, chromeHere, share } = useStateValue<CardState>("/card")!;
      const place = props.screen ? "screen" : props.chrome ? "chrome" : null;
      const reachable = place === "screen" ? screenClosed : chromeHere === true;
      return (
        <QuestionCard
          question={shown(props.question)} context={shown(props.context)} options={props.options ?? []} multi={props.multi === true}
          open={open} outcome={outcome} picked={picked} answer={picked?.join(", ") ?? (outcome === "Answered" ? said : null)} place={place}
          share={share && { kind: share, card: id }}
          onOpen={place && reachable ? () => emit(place) : null}
          elsewhere={place === "chrome" && chromeHere === false}
          onAnswer={(answer) => {
            setAnswer(answer);
            queueMicrotask(() => emit("choose"));
          }}
          onDismiss={() => emit("dismiss")}
        />
      );
    },
    Connect: ({ props, emit }) => {
      const { open, outcome, offline } = useStateValue<CardState>("/card")!;
      return <ConnectCard id={shown(props.id)} title={shown(props.title)} reason={shown(props.reason)} address={shown(props.address)} open={open} outcome={outcome} offline={offline} onDismiss={() => emit("dismiss")} />;
    },
    Approval: ({ props }) => {
      const { open, outcome } = useStateValue<CardState>("/card")!;
      return <ApprovalCard title={shown(props.title)} detail={shown(props.detail)} machine={shown(props.machine)} url={/^https?:/.test(shown(props.url)) ? props.url! : null} open={open} outcome={outcome} />;
    },
    Automation: ({ props: { title, on, when, at, timezone, paused }, emit }) => {
      const { open, outcome } = useStateValue<CardState>("/card")!;
      const opening = useContext(Resolving);
      return (
        <AutomationCard
          title={shown(title)} on={on === "once" || on === "event" ? on : "schedule"} when={when ?? null} at={at ?? null} timezone={timezone ?? null} paused={paused === true}
          open={open} outcome={outcome} opening={opening} onOpen={() => emit("open")}
        />
      );
    },
    Heading: ({ props }) => <h3>{shown(props.text)}</h3>,
    Text: ({ props }) => <p className={`card-detail jr-tone-${props.tone ?? "normal"}`}>{shown(props.text)}</p>,
    Markdown: ({ props }) => (
      <div className="card-detail jr-markdown">
        <RichText card>{shown(props.text)}</RichText>
      </div>
    ),
    Badge: ({ props }) => <span className={`jr-badge jr-tone-${props.tone ?? "normal"}`}>{shown(props.text)}</span>,
    Facts: ({ props }) => (
      <dl className="jr-facts">
        {(props.items ?? []).map((item) => (
          <div key={item.label}>
            <dt>{item.label}</dt>
            <dd>{shown(item.value)}</dd>
          </div>
        ))}
      </dl>
    ),
    List: ({ props }) => {
      const items = (props.items ?? []).map((item, i) => <li key={i}>{shown(item)}</li>);
      return props.ordered ? <ol className="jr-list">{items}</ol> : <ul className="jr-list">{items}</ul>;
    },
    Image: ({ props }) => (https(props.src) ? <img className="jr-image" src={https(props.src)!} alt={shown(props.alt)} loading="lazy" /> : null),
    Gallery: ({ props }) => (
      <div className="jr-gallery">
        {(props.images ?? []).map((image, i) => {
          const src = https(typeof image === "string" ? image : (image as { src?: unknown } | null)?.src);
          const alt = typeof image === "string" ? "" : shown((image as { alt?: unknown } | null)?.alt);
          return src ? (
            <a key={i} href={src} target="_blank" rel="noreferrer">
              <img src={src} alt={alt} loading="lazy" />
            </a>
          ) : null;
        })}
      </div>
    ),
    Progress: ({ props }) => (
      <label className="jr-progress">
        {props.label && <span>{props.label}</span>}
        <progress value={Math.min(1, Math.max(0, props.value ?? 0))} max={1} />
      </label>
    ),
    Divider: () => <hr className="jr-divider" />,
    Link: ({ props }) =>
      https(props.href) ? (
        <a className="jr-link" href={https(props.href)!} target="_blank" rel="noreferrer">
          {shown(props.label)}
        </a>
      ) : null,
    Button: ({ props, emit }) => (
      <Button variant={props.tone === "primary" || props.tone === "danger" ? props.tone : "secondary"} size="sm" disabled={props.disabled === true} onClick={() => emit("press")}>
        {shown(props.label)}
      </Button>
    ),
    TextInput: ({ props, bindings }) => {
      const [value, setValue] = useBoundProp<string>(props.value as string | undefined, bindings?.value);
      return (
        <label className="field-label">
          {shown(props.label)}
          {props.multiline ? (
            <textarea className="field" rows={3} value={value ?? ""} placeholder={props.placeholder ?? ""} onChange={(e) => setValue(e.target.value)} />
          ) : (
            <input className="field" value={value ?? ""} placeholder={props.placeholder ?? ""} onChange={(e) => setValue(e.target.value)} />
          )}
        </label>
      );
    },
    Select: ({ props, bindings }) => {
      const [value, setValue] = useBoundProp<unknown>(props.value, bindings?.value);
      const options = props.options ?? [];
      return (
        <label className="field-label">
          {shown(props.label)}
          <select className="field" value={String(options.findIndex((o) => o.value === value))} onChange={(e) => setValue(options[Number(e.target.value)]?.value)}>
            <option value="-1" />
            {options.map((o, i) => (
              <option key={i} value={i}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      );
    },
    Toggle: ({ props, bindings }) => {
      const [value, setValue] = useBoundProp<boolean>(props.value as boolean | undefined, bindings?.value);
      return (
        <label className="ability-option">
          <Checkbox checked={value === true} onChange={(e) => setValue(e.target.checked)} />
          {shown(props.label)}
        </label>
      );
    },
    Choices: ({ props, bindings, emit }) => {
      const [value, setValue] = useBoundProp<string | string[]>(props.value as string | string[] | undefined, bindings?.value);
      const answer = useContext(Picked);
      const picked = answer ?? (Array.isArray(value) ? value : []);
      const options = props.options ?? [];
      const open = useStateValue<boolean>("/card/open");
      if (!options.length) return null;
      if (!open && answer) {
        return (
          <p className="card-answer animate-fade-in">
            <Icon icon={CheckIcon} size={16} />
            {answer.join(", ")}
          </p>
        );
      }
      if (!open) {
        return (
          <ol className="m-0 list-decimal space-y-1 pl-5 text-ink-2 [overflow-wrap:anywhere]">
            {options.map((option, i) => <li key={i}>{option}</li>)}
          </ol>
        );
      }
      if (!props.multi) {
        return (
          <div className="card-options" data-answered={answer ? "" : undefined}>
            {options.map((o) => (
              <button
                key={o}
                className={cx("option", picked.includes(o) && "picked")}
                disabled={answer !== null}
                onClick={() => {
                  setValue(o);
                  queueMicrotask(() => emit("choose"));
                }}
              >
                <span className="option-mark" aria-hidden="true">
                  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path pathLength="1" d="m3 8.5 3.2 3.2L13 5" /></svg>
                </span>
                {o}
              </button>
            ))}
          </div>
        );
      }
      return (
        <div className="card-options" data-answered={answer ? "" : undefined}>
          {options.map((o) => (
            <label key={o} className={`option${picked.includes(o) ? " picked" : ""}`}>
              <Checkbox checked={picked.includes(o)} disabled={answer !== null} onChange={() => setValue(picked.includes(o) ? picked.filter((x) => x !== o) : [...picked, o])} />
              {o}
            </label>
          ))}
          <Button variant="primary" size="sm" className="self-end" disabled={picked.length === 0 || answer !== null} onClick={() => emit("choose")}>
            Send
          </Button>
        </div>
      );
    },
  },
});

/** `{data.x}` in an effect's text, from the card's state. */
function filled(template: string, state: Record<string, unknown>): string {
  return template.replace(/\{([^{}]+)\}/g, (_, path: string) => {
    let at: unknown = state;
    for (const key of path.split(".")) at = at && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined;
    return shown(at);
  });
}

export interface CardHost {
  active: boolean;
  /** Sends text as the owner's message in the card's tab. */
  send: (text: string) => void;
  /** Puts text in the composer for the owner to finish. */
  compose: (text: string) => void;
  /** Opens the bot's screen beside the chat, unless it is open already. */
  openScreen: (() => void) | null;
  /** Shows the bot's Chrome on this Mac. Null where it has none, undefined until that is known. */
  openChrome: (() => void) | null | undefined;
  /** Opens one of the bot's automations over the chat. */
  openAutomation: (key: string) => Promise<void>;
  offline: boolean;
}

export interface CardProps {
  card: CardView;
  /** The owner's first message after the card, on its way or sent: it answers a question before the server says so. */
  said: string | null;
  host: CardHost;
}

export function AbilityCard({ card: latest, said, host }: CardProps) {
  const picked = useMemo(
    () => (latest.card === "question" && latest.outcome !== "Dismissed" && said !== null ? pickedOptions(strings(latest.data.options), said, latest.data.multi === true) : null),
    [latest, said],
  );
  const [wasPicked, setWasPicked] = useState(picked !== null);
  const [phase, setPhase] = useState<"still" | "ticking" | "folded">("still");
  if ((picked !== null) !== wasPicked) {
    setWasPicked(picked !== null);
    setPhase(picked ? "ticking" : "still");
  }
  useEffect(() => {
    if (phase !== "ticking") return;
    const timer = window.setTimeout(() => setPhase("folded"), TICK_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);
  const answering = useRef(false);
  useEffect(() => {
    answering.current = picked !== null;
  }, [picked]);
  const card = useMemo<CardView>(
    () => (phase === "ticking" ? { ...latest, state: "open", outcome: null }
      : picked ? { ...latest, state: "closed", outcome: null }
      : latest.card === "question" && latest.state === "open" && said !== null ? { ...latest, state: "closed", outcome: "Answered" }
      : latest),
    [latest, phase, picked, said],
  );
  const [resolving, setResolving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const found = cardView(card.ability, card.card);
  const row = card.ability === BUILT_IN && card.card === "automation";
  const pullRequest = card.ability === "coding" && card.card === "change-ready";
  const showsOutcome = (card.ability === BUILT_IN && card.card !== "change") || (pullRequest && card.outcome === "Merged");
  const open = host.active && card.state === "open";
  const chromeHere = host.openChrome === undefined ? null : host.openChrome !== null;
  const share = card.ability === BUILT_IN && card.card === "question" && shareKind(card.data.share) ? card.data.share : undefined;
  const state = useMemo(() => ({ data: card.data, config: {}, card: { id: card.id, share, open, outcome: card.outcome, screenClosed: host.openScreen !== null, chromeHere, offline: host.offline } satisfies CardState, result: {}, ui: {} }), [card, share, open, host.openScreen, host.offline, chromeHere]);
  const handlers = useMemo(() => {
    const resolve = async (work: Promise<void>) => {
      setProblem(null);
      setResolving(true);
      try {
        await work;
      } catch (error) {
        setProblem(explain(error));
      } finally {
        setResolving(false);
      }
    };
    const remote = (action: string) => (params: Record<string, unknown>) => resolve(cardAction(card.id, action, params));
    return {
      "bucky.send": async (params: Record<string, unknown>) => {
        const said = Array.isArray(params.send) ? params.send.join(", ") : filled(shown(params.send), state);
        if (!said.trim() || answering.current) return;
        answering.current = card.card === "question";
        host.send(said);
      },
      "bucky.compose": async (params: Record<string, unknown>) => host.compose(filled(shown(params.compose), state)),
      "bucky.skill": async (params: Record<string, unknown>) => (params.input ? host.send(`/${shown(params.skill)} ${filled(shown(params.input), state)}`) : host.compose(`/${shown(params.skill)} `)),
      "bucky.open": async (params: Record<string, unknown>) => {
        const url = https(params.open);
        if (url) window.open(url, "_blank", "noopener");
      },
      "bucky.screen": async () => host.openScreen?.(),
      "bucky.chrome": async () => host.openChrome?.(),
      "bucky.automation": (params: Record<string, unknown>) => resolve(host.openAutomation(shown(params.key))),
      "bucky.resolve": remote("bucky.resolve"),
      "bucky.undo": remote("bucky.undo"),
      "bucky.command": async () => setProblem("This button is not available yet."),
    };
  }, [card.id, card.card, host, state]);

  if (!found) return <p className="note">{card.data.title ? shown(card.data.title) : "This card is no longer available."}</p>;
  return (
    <article className={cx("card", row && "row-card")} aria-label={found.title} inert={!host.active || (host.offline && open) || resolving || phase === "ticking" ? true : undefined}>
      <SmoothHeight duration={FOLD_MS}>
        <div className="flex flex-col gap-3">
          <Resolving value={resolving}><Said value={said}><Picked value={picked}>
            <JSONUIProvider key={JSON.stringify([card, host.openScreen !== null, host.offline, chromeHere])} registry={registry} initialState={state} handlers={handlers}>
              <Renderer spec={found.view as unknown as Spec} registry={registry} />
            </JSONUIProvider>
          </Picked></Said></Resolving>
          {!host.active && card.state === "open" && <p className="card-outcome">This ability is off.</p>}
          {open && problem && <p className={cx("card-problem", row && "px-3 pb-2.5")}>{problem}</p>}
          {card.outcome && !showsOutcome && <p className={`card-outcome ${card.state}`}>{card.outcome}</p>}
        </div>
      </SmoothHeight>
    </article>
  );
}
