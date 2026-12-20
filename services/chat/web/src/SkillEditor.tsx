import { Delete02Icon, File01Icon, FileCodeIcon, FileUploadIcon, Folder01Icon, PencilEdit02Icon, PlusSignIcon } from "@hugeicons/core-free-icons";
import { type ChangeEvent, lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import type { Change, Item } from "../../src/config";
import { MAX_SKILL_FILES, parseSkill, SKILL_NAME, type SkillFile } from "../../src/skill";
import { editableSkillFiles, filePathProblem, supportingFiles } from "./skillImport";
import { Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Icon } from "./ui/icon";
import { Spinner } from "./ui/spinner";

const FileEditor = lazy(() => import("./SkillFileEditor"));
const MANIFEST = "SKILL.md";

export type SkillDraft = { key: string; mode: "new" | "import" | "edit"; files: SkillFile[] };

type Props = {
  initial: SkillDraft;
  skills: Extract<Item, { kind: "skill" }>[];
  busy: boolean;
  offline: boolean;
  error: string | null;
  apply: (change: Change) => Promise<boolean>;
  onClose: () => void;
};

type Action = "add" | "rename" | "delete" | "remove" | "discard";

function sameFiles(a: SkillFile[], b: SkillFile[]) {
  return a.length === b.length && a.every((file, i) => file.path === b[i].path && file.text === b[i].text);
}

export function SkillEditor({ initial, skills, busy, offline, error, apply, onClose }: Props) {
  const id = useId();
  const upload = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(initial.key);
  const [files, setFiles] = useState(initial.files);
  const [path, setPath] = useState(MANIFEST);
  const [action, setAction] = useState<Action | null>(null);
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [language, setLanguage] = useState("");
  const visible = editableSkillFiles(files);
  const current = visible.find(file => file.path === path)!;
  const original = skills.find(skill => skill.key === name);
  const editing = initial.mode === "edit";
  const importing = initial.mode === "import";
  const taken = !editing && !!original;
  const stale = editing && (!original || !sameFiles(initial.files, original.body.files));
  const locked = busy || reading;
  const full = files.length >= MAX_SKILL_FILES;
  const dirty = name !== initial.key || !sameFiles(initial.files, files);

  function close() {
    if (locked || action) return;
    if (dirty) setAction("discard");
    else onClose();
  }

  function select(next: string) {
    if (next !== path) setLanguage("");
    setPath(next);
  }

  function update(next: SkillFile[], active = path) {
    setProblem(null);
    setFailed(false);
    setFiles(next);
    select(active);
  }

  function changeName(value: string) {
    const next = value.toLowerCase();
    setName(next);
    setProblem(null);
    if (initial.mode === "new") {
      const old = `---\nname: ${SKILL_NAME.test(name) ? name : ""}\n`;
      update(files.map(file => file.path === MANIFEST && file.text.startsWith(old)
        ? { ...file, text: `---\nname: ${SKILL_NAME.test(next) ? next : ""}\n${file.text.slice(old.length)}` }
        : file));
    }
  }

  async function read(e: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = "";
    if (!selected.length) return;
    setReading(true);
    try {
      const added = await supportingFiles(files, selected);
      update([...files, ...added], added[0].path);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Could not read the files.");
    } finally {
      setReading(false);
    }
  }

  async function submit(change: Change) {
    setProblem(null);
    setFailed(false);
    if (await apply(change)) onClose();
    else setFailed(true);
  }

  function save() {
    if (locked || offline || taken || stale || action) return;
    if (!SKILL_NAME.test(name)) return setProblem("Use up to 40 lowercase letters, numbers and dashes. Start with a letter or number.");
    const body = parseSkill(files);
    if (typeof body === "string") {
      if (body.includes(MANIFEST)) select(MANIFEST);
      return setProblem(body);
    }
    void submit({ op: "put", item: { kind: "skill", key: name, body: { ...body, enabled: original?.body.enabled } } });
  }

  function confirm() {
    setAction(null);
    if (action === "delete" && path !== MANIFEST) update(files.filter(file => file.path !== path), MANIFEST);
    if (action === "remove") void submit({ op: "remove", kind: "skill", key: name });
    if (action === "discard") onClose();
  }

  const message = problem ?? (failed ? error || "Could not save. Check the connection and try again." : null);
  const addFiles = (
    <>
      <IconButton icon={FileUploadIcon} label="Upload files" disabled={locked || full} onClick={() => upload.current?.click()} className="max-sm:size-8" />
      <IconButton icon={PlusSignIcon} label="New file" disabled={locked || full} onClick={() => setAction("add")} className="max-sm:size-8" />
    </>
  );

  return (
    <Dialog
      open
      onOpenChange={open => !open && close()}
      title={importing ? "Import skill" : editing ? <span className="[overflow-wrap:anywhere]">{name}</span> : "New skill"}
      description={importing && "Review the files and only import skills from sources you trust."}
      width={960}
      footer={
        <>
          {editing && (
            <Button variant="danger-ghost" className="mr-auto -ml-2" aria-label="Remove skill" disabled={locked || offline || stale} onClick={() => setAction("remove")}>
              <span>Remove<span className="max-sm:hidden"> skill</span></span>
            </Button>
          )}
          <Button variant="ghost" disabled={locked} onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" form={id} loading={busy} disabled={reading || offline || taken || stale}>
            {importing ? "Import" : "Save"}
          </Button>
        </>
      }
    >
      <form
        id={id}
        className="grid min-w-0 gap-4"
        onSubmit={e => { e.preventDefault(); save(); }}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            e.currentTarget.requestSubmit();
          }
        }}
      >
        {!editing && (
          <Field label="Name" required htmlFor={`${id}-name`} error={taken && "A skill with this name already exists. Choose another name."}>
            <Input
              id={`${id}-name`}
              required
              value={name}
              placeholder="weekly-report"
              disabled={locked}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              onChange={e => changeName(e.target.value)}
            />
          </Field>
        )}
        <input ref={upload} hidden type="file" multiple aria-label="Choose supporting files" onChange={read} />
        <div className="grid h-[clamp(248px,54dvh,560px)] min-w-0 grid-rows-[minmax(0,1fr)] overflow-hidden rounded-lg border border-solid border-line-2 sm:grid-cols-[minmax(180px,25%)_minmax(0,1fr)]">
          <aside aria-label="Skill files" className="hidden flex-col border-0 border-r border-solid border-line bg-canvas sm:flex">
            <div className="flex h-11 shrink-0 items-center gap-1 border-0 border-b border-solid border-line pr-2 pl-3.5 text-13 font-medium">
              <span className="mr-auto">Files</span>
              {addFiles}
            </div>
            <FileList files={visible} path={path} select={select} />
          </aside>
          <div className="flex min-h-0 min-w-0 flex-col">
            <div className="flex h-11 shrink-0 items-center gap-1 border-0 border-b border-solid border-line px-2 sm:pl-4">
              <span className="mr-auto truncate text-13 font-medium max-sm:hidden" title={path}>{path}</span>
              <span className="mr-1 text-12 text-ink-3 max-sm:hidden">{language}</span>
              <select aria-label="Current file" className="h-9 min-w-0 flex-1 rounded-sm border-0 bg-white font-sans text-14 font-medium text-ink sm:hidden" value={path} onChange={e => select(e.target.value)}>
                {visible.map(file => <option key={file.path} value={file.path}>{file.path}</option>)}
              </select>
              {path !== MANIFEST && (
                <>
                  <IconButton icon={PencilEdit02Icon} label="Rename file" disabled={locked} onClick={() => setAction("rename")} className="max-sm:size-8" />
                  <IconButton icon={Delete02Icon} label="Delete file" disabled={locked} onClick={() => setAction("delete")} className="hover:text-bad max-sm:size-8" />
                </>
              )}
              <div className="flex items-center sm:hidden">{addFiles}</div>
            </div>
            <Suspense fallback={<div className="grid flex-1 place-items-center"><Spinner size={20} /></div>}>
              <FileEditor
                file={current}
                files={visible}
                readOnly={locked}
                onLanguage={setLanguage}
                onChange={text => update(files.map(file => file === current ? { ...file, text } : file))}
              />
            </Suspense>
          </div>
        </div>
        {full && <span className="text-12 text-ink-3">This skill has reached the {MAX_SKILL_FILES}-file limit.</span>}
        {stale && <p role="alert" className="m-0 text-13 text-bad">This skill changed elsewhere. Copy any edits you want to keep, then reopen the skill.</p>}
        {message && <p role="alert" className="m-0 text-13 text-bad [overflow-wrap:anywhere]">{message}</p>}
      </form>
      {(action === "add" || action === "rename") && (
        <FilePathDialog
          current={action === "rename" ? path : null}
          paths={files.map(file => file.path)}
          onCancel={() => setAction(null)}
          onSave={next => {
            update(action === "add" ? [...files, { path: next, text: "" }] : files.map(file => file === current ? { ...file, path: next } : file), next);
            setAction(null);
          }}
        />
      )}
      {(action === "remove" || action === "delete" || action === "discard") && (
        <Dialog
          open
          onOpenChange={open => !open && setAction(null)}
          title={action === "remove" ? "Remove skill?" : action === "delete" ? "Delete file?" : "Discard changes?"}
          description={<span className="[overflow-wrap:anywhere]">{action === "remove" ? `This removes ${name} and all its files.` : action === "delete" ? `${path} will be removed when you save this skill.` : "Your unsaved edits to this skill will be lost."}</span>}
          footer={
            <>
              <Button variant="ghost" onClick={() => setAction(null)}>Cancel</Button>
              <Button variant="danger" onClick={confirm}>{action === "remove" ? "Remove" : action === "delete" ? "Delete" : "Discard"}</Button>
            </>
          }
        />
      )}
    </Dialog>
  );
}

