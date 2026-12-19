import { CheckIcon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import { type Catalogs, DEFAULT_MODEL, type ModelOption } from "../../src/clientwire";
import { HARNESS_NAMES, type HarnessId } from "../../src/wire";
import { effortLabel, optionOf, rememberedEffort } from "./models";
import { Icon } from "./ui/icon";

/** The `/model` picker for one tab: the agent its conversation runs on, a model from that agent's list, and its
 * reasoning effort. Another agent moves the conversation, which keeps what was said. */
export function ModelPicker(props: {
  open: boolean;
  catalogs: Catalogs;
  /** The agent the tab's conversation runs on. */
  harness: HarnessId;
  /** The agents the bot's machine has; the row shows only when there is a choice. */
  harnesses: HarnessId[];
  /** The agent new conversations start on, whose picks become the bot's default. */
  botHarness: HarnessId;
  /** A turn of the tab runs now, so a move waits for it. */
  running: boolean;
  model: string | null;
  effort: string | null;
  /** The effort last picked for each model, so a model starts on its own. */
  efforts: Record<string, string>;
  onPick: (model: string, effort: string | null, harness: HarnessId) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const start = (harness: HarnessId): { model: string; effort: string | null } => {
    const list = props.catalogs[harness] ?? [];
    if (harness === props.harness) return { model: props.model ?? optionOf(list, null)?.value ?? DEFAULT_MODEL, effort: props.effort };
    const first = optionOf(list, null);
    return { model: first?.value ?? DEFAULT_MODEL, effort: first ? rememberedEffort(first, props.efforts) : null };
  };
  const [agent, setAgent] = useState(props.harness);
  const [model, setModel] = useState(() => start(props.harness).model);
  const [effort, setEffort] = useState(props.effort);
  const models: ModelOption[] = props.catalogs[agent] ?? [];
  const option = optionOf(models, model);
  const agents = props.harnesses.includes(props.harness) ? props.harnesses : [props.harness, ...props.harnesses];

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (props.open && !el.open) {
      pickAgent(props.harness);
      el.showModal();
    }
    if (!props.open && el.open) el.close();
  }, [props.open, props.model, props.effort, props.harness, props.catalogs]);

  function pickAgent(harness: HarnessId) {
    const next = start(harness);
    setAgent(harness);
    setModel(next.model);
    setEffort(next.effort);
  }

  function choose(next: ModelOption) {
    setModel(next.value);
    setEffort(next.value === model ? effort : rememberedEffort(next, props.efforts));
  }

  const note =
    agent !== props.harness
      ? `The conversation moves to ${HARNESS_NAMES[agent]} and keeps what was said${props.running ? ", once the reply in progress finishes" : ""}.`
      : agent === props.botHarness
        ? "This tab's next message runs on it, and so does every new tab."
        : "This tab's next message runs on it.";

  return (
    <dialog ref={dialog} className="confirm model-picker" aria-labelledby="model-title" onClose={props.onClose}>
      <h3 id="model-title">Model</h3>
      {agents.length > 1 && (
        <div className="efforts">
          <span id="agent-title" className="efforts-title">
            Agent
          </span>
          <div className="effort-options" role="radiogroup" aria-labelledby="agent-title">
            {agents.map((h) => (
              <button key={h} type="button" role="radio" aria-checked={h === agent} className="effort-option" onClick={() => h !== agent && pickAgent(h)}>
                {HARNESS_NAMES[h]}
              </button>
            ))}
          </div>
        </div>
      )}
      {models.length === 0 ? (
        <p>This bot lists {HARNESS_NAMES[agent]}'s models once its computer has run a message. Send it one, then pick again.</p>
      ) : (
        <>
          <div className="model-options" role="radiogroup" aria-label="Model">
            {models.map((m) => (
              <button key={m.value} type="button" role="radio" aria-checked={m.value === model} className="model-option" onClick={() => choose(m)}>
                <span className="model-text">
                  <span className="model-name">{m.name}</span>
                  {m.description && <span className="model-description">{m.description}</span>}
                </span>
                <span className="model-check" aria-hidden="true">
                  {m.value === model && <Icon icon={CheckIcon} size={16} />}
                </span>
              </button>
            ))}
          </div>
          {option && option.efforts.length > 0 && (
            <div className="efforts">
              <span id="effort-title" className="efforts-title">
                Effort
              </span>
              <div className="effort-options" role="radiogroup" aria-labelledby="effort-title">
                {[null, ...option.efforts].map((e) => (
                  <button key={e ?? "auto"} type="button" role="radio" aria-checked={e === effort} className="effort-option" onClick={() => setEffort(e)}>
                    {e === null ? "Auto" : effortLabel(e)}
                  </button>
                ))}
              </div>
            </div>
          )}
          <p className="model-note">{note}</p>
        </>
      )}
      <form method="dialog" className="confirm-actions">
        <button className="quiet">Cancel</button>
        {models.length > 0 && (
          <button className="primary" onClick={() => props.onPick(model, option?.efforts.length ? effort : null, agent)}>
            Done
          </button>
        )}
      </form>
    </dialog>
  );
}
