// A card an ability shows in a bot's chat, drawn from its view in the catalog (spec/ability.md, Views): a json-render
// spec over Bucky's own components, so every ability's cards look like the rest of the app, and every button is one of
// the effects the spec lists.
import { defineCatalog } from "@json-render/core";
import { JSONUIProvider, Renderer, type Spec, defineRegistry, useBoundProp } from "@json-render/react";
import { schema } from "@json-render/react/schema";
import { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { z } from "zod";
import type { View } from "../../src/abilityFormat";
import { PACKAGES } from "../../src/catalog";
import type { CardView } from "../../src/clientwire";
import { cardAction, explain } from "./api";

const tone = z.enum(["normal", "muted", "warn", "good"]).nullish();
const gap = z.enum(["s", "m", "l"]).nullish();
const text = z.string().nullish();

const catalog = defineCatalog(schema, {
  components: {
    Stack: { props: z.object({ gap }), slots: ["default"], description: "Children top to bottom" },
    Row: { props: z.object({ gap, align: z.enum(["start", "end", "between"]).nullish() }), slots: ["default"], description: "Children side by side" },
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

const https = (url: unknown): string | null => (typeof url === "string" && /^https:\/\//.test(url) ? url : null);
const shown = (value: unknown): string => (value === null || value === undefined ? "" : String(value));

const { registry } = defineRegistry(catalog, {
  components: {
    Stack: ({ props, children }) => <div className={`jr-stack jr-gap-${props.gap ?? "m"}`}>{children}</div>,
    Row: ({ props, children }) => <div className={`jr-row jr-gap-${props.gap ?? "s"} jr-align-${props.align ?? "start"}`}>{children}</div>,
    Heading: ({ props }) => <h3>{shown(props.text)}</h3>,
    Text: ({ props }) => <p className={`card-detail jr-tone-${props.tone ?? "normal"}`}>{shown(props.text)}</p>,
    Markdown: ({ props }) => (
      <div className="card-detail jr-markdown">
        <ReactMarkdown remarkPlugins={[remarkGfm]} disallowedElements={["img"]} unwrapDisallowed>
          {shown(props.text)}
        </ReactMarkdown>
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
      <button className={props.tone === "primary" ? "primary" : props.tone === "danger" ? "primary danger" : "quiet"} disabled={props.disabled === true} onClick={() => emit("press")}>
        {shown(props.label)}
      </button>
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
          <input type="checkbox" checked={value === true} onChange={(e) => setValue(e.target.checked)} />
          {shown(props.label)}
        </label>
      );
    },
    Choices: ({ props, bindings, emit }) => {
      const [value, setValue] = useBoundProp<string | string[]>(props.value as string | string[] | undefined, bindings?.value);
      const picked = Array.isArray(value) ? value : [];
      const options = props.options ?? [];
      if (!props.multi) {
        return (
          <div className="card-options">
            {options.map((o) => (
              <button
                key={o}
                className="option"
                onClick={() => {
                  setValue(o);
                  queueMicrotask(() => emit("choose"));
                }}
              >
                {o}
              </button>
            ))}
          </div>
        );
      }
      return (
        <div className="card-options">
          {options.map((o) => (
            <label key={o} className={`option${picked.includes(o) ? " picked" : ""}`}>
              <input type="checkbox" checked={picked.includes(o)} onChange={() => setValue(picked.includes(o) ? picked.filter((x) => x !== o) : [...picked, o])} />
              {o}
            </label>
          ))}
          <button className="primary" disabled={picked.length === 0} onClick={() => emit("choose")}>
            Send
          </button>
        </div>
      );
    },
  },
});

const VIEWS = new Map<string, { title: string; view: View }>();
for (const { manifest, views } of PACKAGES) {
  const m = manifest as { id: string; cards?: Record<string, { title: string; view: string | View }> };
  for (const [name, card] of Object.entries(m.cards ?? {})) {
    const view = typeof card.view === "string" ? (views[card.view] as View | undefined) : card.view;
    if (view) VIEWS.set(`${m.id}/${name}`, { title: card.title, view });
  }
}

/** `{data.x}` in an effect's text, from the card's state. */
function filled(template: string, state: Record<string, unknown>): string {
  return template.replace(/\{([^{}]+)\}/g, (_, path: string) => {
    let at: unknown = state;
    for (const key of path.split(".")) at = at && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined;
    return shown(at);
  });
}

export interface CardHost {
  /** Sends text as the owner's message in the card's tab. */
  send: (text: string) => void;
  /** Puts text in the composer for the owner to finish. */
  compose: (text: string) => void;
  offline: boolean;
}

export function AbilityCard({ card, host }: { card: CardView; host: CardHost }) {
  const [problem, setProblem] = useState<string | null>(null);
  const found = VIEWS.get(`${card.ability}/${card.card}`);
  const open = card.state === "open";
  const state = useMemo(() => ({ data: card.data, config: {}, card: { id: card.id, open, outcome: card.outcome }, result: {}, ui: {} }), [card, open]);
  const handlers = useMemo(() => {
    const remote = (action: string) => async (params: Record<string, unknown>) => {
      setProblem(null);
      try {
        await cardAction(card.id, action, params);
      } catch (error) {
        setProblem(explain(error));
      }
    };
    return {
      "bucky.send": async (params: Record<string, unknown>) => {
        const said = Array.isArray(params.send) ? params.send.join(", ") : filled(shown(params.send), state);
        if (said.trim()) host.send(said);
      },
      "bucky.compose": async (params: Record<string, unknown>) => host.compose(filled(shown(params.compose), state)),
      "bucky.skill": async (params: Record<string, unknown>) => (params.input ? host.send(`/${shown(params.skill)} ${filled(shown(params.input), state)}`) : host.compose(`/${shown(params.skill)} `)),
      "bucky.open": async (params: Record<string, unknown>) => {
        const url = https(params.open);
        if (url) window.open(url, "_blank", "noopener");
      },
      "bucky.connector": remote("bucky.connector"),
      "bucky.resolve": remote("bucky.resolve"),
      "bucky.undo": remote("bucky.undo"),
      "bucky.decide": remote("bucky.decide"),
      "bucky.command": async () => setProblem("This button is not available yet."),
    };
  }, [card.id, host, state]);

  if (!found) return null;
  return (
    <article className={`card ability-card${open ? "" : " settled"}`} aria-label={found.title} inert={host.offline && open ? true : undefined}>
      <JSONUIProvider key={JSON.stringify(card)} registry={registry} initialState={state} handlers={handlers}>
        <Renderer spec={found.view as unknown as Spec} registry={registry} />
      </JSONUIProvider>
      {problem && <p className="card-problem">{problem}</p>}
      {card.outcome && <p className={`card-outcome ${card.state}`}>{card.outcome}</p>}
    </article>
  );
}
