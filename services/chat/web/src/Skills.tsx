import { FileUploadIcon, FileZipIcon, FolderOpenIcon, PencilEdit02Icon, Store01Icon } from "@hugeicons/core-free-icons";
import { type ChangeEvent, useRef, useState } from "react";
import type { Change, Item, Settings } from "../../src/config";
import { Installed } from "./Abilities";
import { abilityUses } from "./abilityUses";
import { type SkillDraft, SkillEditor } from "./SkillEditor";
import { abilityImage, skillImage } from "./rowImages";
import { importSkill } from "./skillImport";
import { AddButton, Button } from "./ui/button";
import { Catalog } from "./ui/catalog";
import { Dialog } from "./ui/dialog";
import { Menu, MenuItem, MenuSeparator } from "./ui/menu";
import { CHIP, Empty, Group, List, Pill, Problem, Row, RowIcon, Toggle } from "./ui/panel";

type Props = { info: Settings; problem: string | null; offline: boolean; busy: boolean; apply: (change: Change) => Promise<boolean> };
type OwnSkill = Extract<Item, { kind: "skill" }>;
type OwnAbility = Extract<Item, { kind: "ability" }>;

const NEW_SKILL = "---\nname: \ndescription: \n---\n\n";

function Abilities({ info, offline, busy, apply }: Props) {
  const [open, setOpen] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [installing, setInstalling] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const abilities = info.abilities ?? [];
  const items = new Map(info.items.filter((i): i is OwnAbility => i.kind === "ability").map((item) => [item.key, item]));
  const installed = abilities.flatMap((a) => {
    const item = items.get(a.id);
    return item ? [{ a, item }] : [];
  });

  async function install(id: string, version: string) {
    setFailed(false);
    setInstalling(id);
    const saved = await apply({ op: "put", item: { kind: "ability", key: id, body: { version } } });
    setInstalling(null);
    if (saved) {
      setBrowsing(false);
      setOpen(id);
    } else setFailed(true);
  }

  return (
    <Group
      title="Abilities"
      compact
      action={
        <Menu align="end" width={224} trigger={<AddButton label="Add ability" size="sm" />}>
          <MenuItem icon={Store01Icon} onSelect={() => {
            setFailed(false);
            setBrowsing(true);
          }}>Install from marketplace</MenuItem>
        </Menu>
      }
    >
      {installed.length === 0 ? (
        <span className={CHIP}>empty</span>
      ) : (
        <List>
          {installed.map(({ a, item }) => {
            const enabled = item.body.enabled !== false;
            const behind = a.installed !== a.latest;
            return (
              <div key={a.id}>
                <Row
                  lead={<RowIcon kind="ability" image={abilityImage(a.id)} />}
                  title={a.name}
                  detail={!enabled ? "Paused" : a.setup && !a.setup.ready ? "Finish setup" : a.summary}
                  onClick={() => setOpen(open === a.id ? null : a.id)}
                  actions={<Toggle on={enabled} label={`Enable ${a.name}`} disabled={offline || busy} onChange={(enabled) => void apply({ op: "put", item: { ...item, body: { ...item.body, enabled } } })} />}
                />
                {open === a.id && (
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
                    <Button size="sm" variant="danger-ghost" className="mt-2 -ml-3" disabled={offline || busy} onClick={() => void apply({ op: "remove", kind: "ability", key: a.id })}>
                      Remove {a.name}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </List>
      )}
      <Dialog
        open={browsing}
        onOpenChange={(next) => !installing && setBrowsing(next)}
        title="Browse abilities"
        description="An ability groups related skills and the connections they need."
        width={800}
      >
        {failed && <Problem>Could not install this ability. Try again.</Problem>}
        <Catalog noun="abilities" entries={abilities.map((a) => ({
          id: a.id,
          name: a.name,
          publisher: "Bucky",
          icon: <RowIcon kind="ability" image={abilityImage(a.id)} />,
          description: a.summary,
          keywords: a.needs.map((n) => n.connector).join(" "),
          action: items.has(a.id) ? <Pill tone="ok">Installed</Pill> : (
            <Button size="sm" aria-label={`Install ${a.name}`} loading={installing === a.id} disabled={offline || busy} onClick={() => void install(a.id, a.latest)}>
              Install
            </Button>
          ),
        }))} />
      </Dialog>
    </Group>
  );
}

export function Skills(props: Props) {
  const { info, offline, busy, apply } = props;
  const shared = info.scope === "*";
  const [editing, setEditing] = useState<SkillDraft | null>(null);
  const [importing, setImporting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const folder = useRef<HTMLInputElement>(null);
  const archive = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const skills = info.items.filter((i): i is OwnSkill => i.kind === "skill");
  const uses = abilityUses(info);

  async function read(e: ChangeEvent<HTMLInputElement>) {
    const sources = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = "";
    if (!sources.length) return;
    setProblem(null);
    setImporting(true);
    try {
      setEditing({ mode: "import", ...await importSkill(sources) });
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not read the skill.");
    } finally {
      setImporting(false);
    }
  }

  return (
    <>
      {!shared && <Abilities {...props} />}
      <Group
        title="Skills"
        compact={!shared}
        action={
          <Menu align="end" width={224} trigger={<AddButton label="Add skill" size="sm" disabled={offline || busy || importing} />}>
            <MenuItem icon={PencilEdit02Icon} onSelect={() => {
              setProblem(null);
              setEditing({ key: "", mode: "new", files: [{ path: "SKILL.md", text: NEW_SKILL }] });
            }}>Create skill</MenuItem>
            {!shared && <MenuItem icon={Store01Icon} disabled onSelect={() => {}}>Install from marketplace</MenuItem>}
            <MenuSeparator />
            <MenuItem icon={FolderOpenIcon} onSelect={() => folder.current?.click()}>Import folder</MenuItem>
            <MenuItem icon={FileZipIcon} onSelect={() => archive.current?.click()}>Import ZIP</MenuItem>
            <MenuItem icon={FileUploadIcon} onSelect={() => files.current?.click()}>Import files</MenuItem>
          </Menu>
        }
      >
        <input ref={folder} type="file" hidden multiple webkitdirectory="" aria-label="Import folder" onChange={read} />
        <input ref={archive} type="file" hidden accept=".zip,.skill" aria-label="Import ZIP" onChange={read} />
        <input ref={files} type="file" hidden multiple aria-label="Import files" onChange={read} />
        {problem && <Problem>{problem}</Problem>}
        {importing && <p role="status" className="m-0 text-13 text-ink-3">Reading files…</p>}
        {skills.length === 0 && uses.length === 0 ? (
          shared ? <Empty>No skills shared yet.</Empty> : <span className={CHIP}>empty</span>
        ) : (
          <List>
            {skills.map((s) => (
              <Row
                key={s.key}
                lead={<RowIcon kind="skill" image={skillImage(s.key, s.body.files)} />}
                title={s.key}
                detail={s.body.enabled === false ? "Paused" : s.body.description}
                disabled={offline || busy || importing}
                onClick={() => setEditing({ key: s.key, mode: "edit", files: s.body.files })}
                actions={<Toggle on={s.body.enabled !== false} label={`Enable ${s.key}`} disabled={offline || busy} onChange={(enabled) => void apply({ op: "put", item: { ...s, body: { ...s.body, enabled } } })} />}
              />
            ))}
            {uses.map((u) => {
              const name = u.use.replace(/^\.\/skills\//, "");
              return (
                <Row
                  key={`${u.ability}:${u.use}`}
                  lead={<RowIcon kind="skill" image={skillImage(name)} />}
                  title={name}
                  detail={`From ${u.ability}${u.invoke === "manual" ? ", started by you" : u.invoke === "auto" ? ", used when it fits" : ""}`}
                />
              );
            })}
          </List>
        )}
      </Group>
      {editing && (
        <SkillEditor initial={editing} skills={skills} offline={offline} busy={busy} apply={apply} error={props.problem} onClose={() => setEditing(null)} />
      )}
    </>
  );
}
