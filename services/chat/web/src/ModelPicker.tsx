import { Popover } from "@base-ui/react/popover";
import { Toolbar } from "@base-ui/react/toolbar";
import { ArrowDown01Icon, CheckIcon } from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";
import type { Catalogs, TabView } from "../../src/clientwire";
import type { HarnessId } from "../../src/wire";
import { effortLabel, modelChoices, modelName } from "./models";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { HarnessLogo } from "./ui/logos";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled: boolean;
  catalogs: Catalogs;
  tab: TabView;
  harnesses: HarnessId[];
  efforts: Record<string, string>;
  onPick: (model: string, effort: string | null, harness: HarnessId) => void;
}

export function ModelPicker(props: Props) {
  const { tab, catalogs, open, onOpenChange, disabled } = props;
  const name = modelName(catalogs[tab.harness] ?? [], tab.model);
  const effort = tab.effort && effortLabel(tab.effort);

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger
        type="button"
        aria-label={`Model: ${name}${effort ? `, ${effort} effort` : ""}`}
        disabled={disabled}
        className="m-0 flex h-6.5 min-w-0 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2.5 py-0 font-sans text-13 text-ink-2 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45 data-[popup-open]:bg-subtle data-[popup-open]:text-ink"
      >
        <HarnessLogo harness={tab.harness} size={14} />
        <span className="truncate">{name}</span>
        {effort && <span className="shrink-0 text-ink-3">{effort}</span>}
        <Icon icon={ArrowDown01Icon} size={14} className="text-ink-3" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="end" sideOffset={6} collisionPadding={8} className="z-50 max-w-(--available-width)">
          <ModelList {...props} />
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function ModelList({ catalogs, harnesses, tab, efforts, disabled, onPick, onOpenChange }: Props) {
  const popup = useRef<HTMLDivElement>(null);
  const choices = modelChoices(catalogs, harnesses, tab, efforts);
  return (
    <Popover.Popup
      ref={popup}
      initialFocus={(type) => type === "keyboard" ? true : popup.current}
      aria-label="Model"
      className="max-h-[min(var(--available-height),26rem)] w-88 max-w-full origin-(--transform-origin) overflow-y-auto overscroll-contain rounded-lg bg-white p-1 font-sans text-13 text-ink shadow-pop outline-none transition-[opacity,scale] duration-100 data-starting-style:scale-[0.98] data-starting-style:opacity-0 data-ending-style:opacity-0"
    >
      {choices.length === 0 && <p className="m-0 px-2.5 py-2 text-ink-2">Send this bot a message to load its models.</p>}
      {choices.map((choice) => (
        <ModelRow
          key={`${choice.harness}:${choice.option.value}`}
          choice={choice}
          disabled={disabled}
          onPick={(level) => {
            onPick(choice.option.value, level, choice.harness);
            onOpenChange(false);
          }}
        />
      ))}
    </Popover.Popup>
  );
}

const PICK = "m-0 flex h-full cursor-pointer items-center rounded-sm border-0 bg-transparent p-0 font-sans outline-none focus-visible:shadow-focus";

function ModelRow({ choice, disabled, onPick }: {
  choice: ReturnType<typeof modelChoices>[number];
  disabled: boolean;
  onPick: (effort: string | null) => void;
}) {
  const { option, name, selected, effort } = choice;
  const [preview, setPreview] = useState<string | null>();
  const shown = preview === undefined ? effort : preview;
  const level = shown ? option.efforts.indexOf(shown) : -1;

  return (
    <Toolbar.Root
      aria-label={name}
      disabled={disabled}
      className={cx("flex h-9 items-center rounded-md pr-2 hover:bg-subtle pointer-coarse:h-11", selected && "bg-subtle")}
    >
      <Toolbar.Button
        type="button"
        aria-pressed={selected}
        onClick={() => onPick(effort)}
        className={cx(PICK, "min-w-0 flex-1 gap-1.5 pr-1 pl-2 text-left text-13 max-[360px]:pl-1", selected && "font-medium")}
      >
        <span className="truncate" title={name}>{name}</span>
        {selected && <Icon icon={CheckIcon} size={15} />}
      </Toolbar.Button>
      {option.efforts.length > 0 && (
        <div
          className="flex h-full shrink-0 items-center"
          onMouseLeave={() => setPreview(undefined)}
          onBlur={() => setPreview(undefined)}
        >
          <Toolbar.Button
            type="button"
            aria-label="Auto effort"
            aria-pressed={effort === null}
            onMouseEnter={() => setPreview(null)}
            onFocus={() => setPreview(null)}
            onClick={() => onPick(null)}
            className={cx(PICK, "w-16 justify-end pr-1.5 text-12 text-ink-3 hover:text-ink")}
          >
            {shown ? effortLabel(shown) : "Auto"}
          </Toolbar.Button>
          <div className="flex h-full w-26 items-center max-[360px]:w-23">
            {option.efforts.map((value, index) => (
              <Toolbar.Button
                key={value}
                type="button"
                aria-label={`${effortLabel(value)} effort`}
                aria-pressed={value === effort}
                onMouseEnter={() => setPreview(value)}
                onFocus={() => setPreview(value)}
                onClick={() => onPick(value)}
                className={cx(PICK, "flex-1 justify-center px-0.5")}
              >
                <span className={cx("h-2 w-full rounded-[2px]", index <= level ? "bg-ink" : "bg-line-2")} />
              </Toolbar.Button>
            ))}
          </div>
        </div>
      )}
    </Toolbar.Root>
  );
}
