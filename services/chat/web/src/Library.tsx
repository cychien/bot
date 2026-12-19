import { useEffect, useRef, useState } from "react";
import type { LibraryChange, LibraryEntry, LibrarySync, LibraryTree } from "../../src/clientwire";
import { ApiError, explain, libraryFile, libraryTree, saveLibrary } from "./api";
import {
  AGENTS_PATH,
  type LibraryPlace,
  SKILL_NAME,
  type Skill,
  bundlesOf,
  fileInSkill,
  isCode,
  libraryPlace,
  libraryUrl,
  relative,
  skillTemplate,
  skillsOf,
  syncSummary,
} from "./libraryModel";

interface Props {
  sync: LibrarySync | null;
  onSync: (sync: LibrarySync) => void;
  onBack: () => void;
}

type Problem = { text: string; conflict: boolean };

/** The owner's library: the global AGENTS.md every bot reads, and every skill, to read and edit. A save asks for the
 * passkey, commits, and every bot updates. */
export function Library({ sync, onSync, onBack }: Props) {
  const [tree, setTree] = useState<LibraryTree | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [place, setPlace] = useState<LibraryPlace>(() => libraryPlace(location.pathname, location.search) ?? { kind: "index" });

  async function reload(): Promise<LibraryTree | null> {
    try {
      const fresh = await libraryTree();
      setTree(fresh);
      onSync(fresh.sync);
      setLoadProblem(null);
      return fresh;
    } catch (error) {
      setLoadProblem(explain(error));
      return null;
    }
  }

  useEffect(() => {
    void reload();
    const onPop = () => setPlace(libraryPlace(location.pathname, location.search) ?? { kind: "index" });
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function go(next: LibraryPlace, replace = false) {
    history[replace ? "replaceState" : "pushState"](null, "", libraryUrl(next));
    setPlace(next);
  }

  /** Saves `change` on top of the tree this screen shows, then reloads it, so the next edit starts from the new commit. */
  async function save(change: Omit<LibraryChange, "base">): Promise<Problem | null> {
    if (!tree) return { text: "The library is still loading.", conflict: false };
    try {
      const saved = await saveLibrary({ base: tree.commit, ...change });
      onSync(saved.sync);
      await reload();
      return null;
    } catch (error) {
      return { text: explain(error), conflict: error instanceof ApiError && error.status === 409 };
    }
  }

  const skills = tree ? skillsOf(tree.files) : [];
  const back = place.kind === "index" ? onBack : () => history.back();
  if (!tree) {
    return (
      <section className="library" aria-label="Role and skills">
        <Head title="Role & skills" onBack={onBack} top />
        <div className="library-body">
          {loadProblem ? (
            <p className="error" role="alert">
              {loadProblem}{" "}
              <button className="link inline" onClick={() => void reload()}>
                Try again
              </button>
            </p>
          ) : (
            <p className="muted">Loading…</p>
          )}
        </div>
      </section>
    );
  }
  if (place.kind === "file") {
    const entry = tree.files.find((f) => f.path === place.path) ?? null;
    if (!entry && !place.fresh && place.path !== AGENTS_PATH) return <Missing what={place.path} onBack={() => go({ kind: "index" }, true)} />;
    return <Editor key={place.path} path={place.path} entry={entry} sync={sync} onBack={back} onSave={save} onReload={reload} onSaved={(path) => go({ kind: "file", path, fresh: false }, true)} />;
  }
  if (place.kind === "skill") {
    const skill = skills.find((s) => s.dir === place.dir);
    if (!skill) return <Missing what={place.dir} onBack={() => go({ kind: "index" }, true)} />;
    return <SkillView skill={skill} onBack={back} onOpen={(path, fresh) => go({ kind: "file", path, fresh })} onDelete={async () => {
      const problem = await save({ writes: [], deletes: skill.files.map((f) => f.path) });
      if (!problem) go({ kind: "index" }, true);
      return problem;
    }} />;
  }
  return (
    <Index
      tree={tree}
      skills={skills}
      sync={sync}
      onBack={onBack}
      onOpen={(next) => go(next)}
      onCreate={async (bundle, name, description) => {
        const path = `skills/${bundle}/${name}/SKILL.md`;
        const problem = await save({ writes: [{ path, text: skillTemplate(name, description) }], deletes: [] });
        if (!problem) go({ kind: "skill", dir: `skills/${bundle}/${name}` });
        return problem;
      }}
    />
  );
}

function Head({ title, subtitle, onBack, top = false, children }: { title: string; subtitle?: string; onBack: () => void; top?: boolean; children?: React.ReactNode }) {
  return (
    <header className="chat-head">
      <button className={`quiet back${top ? "" : " always"}`} onClick={onBack} aria-label="Back">
        ‹
      </button>
      <div className="chat-title">
        <h2>{title}</h2>
        {subtitle && <p className="status">{subtitle}</p>}
      </div>
      {children}
    </header>
  );
}

function Missing({ what, onBack }: { what: string; onBack: () => void }) {
  return (
    <section className="library">
      <Head title="Not found" onBack={onBack} />
      <div className="library-body">
        <p className="muted">{what} is not in the library any more.</p>
      </div>
    </section>
  );
}

function SyncList({ sync }: { sync: LibrarySync | null }) {
  const summary = syncSummary(sync);
  if (!summary || !sync) return null;
  return (
    <section className="library-group" aria-label="Bots">
      <h3>Bots</h3>
      <p className="muted sync-summary">{summary}</p>
      <ul className="library-list">
        {sync.bots.map((b) => (
          <li key={b.bot} className="library-row static">
            <span className="library-text">
              <span className="library-name">{b.name}</span>
              {b.detail && <span className="library-detail warn">{b.detail}</span>}
            </span>
            <span className={`sync-state ${b.state}`}>{b.state === "synced" ? "Up to date" : b.state === "pending" ? "Updating…" : "Failed"}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Index({
  tree,
  skills,
  sync,
  onBack,
  onOpen,
  onCreate,
}: {
  tree: LibraryTree;
  skills: Skill[];
  sync: LibrarySync | null;
  onBack: () => void;
  onOpen: (place: LibraryPlace) => void;
  onCreate: (bundle: string, name: string, description: string) => Promise<Problem | null>;
}) {
  const creating = useRef<HTMLDialogElement>(null);
  const bundles = bundlesOf(skills);
  const [bundle, setBundle] = useState(bundles[0] ?? "");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const taken = skills.some((s) => s.name === name);
  const valid = SKILL_NAME.test(name) && !taken && description.trim() !== "" && bundle !== "";
  return (
    <section className="library" aria-label="Role and skills">
      <Head title="Role & skills" subtitle={`${tree.repo} at ${tree.commit.slice(0, 7)}`} onBack={onBack} top>
        <button className="quiet strong" onClick={() => creating.current?.showModal()}>
          New skill
        </button>
      </Head>
      <div className="library-body">
        <SyncList sync={sync} />
        <section className="library-group" aria-label="Role">
          <h3>Role</h3>
          <ul className="library-list">
            <li>
              <button className="library-row" onClick={() => onOpen({ kind: "file", path: AGENTS_PATH, fresh: false })}>
                <span className="library-text">
                  <span className="library-name">AGENTS.md</span>
                  <span className="library-detail">Shared guidance in this repository</span>
                </span>
                <span className="chevron" aria-hidden="true">
                  ›
                </span>
              </button>
            </li>
          </ul>
        </section>
        {bundles.map((b) => (
          <section key={b} className="library-group" aria-label={b}>
            <h3>{b}</h3>
            <ul className="library-list">
              {skills
                .filter((s) => s.bundle === b)
                .map((s) => (
                  <li key={s.dir}>
                    <button className="library-row" onClick={() => onOpen({ kind: "skill", dir: s.dir })}>
                      <span className="library-text">
                        <span className="library-name">{s.name}</span>
                        <span className="library-detail">{s.files.length === 1 ? "1 file" : `${s.files.length} files`}</span>
                      </span>
                      <span className="chevron" aria-hidden="true">
                        ›
                      </span>
                    </button>
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </div>
      <dialog ref={creating} className="confirm library-dialog" aria-labelledby="new-skill-title">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!valid || busy) return;
            setBusy(true);
            setProblem(null);
            const refused = await onCreate(bundle, name, description);
            setBusy(false);
            if (refused) setProblem(refused.text);
            else creating.current?.close();
          }}
        >
          <h3 id="new-skill-title">New skill</h3>
          <label className="field-label">
            Bundle
            <select className="field" value={bundle} onChange={(e) => setBundle(e.target.value)}>
              {bundles.map((b) => (
                <option key={b}>{b}</option>
              ))}
            </select>
          </label>
          <label className="field-label">
            Name
            <input className="field" value={name} placeholder="weekly-report" autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => setName(e.target.value.toLowerCase())} />
          </label>
          {taken && <p className="field-note warn">A skill named {name} already exists.</p>}
          {!taken && name !== "" && !SKILL_NAME.test(name) && <p className="field-note warn">Use lowercase letters, digits, and dashes.</p>}
          <label className="field-label">
            When to use it
            <textarea className="field" rows={3} value={description} placeholder="Write the weekly report from the week's merged pull requests." onChange={(e) => setDescription(e.target.value)} />
          </label>
          {problem && (
            <p className="error" role="alert">
              {problem}
            </p>
          )}
          <div className="confirm-actions">
            <button type="button" className="quiet" onClick={() => creating.current?.close()}>
              Cancel
            </button>
            <button className="primary" disabled={!valid || busy}>
              {busy ? "Saving…" : "Create"}
            </button>
          </div>
        </form>
      </dialog>
    </section>
  );
}

function SkillView({ skill, onBack, onOpen, onDelete }: { skill: Skill; onBack: () => void; onOpen: (path: string, fresh: boolean) => void; onDelete: () => Promise<Problem | null> }) {
  const adding = useRef<HTMLDialogElement>(null);
  const deleting = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const path = fileInSkill(skill, name);
  const exists = path !== null && skill.files.some((f) => f.path === path);
  return (
    <section className="library" aria-label={skill.name}>
      <Head title={skill.name} subtitle={skill.bundle} onBack={onBack}>
        <button className="quiet strong" onClick={() => adding.current?.showModal()}>
          New file
        </button>
      </Head>
      <div className="library-body">
        <ul className="library-list">
          {skill.files.map((f) => (
            <li key={f.path}>
              <button className="library-row" onClick={() => onOpen(f.path, false)}>
                <span className="library-text">
                  <span className="library-name">{relative(skill, f.path)}</span>
                  <span className="library-detail">{size(f.size)}</span>
                </span>
                <span className="chevron" aria-hidden="true">
                  ›
                </span>
              </button>
            </li>
          ))}
        </ul>
        <button className="quiet danger-link" onClick={() => deleting.current?.showModal()}>
          Delete skill
        </button>
      </div>
      <dialog ref={adding} className="confirm library-dialog" aria-labelledby="new-file-title">
        <form
          method="dialog"
          onSubmit={(e) => {
            if (!path || exists) e.preventDefault();
            else onOpen(path, true);
          }}
        >
          <h3 id="new-file-title">New file</h3>
          <input className="field" value={name} placeholder="references/notes.md" aria-label="File path in the skill" autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => setName(e.target.value)} />
          {exists && <p className="field-note warn">That file already exists.</p>}
          <div className="confirm-actions">
            <button type="button" className="quiet" onClick={() => adding.current?.close()}>
              Cancel
            </button>
            <button className="primary" disabled={!path || exists}>
              Create
            </button>
          </div>
        </form>
      </dialog>
      <dialog ref={deleting} className="confirm" aria-labelledby="delete-skill-title">
        <h3 id="delete-skill-title">Delete {skill.name}?</h3>
        <p>Its {skill.files.length === 1 ? "file goes" : `${skill.files.length} files go`} from the library, and every bot removes it on its next update.</p>
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        <div className="confirm-actions">
          <button type="button" className="quiet" onClick={() => deleting.current?.close()}>
            Cancel
          </button>
          <button
            className="primary danger enabled:hover:bg-bad-hover"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setProblem(null);
              const refused = await onDelete();
              setBusy(false);
              if (refused) setProblem(refused.text);
            }}
          >
            {busy ? "Deleting…" : "Delete"}
          </button>
        </div>
      </dialog>
    </section>
  );
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function Editor({
  path,
  entry,
  sync,
  onBack,
  onSave,
  onReload,
  onSaved,
}: {
  path: string;
  entry: LibraryEntry | null;
  sync: LibrarySync | null;
  onBack: () => void;
  onSave: (change: Omit<LibraryChange, "base">) => Promise<Problem | null>;
  onReload: () => Promise<LibraryTree | null>;
  onSaved: (path: string) => void;
}) {
  const [original, setOriginal] = useState<string | null>(entry ? null : "");
  const [text, setText] = useState("");
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [binary, setBinary] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [saved, setSaved] = useState(false);
  const leaving = useRef<HTMLDialogElement>(null);
  const deleting = useRef<HTMLDialogElement>(null);
  const load = useRef(true);
  const dirty = original !== null && (text !== original || entry === null);
  const isAgents = path === AGENTS_PATH;
  const isSkillMd = /^skills\/[^/]+\/[^/]+\/SKILL\.md$/.test(path);
  const name = isAgents ? "AGENTS.md" : path.split("/").slice(3).join("/");

  useEffect(() => {
    if (!entry || !load.current) return;
    load.current = false;
    libraryFile(entry.path, entry.sha)
      .then((file) => {
        if (file.text === null) setBinary(true);
        setOriginal(file.text ?? "");
        setText(file.text ?? "");
      })
      .catch((error) => setLoadProblem(explain(error)));
  }, [entry?.sha]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  async function commit(change: Omit<LibraryChange, "base">, after: () => void) {
    setBusy(true);
    setProblem(null);
    const refused = await onSave(change);
    setBusy(false);
    if (refused) setProblem(refused);
    else after();
  }

  return (
    <section className="library editor" aria-label={name}>
      <Head title={name} subtitle={isAgents ? "Every bot reads this in every session" : path.split("/").slice(1, 3).join(" / ")} onBack={() => (dirty ? leaving.current?.showModal() : onBack())}>
        {!isAgents && !isSkillMd && entry && (
          <button className="quiet danger-hover" onClick={() => deleting.current?.showModal()} disabled={busy}>
            Delete
          </button>
        )}
        <button
          className="primary small"
          disabled={!dirty || busy || binary}
          onClick={() =>
            void commit({ writes: [{ path, text }], deletes: [] }, () => {
              setOriginal(text);
              setSaved(true);
              onSaved(path);
            })
          }
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </Head>
      {problem && (
        <p className="editor-note error" role="alert">
          {problem.text}{" "}
          {problem.conflict && (
            <button
              className="link inline"
              onClick={async () => {
                setProblem(null);
                load.current = true;
                await onReload();
              }}
            >
              Load the newer version
            </button>
          )}
        </p>
      )}
      {saved && !dirty && !problem && <p className="editor-note muted">Saved. {syncSummary(sync) ?? ""}</p>}
      {loadProblem ? (
        <p className="editor-note error" role="alert">
          {loadProblem}
        </p>
      ) : original === null ? (
        <p className="editor-note muted">Loading…</p>
      ) : binary ? (
        <p className="editor-note muted">This file is not text, so it can't be edited here.</p>
      ) : (
        <textarea
          className={`editor-text${isCode(path) ? " code" : ""}`}
          value={text}
          spellCheck={!isCode(path)}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label={name}
          onChange={(e) => {
            setText(e.target.value);
            setSaved(false);
          }}
        />
      )}
      <dialog ref={leaving} className="confirm" aria-labelledby="discard-title">
        <h3 id="discard-title">Discard your changes?</h3>
        <p>Your edits to {name} have not been saved.</p>
        <div className="confirm-actions">
          <button type="button" className="quiet" onClick={() => leaving.current?.close()}>
            Keep editing
          </button>
          <button
            className="primary danger"
            onClick={() => {
              leaving.current?.close();
              onBack();
            }}
          >
            Discard
          </button>
        </div>
      </dialog>
      <dialog ref={deleting} className="confirm" aria-labelledby="delete-file-title">
        <h3 id="delete-file-title">Delete {name}?</h3>
        <p>It goes from the library, and every bot removes it on its next update.</p>
        <div className="confirm-actions">
          <button type="button" className="quiet" onClick={() => deleting.current?.close()}>
            Cancel
          </button>
          <button
            className="primary danger enabled:hover:bg-bad-hover"
            disabled={busy}
            onClick={() =>
              void commit({ writes: [], deletes: [path] }, () => {
                deleting.current?.close();
                onBack();
              })
            }
          >
            {busy ? "Deleting…" : "Delete"}
          </button>
        </div>
      </dialog>
    </section>
  );
}
