import { useEffect, useId, useState } from "react";
import type { ModelLoginView } from "../../../gateway/src/modelauth";
import type { HarnessId } from "../../src/wire";
import { modelSettings } from "./api";
import { HARNESSES, HARNESS_NAMES, connectionOf } from "./harnesses";
import { Field } from "./ui/field";
import { HarnessLogo } from "./ui/logos";
import { Select } from "./ui/select";

export function useDefaultAgent(open: boolean, current?: HarnessId) {
  const [picked, setPicked] = useState<HarnessId | null>(null);
  const [logins, setLogins] = useState<ModelLoginView[] | null>();

  useEffect(() => {
    if (!open) return;
    let live = true;
    setPicked(null);
    setLogins(undefined);
    modelSettings().then(
      (settings) => live && setLogins(settings.logins),
      () => live && setLogins(null),
    );
    return () => {
      live = false;
    };
  }, [open]);

  const options = HARNESSES.map((harness) => {
    const status = logins && connectionOf(logins, harness);
    return {
      value: harness,
      label: HARNESS_NAMES[harness],
      mark: <span className="flex text-ink"><HarnessLogo harness={harness} size={16} /></span>,
      hint: status === "expired" ? "Expired" : status === "none" ? "Not connected" : undefined,
      disabled: status === "expired" || status === "none",
    };
  });
  const loading = logins === undefined;
  const value = picked ?? current ?? (loading ? null : options.find((option) => !option.disabled)?.value ?? "claude");
  const blocked = value === null || (value !== current && options.some((option) => option.value === value && option.disabled));
  return { value, onChange: setPicked, options, loading, blocked };
}

export function DefaultAgentField({ agent, disabled, hint }: { agent: ReturnType<typeof useDefaultAgent>; disabled: boolean; hint?: string }) {
  const id = useId();
  return (
    <Field label="Default AI agent" required htmlFor={id} hint={hint}>
      <Select
        id={id}
        label="Default AI agent"
        value={agent.value}
        placeholder="Checking your connections…"
        onChange={agent.onChange}
        options={agent.options}
        disabled={disabled || agent.loading}
      />
    </Field>
  );
}
