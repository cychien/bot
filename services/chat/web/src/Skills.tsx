import { FileUploadIcon, FileZipIcon, Folder02Icon, FolderOpenIcon } from "@hugeicons/core-free-icons";
import { type ChangeEvent, useRef, useState } from "react";
import type { Change, Item, Settings } from "../../src/config";
import type { Apply } from "./api";
import { AbilityDialog } from "./Abilities";
import { abilityDetail, type AbilityReturn } from "./abilitySettings";
import { APPS, useConnectionAccounts } from "./Connections";
import { abilityUses } from "./abilityUses";
import { type SkillDraft, SkillEditor } from "./SkillEditor";
import { abilityImage, skillImage } from "./rowImages";
import { importSkill } from "./skillImport";
import { AddButton, Button, IconButton } from "./ui/button";
import { Catalog, MarketplaceButton } from "./ui/catalog";
import { Dialog } from "./ui/dialog";
import { Menu, MenuItem } from "./ui/menu";
import { Blank, Empty, Example, Group, List, Pill, Problem, Row, RowIcon, Toggle } from "./ui/panel";

type Props = { info: Settings; onInfo: (next: Settings) => void; resume?: AbilityReturn | null; offline: boolean; busy: boolean; apply: Apply; onToggle: (change: Change) => void; onSay?: ((words: string) => void) | undefined };
type OwnSkill = Extract<Item, { kind: "skill" }>;
type OwnAbility = Extract<Item, { kind: "ability" }>;

const NEW_SKILL = "---\nname: \ndescription: \n---\n\n";

function Abilities({ info, onInfo, resume, offline, busy, apply, onToggle }: Props) {
  const [open, setOpen] = useState<string | null>(resume?.ability ?? null);
  const [browsing, setBrowsing] = useState(false);
  const [installing, setInstalling] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const abilities = info.abilities ?? [];
  const items = new Map(info.items.filter((i): i is OwnAbility => i.kind === "ability").map((item) => [item.key, item]));
  const installed = abilities.flatMap((a) => {
    const item = items.get(a.id);
    return item ? [{ a, item }] : [];
  });

  const accounts = useConnectionAccounts(info, offline, APPS.filter(app => installed.some(({ a }) => a.needs.some(n => n.connector === app.id))));

  async function install(id: string, version: string) {
    setFailed(false);
    setInstalling(id);
    const refused = await apply({ op: "put", item: { kind: "ability", key: id, body: { version } } });
    setInstalling(null);
    if (refused === null) {
      setBrowsing(false);
      setOpen(id);
    } else setFailed(true);
  }

  function browse() {
    setFailed(false);
    setBrowsing(true);
  }

  return (
    <Group
      title="Abilities"
      compact
      action={
        <MarketplaceButton label="Browse abilities" onClick={browse} />
      }
    >
      {installed.length === 0 ? (
        <Blank action={<Button size="sm" onClick={browse}>Browse</Button>}>Whole areas of work, such as coding, with the connections they need.</Blank>
      ) : (
        <List>
          {installed.map(({ a, item }) => {
            const enabled = item.body.enabled !== false;
            return (
              <div key={a.id}>
                <Row
                  lead={<RowIcon kind="ability" image={abilityImage(a.id)} />}
                  title={a.name}
                  detail={enabled ? abilityDetail(a, accounts.nextStep) : "Paused"}
                  onClick={() => setOpen(a.id)}
                  actions={<Toggle on={enabled} label={`Enable ${a.name}`} disabled={offline || busy} onChange={(enabled) => onToggle({ op: "put", item: { ...item, body: { ...item.body, enabled } } })} />}
                />
                <AbilityDialog
                  open={open === a.id}
                  onClose={() => setOpen(null)}
                  info={info}
                  onInfo={onInfo}
                  resume={enabled && resume?.ability === a.id ? resume : null}
                  ability={a}
                  accounts={accounts}
                  enabled={enabled}
                  offline={offline}
                  busy={busy}
                  apply={apply}
                />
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
          action: items.has(a.id) ? <Pill tone="good">Installed</Pill> : (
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
  const { info, offline, busy, apply, onToggle, onSay } = props;
  const shared = info.scope === "*";
  const [editing, setEditing] = useState<SkillDraft | null>(null);
  const [importing, setImporting] = useState(false);
  const locked = offline || busy || importing;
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
          <div className="flex items-center">
            <Menu align="end" trigger={<IconButton icon={Folder02Icon} label="Import skill" size="sm" className="not-hover:text-ink-3/60" disabled={locked} />}>
              <MenuItem icon={FolderOpenIcon} onSelect={() => folder.current?.click()}>Import folder</MenuItem>
              <MenuItem icon={FileZipIcon} onSelect={() => archive.current?.click()}>Import ZIP</MenuItem>
              <MenuItem icon={FileUploadIcon} onSelect={() => files.current?.click()}>Import files</MenuItem>
            </Menu>
            <AddButton label="New skill" size="sm" aria-haspopup="dialog" disabled={locked} onClick={() => {
              setProblem(null);
              setEditing({ key: "", mode: "new", files: [{ path: "SKILL.md", text: NEW_SKILL }] });
            }} />
          </div>
        }
      >
        <input ref={folder} type="file" hidden multiple webkitdirectory="" aria-label="Import folder" onChange={read} />
        <input ref={archive} type="file" hidden accept=".zip,.skill" aria-label="Import ZIP" onChange={read} />
        <input ref={files} type="file" hidden multiple aria-label="Import files" onChange={read} />
        {problem && <Problem>{problem}</Problem>}
        {importing && <p role="status" className="m-0 text-13 text-ink-3">Reading files…</p>}
        {skills.length === 0 && uses.length === 0 ? (
          shared ? <Empty>No skills shared yet.</Empty> : <Example say="Make a skill for how we write release notes." onSay={onSay} />
        ) : (
          <List>
            {skills.map((s) => (
              <Row
                key={s.key}
                lead={<RowIcon kind="skill" image={skillImage(s.key, s.body.files)} />}
                title={s.key}
                detail={s.body.enabled === false ? "Paused" : s.body.description}
                disabled={locked}
                onClick={() => setEditing({ key: s.key, mode: "edit", files: s.body.files })}
                actions={<Toggle on={s.body.enabled !== false} label={`Enable ${s.key}`} disabled={offline || busy} onChange={(enabled) => onToggle({ op: "put", item: { ...s, body: { ...s.body, enabled } } })} />}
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
        <SkillEditor initial={editing} skills={skills} offline={offline} busy={busy} apply={apply} onClose={() => setEditing(null)} />
      )}
    </>
  );
}
