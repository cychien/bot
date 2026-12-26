import { useId } from "react";
import { BOT_ROLE_LIMIT, SPECIALTY_LIMIT } from "../../src/clientwire";
import { Field, Input, Textarea } from "./ui/field";

export function SpecialtyField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const id = useId();
  return (
    <Field label="Specialty" htmlFor={id} hint="Shown in @mentions and shared with your other bots. Your role instructions stay private.">
      <Input id={id} value={value} maxLength={SPECIALTY_LIMIT} placeholder="Inbox triage and reply drafts" onChange={e => onChange(e.target.value)} />
    </Field>
  );
}

export function RoleField({ value, onChange }: { value: string; onChange: (role: string) => void }) {
  const id = useId();
  return (
    <Field label="Role" htmlFor={id} hint="Describe the bot’s work, tone, and rules.">
      <Textarea
        id={id}
        value={value}
        maxLength={BOT_ROLE_LIMIT}
        rows={5}
        placeholder="Sort my inbox and draft short, friendly replies. Ask before sending anything."
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}
