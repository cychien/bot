import { SourceCodeIcon, SparklesIcon } from "@hugeicons/core-free-icons";
import { useId, useState } from "react";
import type { Change, Item, Settings, Skill } from "../../src/config";
import { Installed } from "./Abilities";
import { abilityUses } from "./counts";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Field, Input, Textarea } from "./ui/field";
import { Empty, Group, GroupAction, Hint, List, Row, RowIcon, Toggle } from "./ui/panel";

type Editing = { enabled?: boolean; key: string; fresh: boolean; text: string; files: Skill["files"] };
type OwnSkill = Extract<Item, { kind: "skill" }>;

const NEW_SKILL = "---\nname: \ndescription: \n---\n\n";

/** The bot's abilities, each with its setup, and its skills, its own to edit and its abilities' credited to them. */
export function Skills({ info, offline, busy, apply }: { info: Settings; offline: boolean; busy: boolean; apply: (change: Change) => Promise<boolean> }) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const abilities = info.abilities ?? [];
  const skills = info.items.filter((i): i is OwnSkill => i.kind === "skill");
  const uses = abilityUses(info);

  return (
    <>
      {abilities.length > 0 && (
        <Group title="Abilities">
          <List>
            {abilities.map((a) => {
              const item = info.items.find((i): i is Extract<Item, { kind: "ability" }> => i.kind === "ability" && i.key === a.id);
              const installed = !!item;
              const enabled = item?.body.enabled !== false;
              const behind = installed && a.installed !== a.latest;
              return (
                <div key={a.id}>
                  <div className="flex items-center pr-3.5">
                    <div className="min-w-0 flex-1">
                      <Row lead={<RowIcon icon={SourceCodeIcon} />} title={a.name}
                        detail={!enabled ? "Paused" : a.setup && !a.setup.ready ? "Finish setup" : a.summary}
                        onClick={installed ? () => setOpen(open === a.id ? null : a.id) : undefined} trail={<span />} />
                    </div>
                    {item ? (
                      <Toggle on={enabled} label={`Enable ${a.name}`} disabled={offline || busy} onChange={(enabled) => void apply({ op: "put", item: { ...item, body: { ...item.body, enabled } } })} />
                    ) : (
                      <Button size="sm" disabled={offline || busy} onClick={() => void apply({ op: "put", item: { kind: "ability", key: a.id, body: { version: a.latest } } })}>Install</Button>
                    )}
                  </div>
                  {installed && open === a.id && (
                    <div className="border-0 border-t border-solid border-line bg-canvas px-3.5 py-3 text-13">
                      {behind && enabled && (
                        <p className="m-0 mb-3 flex items-center gap-3 text-ink-2">
                          <span className="flex-1">
                            Version {a.latest} is ready; it runs {a.installed}.
                          </span>
                          <Button size="sm" variant="primary" disabled={offline || busy} onClick={() => void apply({ op: "put", item: { kind: "ability", key: a.id, body: { version: a.latest } } })}>
                            Update
                          </Button>
                        </p>
                      )}
                      {enabled && <Installed bot={info.scope} ability={a} offline={offline} busy={busy} apply={apply} />}
                      <Button size="sm" variant="ghost" className="mt-2 -ml-3 text-bad! hover:text-bad!" disabled={offline || busy} onClick={() => void apply({ op: "remove", kind: "ability", key: a.id })}>
                        Remove {a.name}
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </List>
          <Hint>An ability bundles skills, instructions, and the connections it needs.</Hint>
        </Group>
      )}
      <Group
        title="Skills"
        action={
          <GroupAction disabled={offline} onClick={() => setEditing({ key: "", fresh: true, text: NEW_SKILL, files: [] })}>
            Add
          </GroupAction>
        }
      >
        {skills.length === 0 && uses.length === 0 ? (
          <Empty>No skills yet.</Empty>
        ) : (
          <List>
            {skills.map((s) => (
              <div key={s.key} className="flex items-center pr-3.5">
                <div className="min-w-0 flex-1">
                  <Row lead={<RowIcon icon={SparklesIcon} />} title={s.key} detail={s.body.enabled === false ? "Paused" : s.body.description}
                    disabled={offline} trail={<span />}
                    onClick={() => setEditing({ key: s.key, fresh: false, enabled: s.body.enabled, text: s.body.files.find((f) => f.path === "SKILL.md")?.text ?? "", files: s.body.files })} />
                </div>
                <Toggle on={s.body.enabled !== false} label={`Enable ${s.key}`} disabled={offline || busy} onChange={(enabled) => void apply({ op: "put", item: { ...s, body: { ...s.body, enabled } } })} />
              </div>
            ))}
            {uses.map((u) => (
              <Row
                key={`${u.ability}:${u.use}`}
                lead={<RowIcon icon={SparklesIcon} />}
                title={u.use.replace(/^\.\/skills\//, "")}
                detail={`From ${u.ability}${u.invoke === "manual" ? ", started by you" : u.invoke === "auto" ? ", used when it fits" : ""}`}
              />
            ))}
          </List>
        )}
      </Group>
      <SkillEditor editing={editing} offline={offline} busy={busy} apply={apply} onChange={setEditing} />
    </>
  );
}

function SkillEditor({ editing, offline, busy, apply, onChange }: { editing: Editing | null; offline: boolean; busy: boolean; apply: (change: Change) => Promise<boolean>; onChange: (editing: Editing | null) => void }) {
  const id = useId();
  const [problem, setProblem] = useState<string | null>(null);

  async function act(change: Change) {
    setProblem(null);
    if (await apply(change)) onChange(null);
    else setProblem("Could not save. Check the connection and try again.");
  }

  return (
    <Dialog
      open={editing !== null}
      onOpenChange={(open) => {
        if (open) return;
        setProblem(null);
        onChange(null);
      }}
      title={editing?.fresh ? "New skill" : (editing?.key ?? "")}
      width={640}
      footer={
        editing && (
          <>
            {!editing.fresh && (
              <Button variant="ghost" className="mr-auto text-bad! hover:text-bad!" disabled={busy} onClick={() => void act({ op: "remove", kind: "skill", key: editing.key })}>
                Remove
              </Button>
            )}
            <Button variant="ghost" onClick={() => onChange(null)}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form={`${id}-form`} loading={busy} disabled={offline}>
              Save
            </Button>
          </>
        )
      }
    >
      {editing && (
        <form
          id={`${id}-form`}
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (busy) return;
            void act({
              op: "put",
              item: { kind: "skill", key: editing.key, body: { enabled: editing.enabled, description: "", files: [{ path: "SKILL.md", text: editing.text }, ...editing.files.filter((f) => f.path !== "SKILL.md")] } },
            });
          }}
        >
          {editing.fresh && (
            <Field label="Name" required htmlFor={`${id}-name`}>
              <Input
                id={`${id}-name`}
                required
                value={editing.key}
                placeholder="weekly-report"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => onChange({ ...editing, key: e.target.value.toLowerCase() })}
              />
            </Field>
          )}
          <Field label="SKILL.md" htmlFor={`${id}-text`} hint={editing.files.length > 1 ? `Its other ${editing.files.length - 1} files stay as they are.` : undefined}>
            <Textarea
              id={`${id}-text`}
              rows={14}
              value={editing.text}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              className="text-14!"
              onChange={(e) => onChange({ ...editing, text: e.target.value })}
            />
          </Field>
          {problem && (
            <p role="alert" className="m-0 text-13 text-bad">
              {problem}
            </p>
          )}
        </form>
      )}
    </Dialog>
  );
}
