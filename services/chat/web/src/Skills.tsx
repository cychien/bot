import { File01Icon, FileUploadIcon, FileZipIcon, FolderOpenIcon, PencilEdit02Icon, SourceCodeIcon, SparklesIcon, Store01Icon } from "@hugeicons/core-free-icons";
import { type ChangeEvent, useId, useRef, useState } from "react";
import type { Change, Item, Settings, SkillFile } from "../../src/config";
import { parseSkill, SKILL_NAME } from "../../src/skill";
import { Installed } from "./Abilities";
import { abilityUses } from "./counts";
import { isCode } from "./libraryModel";
import { importSkill } from "./skillImport";
import { AddButton, Button } from "./ui/button";
import { Catalog } from "./ui/catalog";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Field, Input, Textarea } from "./ui/field";
import { Icon } from "./ui/icon";
import { Menu, MenuItem, MenuSeparator } from "./ui/menu";
import { CHIP, Group, List, Pill, Problem, Row, RowIcon, Toggle } from "./ui/panel";

type Props = { info: Settings; offline: boolean; busy: boolean; apply: (change: Change) => Promise<boolean> };
type Editing = { enabled?: boolean; key: string; mode: "new" | "import" | "edit"; files: SkillFile[] };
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
                <div className="flex items-center pr-3.5">
                  <div className="min-w-0 flex-1">
                    <Row lead={<RowIcon icon={SourceCodeIcon} />} title={a.name}
                      detail={!enabled ? "Paused" : a.setup && !a.setup.ready ? "Finish setup" : a.summary}
                      onClick={() => setOpen(open === a.id ? null : a.id)} trail={<span />} />
                  </div>
                  <Toggle on={enabled} label={`Enable ${a.name}`} disabled={offline || busy} onChange={(enabled) => void apply({ op: "put", item: { ...item, body: { ...item.body, enabled } } })} />
                </div>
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
          icon: <Icon icon={SourceCodeIcon} size={18} />,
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
  const [editing, setEditing] = useState<Editing | null>(null);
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
      <Abilities {...props} />
      <Group
        title="Skills"
        compact
        action={
          <Menu align="end" width={224} trigger={<AddButton label="Add skill" size="sm" disabled={offline || busy || importing} />}>
            <MenuItem icon={PencilEdit02Icon} onSelect={() => {
              setProblem(null);
              setEditing({ key: "", mode: "new", files: [{ path: "SKILL.md", text: NEW_SKILL }] });
            }}>Create skill</MenuItem>
            <MenuItem icon={Store01Icon} disabled onSelect={() => {}}>Install from marketplace</MenuItem>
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
          <span className={CHIP}>empty</span>
        ) : (
          <List>
            {skills.map((s) => (
              <div key={s.key} className="flex items-center pr-3.5">
                <div className="min-w-0 flex-1">
                  <Row lead={<RowIcon icon={SparklesIcon} />} title={s.key} detail={s.body.enabled === false ? "Paused" : s.body.description}
                    disabled={offline || importing} trail={<span />}
                    onClick={() => setEditing({ key: s.key, mode: "edit", enabled: s.body.enabled, files: s.body.files })} />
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
      <SkillEditor editing={editing} skills={skills} offline={offline} busy={busy} apply={apply} onChange={setEditing} />
    </>
  );
}

type EditorProps = Omit<Props, "info"> & { editing: Editing | null; skills: OwnSkill[]; onChange: (editing: Editing | null) => void };

function SkillEditor({ editing, skills, offline, busy, apply, onChange }: EditorProps) {
  const id = useId();
  const [problem, setProblem] = useState<string | null>(null);
  const [path, setPath] = useState("SKILL.md");
  const multiple = (editing?.files.length ?? 0) > 1;
  const importing = editing?.mode === "import";
  const isManifest = path === "SKILL.md";
  const current = editing?.files.find((file) => file.path === path);
  const taken = editing && editing.mode !== "edit" && skills.some((skill) => skill.key === editing.key);

  function close() {
    setProblem(null);
    setPath("SKILL.md");
    onChange(null);
  }

  async function act(change: Change) {
    setProblem(null);
    if (await apply(change)) close();
    else setProblem("Could not save. Check the connection and try again.");
  }

  function save() {
    if (!editing || busy || offline || taken) return;
    if (!SKILL_NAME.test(editing.key)) return setProblem("Use up to 40 lowercase letters, numbers and dashes. Start with a letter or number.");
    if (!editing.files.find((file) => file.path === "SKILL.md")?.text.trim()) {
      setPath("SKILL.md");
      return setProblem("SKILL.md is required.");
    }
    const skill = parseSkill(editing.files);
    if (typeof skill === "string") return setProblem(skill);
    void act({ op: "put", item: { kind: "skill", key: editing.key, body: { ...skill, enabled: editing.enabled } } });
  }

  return (
    <Dialog
      open={editing !== null}
      onOpenChange={(open) => !open && !busy && close()}
      title={importing ? "Import skill" : editing?.mode === "new" ? "New skill" : editing?.key}
      description={importing && "Review the files and only import skills from sources you trust."}
      width={multiple ? 820 : 640}
      footer={
        editing && (
          <>
            {editing.mode === "edit" && (
              <Button variant="danger-ghost" className="mr-auto" disabled={busy || offline} onClick={() => void act({ op: "remove", kind: "skill", key: editing.key })}>
                Remove
              </Button>
            )}
            <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
            <Button variant="primary" type="submit" form={`${id}-form`} loading={busy} disabled={offline || !!taken}>
              {importing ? "Import" : "Save"}
            </Button>
          </>
        )
      }
    >
      {editing && current && (
        <form id={`${id}-form`} className="grid min-w-0 gap-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
          {editing.mode !== "edit" && (
            <Field label="Name" required htmlFor={`${id}-name`} error={taken && "A skill with this name already exists. Choose another name."}>
              <Input
                id={`${id}-name`}
                required
                value={editing.key}
                placeholder="weekly-report"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => {
                  setProblem(null);
                  onChange({ ...editing, key: e.target.value.toLowerCase() });
                }}
              />
            </Field>
          )}
          <div className={cx("grid min-w-0 gap-4", multiple && "sm:grid-cols-[minmax(0,1fr)_minmax(0,2.5fr)]")}>
            {multiple && (
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className="text-13 font-medium">Files <span className="font-normal text-ink-3">{editing.files.length}</span></span>
                <div className="min-h-0 flex-1 overflow-y-auto rounded-field bg-canvas p-1 max-sm:max-h-26 sm:h-0">
                  {editing.files.map((file) => (
                    <button
                      key={file.path}
                      type="button"
                      aria-pressed={file.path === path}
                      title={file.path}
                      onClick={() => setPath(file.path)}
                      className="m-0 flex h-8 w-full items-center gap-2 rounded-md border-0 bg-transparent px-2 text-left font-sans text-13 text-ink-2 outline-none hover:bg-subtle focus-visible:shadow-focus aria-pressed:bg-white aria-pressed:text-ink aria-pressed:shadow-button"
                    >
                      <Icon icon={File01Icon} size={14} />
                      <span className="truncate">{file.path}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <Field label={isManifest ? path : <span className="block truncate" title={path}>{path}</span>} required={isManifest} htmlFor={`${id}-text`}>
              <Textarea
                key={path}
                id={`${id}-text`}
                required={isManifest}
                rows={14}
                value={current.text}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                className={cx("max-h-[42dvh] text-14!", isCode(path) && "font-mono!")}
                onChange={(e) => {
                  setProblem(null);
                  const text = e.target.value;
                  onChange({ ...editing, files: editing.files.map((file) => file === current ? { path, text } : file) });
                }}
              />
            </Field>
          </div>
          {problem && <p role="alert" className="m-0 text-13 text-bad">{problem}</p>}
        </form>
      )}
    </Dialog>
  );
}
