import { useEffect, useRef, useState } from "react";
import { DEFAULT_MODEL, type ModelOption } from "../../src/clientwire";
import { effortLabel, optionOf, rememberedEffort } from "./models";

/** The `/model` picker for one tab: a model from the list the bot's harness gives, and its reasoning effort. */
export function ModelPicker(props: {
  open: boolean;
  models: ModelOption[];
  model: string | null;
  effort: string | null;
  /** The effort last picked for each model, so a model starts on its own. */
  efforts: Record<string, string>;
  onPick: (model: string, effort: string | null) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [model, setModel] = useState(props.model ?? optionOf(props.models, null)?.value ?? DEFAULT_MODEL);
  const [effort, setEffort] = useState(props.effort);
  const option = optionOf(props.models, model);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (props.open && !el.open) {
      setModel(props.model ?? optionOf(props.models, null)?.value ?? DEFAULT_MODEL);
      setEffort(props.effort);
      el.showModal();
    }
    if (!props.open && el.open) el.close();
  }, [props.open, props.model, props.effort, props.models]);

  function choose(next: ModelOption) {
    setModel(next.value);
    setEffort(next.value === model ? effort : rememberedEffort(next, props.efforts));
  }

  return (
    <dialog ref={dialog} className="confirm model-picker" aria-labelledby="model-title" onClose={props.onClose}>
      <h3 id="model-title">Model</h3>
      {props.models.length === 0 ? (
        <p>This bot lists its models once its computer has run a message. Send it one, then pick again.</p>
      ) : (
        <>
          <div className="model-options" role="radiogroup" aria-label="Model">
            {props.models.map((m) => (
              <button key={m.value} type="button" role="radio" aria-checked={m.value === model} className="model-option" onClick={() => choose(m)}>
                <span className="model-text">
                  <span className="model-name">{m.name}</span>
                  {m.description && <span className="model-description">{m.description}</span>}
                </span>
                <span className="model-check" aria-hidden="true">
                  {m.value === model ? "✓" : ""}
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
          <p className="model-note">This tab's next message runs on it, and so does every new tab.</p>
        </>
      )}
      <form method="dialog" className="confirm-actions">
        <button className="quiet">Cancel</button>
        {props.models.length > 0 && (
          <button className="primary" onClick={() => props.onPick(model, option?.efforts.length ? effort : null)}>
            Done
          </button>
        )}
      </form>
    </dialog>
  );
}