function FileList({ files, path, select }: { files: SkillFile[]; path: string; select: (path: string) => void }) {
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [path]);

  const groups = new Map<string, string[]>([["", [MANIFEST]]]);
  for (const file of files) {
    if (file.path === MANIFEST) continue;
    const folder = file.path.substring(0, file.path.lastIndexOf("/"));
    const items = groups.get(folder) ?? [];
    items.push(file.path);
    groups.set(folder, items);
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
      {[...groups].map(([folder, paths]) => (
        <div key={folder}>
          {folder && (
            <div className="mt-1 flex h-8 items-center gap-2 px-2 text-13 text-ink-3">
              <Icon icon={Folder01Icon} size={15} />
              <span className="truncate" title={folder}>{folder}</span>
            </div>
          )}
          {paths.map(name => (
            <button
              key={name}
              ref={name === path ? active : null}
              type="button"
              aria-label={name}
              aria-pressed={name === path}
              title={name}
              onClick={() => select(name)}
              className={cx("flex h-8.5 w-full items-center gap-2 rounded-md border-0 bg-transparent px-2 text-left font-sans text-13 text-ink-2 outline-none hover:bg-subtle focus-visible:shadow-focus aria-pressed:bg-white aria-pressed:font-medium aria-pressed:text-ink aria-pressed:shadow-button", !!folder && "pl-6")}
            >
              <Icon icon={/\.(md|markdown|txt)$/i.test(name) ? File01Icon : FileCodeIcon} size={15} />
              <span className="truncate">{name.split("/").at(-1)}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

function FilePathDialog({ current, paths, onCancel, onSave }: {
  current: string | null;
  paths: string[];
  onCancel: () => void;
  onSave: (path: string) => void;
}) {
  const id = useId();
  const [value, setValue] = useState(current ?? "");
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog
      open
      onOpenChange={open => !open && onCancel()}
      title={current ? "Rename file" : "New file"}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button variant="primary" type="submit" form={id} disabled={!value.trim() || current === value.trim()}>{current ? "Rename" : "Create file"}</Button>
        </>
      }
    >
      <form id={id} onSubmit={e => {
        e.preventDefault();
        const next = value.trim();
        const issue = filePathProblem(next, paths.filter(path => path !== current));
        if (issue) setError(issue);
        else onSave(next);
      }}>
        <Field label="File path" required htmlFor={`${id}-path`} className="[overflow-wrap:anywhere]" error={error} hint="Use / to create folders, for example scripts/report.py.">
          <Input id={`${id}-path`} autoFocus value={value} required placeholder="scripts/report.py" autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={e => {
            setValue(e.target.value);
            setError(null);
          }} />
        </Field>
      </form>
    </Dialog>
  );
}
