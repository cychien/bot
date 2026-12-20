import { SquareLock02Icon } from "@hugeicons/core-free-icons";
import { useId } from "react";
import { CopyButton } from "./copy";
import { DialogNote, Step, Steps } from "./dialog";
import { Input } from "./field";
import { Icon } from "./icon";

export function SignInNote() {
  return <DialogNote icon={<Icon icon={SquareLock02Icon} size={14} />}>Sealed on the server. Bots never see it.</DialogNote>;
}

export function ClaudeTokenSteps({ value, onChange, allowApiKey = false }: { value: string; onChange: (value: string) => void; allowApiKey?: boolean }) {
  const id = useId();
  return (
    <Steps>
      <Step n={1}>
        {allowApiKey ? "For a subscription, run this in a terminal" : "In a terminal on your computer, run"}
        <div className="mt-2 flex h-10 items-center gap-2 rounded-field bg-canvas pr-1.5 pl-3 shadow-tile">
          <code className="flex-1 font-mono text-13 text-ink">claude setup-token</code>
          <CopyButton value="claude setup-token" label="Copy command" />
        </div>
      </Step>
      <Step n={2}>
        <label htmlFor={id}>Paste the token it prints{allowApiKey && " or your Claude API key"}</label>
        <Input
          id={id}
          type="password"
          autoFocus
          value={value}
          placeholder={allowApiKey ? "sk-ant-…" : "sk-ant-oat01-…"}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
          className="mt-2"
        />
      </Step>
    </Steps>
  );
}
