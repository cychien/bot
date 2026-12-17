import { useEffect, useRef, useState } from "react";
import type { Change, Item, Settings, Skill } from "../../src/config";
import { ApiError, botInfo, changeInfo } from "./api";
import { LABEL, describe, latestVersions } from "./history";
import { HARNESSES, HARNESS_NAMES, type HarnessId } from "../../src/wire";
import { ModelSignIns } from "./ModelSignIns";
import { Plan } from "./Plan";
import { Routines, Rules } from "./Routines";
import { GitHub } from "./GitHub";
import { Google } from "./Google";
import { Slack } from "./Slack";
import { Abilities, AbilitySkills } from "./Abilities";

type Editing =
  | { kind: "profile"; name: string; job: string }
  | { kind: "soul" | "instructions"; text: string }
  | { kind: "skill"; key: string; fresh: boolean; text: string; files: Skill["files"] };


const NEW_SKILL = "---\nname: \ndescription: \n---\n\n";

/** One scope's settings: a bot's, or `*` for what every bot of the account shares. Reloads whenever `seq` moves. */
export function BotInfo({
  scope,
  title,
  seq,
  offline,
  wide,
  runs,
  botName,
  onBack,
}: {
  scope: string;
  title: string;
  seq: number | undefined;
  offline: boolean;
  wide: boolean;
  /** The bot's harness and the ones its machine has, with how to pick one; none for the shared scope. */
  runs?: { harness: HarnessId; harnesses: HarnessId[]; pick: (harness: HarnessId) => void };
  /** The name the owner gave a bot, for the shared scope's Plan section. */
  botName?: (id: string) => string | null;
  onBack: () => void;
}) {
  const [info, setInfo] = useState<Settings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const shared = scope === "*";

  useEffect(() => {
    let live = true;
    botInfo(scope).then(
      (next) => live && setInfo(next),
      (error: Error) => live && setProblem(error.message),
    );
    return () => {
      live = false;
    };
  }, [scope, seq]);

  useEffect(() => {
    if (editing) dialog.current?.showModal();
    else dialog.current?.close();
  }, [editing]);

  async function apply(change: Change): Promise<boolean> {
    if (!info) return false;
    setBusy(true);
    setProblem(null);
    try {
      setInfo(await changeInfo(scope, info.rev, change));
      return true;
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : "Could not save. Check the connection and try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!editing) return;
    const item: Item =
      editing.kind === "profile"
        ? { kind: "profile", key: "", body: { name: editing.name, job: editing.job } }
        : editing.kind === "skill"
          ? { kind: "skill", key: editing.key, body: { description: "", files: [{ path: "SKILL.md", text: editing.text }, ...editing.files.filter((f) => f.path !== "SKILL.md")] } }
          : { kind: editing.kind, key: "", body: { text: editing.text } };
    if (await apply({ op: "put", item })) setEditing(null);
  }

  const items = info?.items ?? [];
  const profile = items.find((i) => i.kind === "profile")?.body as { name: string; job: string } | undefined;
  const text = (kind: "soul" | "instructions") => (items.find((i) => i.kind === kind)?.body as { text: string } | undefined)?.text ?? "";
  const skills = items.filter((i): i is Extract<Item, { kind: "skill" }> => i.kind === "skill");
  const undoable = latestVersions(info?.history ?? []);

  return (
    <section className="info" aria-label={shared ? "Shared settings" : `About ${title}`}>
      <header className="chat-head">
        {wide ? (
          <button className="quiet icon info-close" onClick={onBack} aria-label="Close bot info" title="Close">
            <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
              <path d="M5 5l10 10M15 5L5 15" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        ) : (
          <button className="quiet back" onClick={onBack} aria-label="Back">
            ‹
          </button>
        )}
        <div className="chat-title">
          <h2>{shared ? "Shared settings" : "Bot info"}</h2>
          {info && !shared && <p className={`status${info.synced ? "" : " busy"}`}>{info.synced ? "Up to date on the bot" : "Reaches the bot by its next message"}</p>}
          {shared && <p className="status">Every bot reads these</p>}
        </div>
      </header>
      <div className="info-body">
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        {info?.detail && <p className="info-note">{info.detail}</p>}
        {!info ? (
          !problem && <p className="muted pad">Loading…</p>
        ) : (
          <>
            {!shared && profile && (
              <Section title="Profile" onEdit={() => setEditing({ kind: "profile", name: profile.name, job: profile.job })} disabled={offline}>
                <p className="info-name">{profile.name}</p>
                <Text value={profile.job} empty="No job description." />
              </Section>
            )}
            {!shared && (
              <Section title="Soul" onEdit={() => setEditing({ kind: "soul", text: text("soul") })} disabled={offline}>
                <Text value={text("soul")} empty="How the bot speaks and behaves. Not set." />
              </Section>
            )}
            {shared && <Plan offline={offline} botName={botName ?? (() => null)} />}
            {shared && <ModelSignIns bot={null} offline={offline} />}
            <Section title="Instructions" onEdit={() => setEditing({ kind: "instructions", text: text("instructions") })} disabled={offline}>
              <Text value={text("instructions")} empty={shared ? "Instructions every bot follows. Not set." : "Instructions for this bot. Not set."} />
            </Section>
            {runs && <AgentPicker {...runs} offline={offline} />}
            {!shared && <ModelSignIns bot={scope} offline={offline} />}
            {!shared && <Routines info={info} offline={offline} busy={busy} problem={editing ? null : problem} apply={apply} />}
            {!shared && <Rules info={info} offline={offline} busy={busy} apply={apply} />}
            {!shared && <Slack bot={scope} info={info} offline={offline} onInfo={setInfo} />}
            {!shared && <GitHub bot={scope} info={info} offline={offline} onInfo={setInfo} />}
            {!shared && <Google bot={scope} info={info} offline={offline} onInfo={setInfo} />}
            {!shared && <Abilities info={info} offline={offline} busy={busy} apply={apply} />}
            <section className="info-section">
              <div className="info-section-head">
                <h3>Skills</h3>
                <button className="quiet small-link" disabled={offline} onClick={() => setEditing({ kind: "skill", key: "", fresh: true, text: NEW_SKILL, files: [] })}>
                  Add
                </button>
              </div>
              {skills.length === 0 ? (
                <p className="muted info-empty">No skills{shared ? " shared yet" : " of its own"}.</p>
              ) : (
                <ul className="library-list">
                  {skills.map((s) => (
                    <li key={s.key}>
                      <button
                        className="library-row"
                        disabled={offline}
                        onClick={() => setEditing({ kind: "skill", key: s.key, fresh: false, text: s.body.files.find((f) => f.path === "SKILL.md")?.text ?? "", files: s.body.files })}
                      >
                        <span className="library-text">
                          <span className="library-name">{s.key}</span>
                          <span className="library-detail">{s.body.description}</span>
                        </span>
                        <span className="chevron" aria-hidden="true">
                          ›
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {!shared && <AbilitySkills info={info} />}
            </section>
            {info.history.length > 0 && (
              <section className="info-section">
                <div className="info-section-head">
                  <h3>History</h3>
                </div>
                <ul className="library-list">
                  {info.history.slice(0, 20).map((v) => (
                    <li key={v.id} className="history-row">
                      <span className="library-text">
                        <span className="library-name">{describe(v)}</span>
                        <span className="library-detail">
                          {when(v.at)} · {v.author === "user" ? "you" : v.author === "bot" ? info.items.find((i) => i.kind === "profile")?.body.name ?? "the bot" : v.author === "bucky" ? "Bucky" : v.author}
                        </span>
                      </span>
                      {undoable.has(v.id) && !v.fixed && (
                        <button className="quiet small-link" disabled={busy || offline} onClick={() => apply({ op: "undo", id: v.id })}>
                          {v.undoes === null ? "Undo" : "Redo"}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
      <dialog ref={dialog} className="confirm library-dialog info-dialog" aria-labelledby="info-edit-title" onClose={() => setEditing(null)}>
        {editing && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void save();
            }}
          >
            <h3 id="info-edit-title">{editing.kind === "skill" ? (editing.fresh ? "New skill" : editing.key) : LABEL[editing.kind]}</h3>
            {editing.kind === "profile" && (
              <>
                <label className="field-label">
                  Name
                  <input className="field" value={editing.name} maxLength={40} required onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
                </label>
                <label className="field-label">
                  Job
                  <textarea className="field" rows={6} value={editing.job} onChange={(e) => setEditing({ ...editing, job: e.target.value })} />
                </label>
              </>
            )}
            {(editing.kind === "soul" || editing.kind === "instructions") && (
              <textarea className="field" rows={12} value={editing.text} aria-label={LABEL[editing.kind]} autoFocus onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
            )}
            {editing.kind === "skill" && (
              <>
                {editing.fresh && (
                  <label className="field-label">
                    Name
                    <input
                      className="field"
                      value={editing.key}
                      placeholder="weekly-report"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      onChange={(e) => setEditing({ ...editing, key: e.target.value.toLowerCase() })}
                    />
                  </label>
                )}
                <textarea
                  className="field code-field"
                  rows={14}
                  value={editing.text}
                  aria-label="SKILL.md"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                />
                {editing.files.length > 1 && <p className="field-note muted">Its other {editing.files.length - 1} files stay as they are.</p>}
              </>
            )}
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              {editing.kind === "skill" && !editing.fresh && (
                <button
                  type="button"
                  className="quiet danger-text"
                  disabled={busy}
                  onClick={async () => {
                    if (await apply({ op: "remove", kind: "skill", key: editing.key })) setEditing(null);
                  }}
                >
                  Remove
                </button>
              )}
              <button type="button" className="quiet" onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button className="primary" disabled={busy || offline}>
                Save
              </button>
            </div>
          </form>
        )}
      </dialog>
    </section>
  );
}

function Section({ title, onEdit, disabled, children }: { title: string; onEdit: () => void; disabled: boolean; children: React.ReactNode }) {
  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3>{title}</h3>
        <button className="quiet small-link" onClick={onEdit} disabled={disabled}>
          Edit
        </button>
      </div>
      <div className="info-card">{children}</div>
    </section>
  );
}

function Text({ value, empty }: { value: string; empty: string }) {
  return value.trim() ? <p className="info-text">{value}</p> : <p className="muted info-text">{empty}</p>;
}

function when(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  return new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** Which harness the bot's new conversations start on. A conversation already going keeps its own. */
function AgentPicker({ harness, harnesses, pick, offline }: { harness: HarnessId; harnesses: HarnessId[]; pick: (harness: HarnessId) => void; offline: boolean }) {
  const missing = !harnesses.includes(harness);
  return (
    <section className="info-section">
      <div className="info-section-head">
        <h3 id="bot-agent">Agent</h3>
      </div>
      <div className="info-card agent-pick">
        <div className="effort-options" role="radiogroup" aria-labelledby="bot-agent">
          {HARNESSES.map((h) => (
            <button key={h} type="button" role="radio" aria-checked={h === harness} className="effort-option" disabled={offline} onClick={() => h !== harness && pick(h)}>
              {HARNESS_NAMES[h]}
            </button>
          ))}
        </div>
        <span className={`library-detail${missing ? " warn" : ""}`}>
          {missing
            ? `Its machine does not have ${HARNESS_NAMES[harness]} yet. New conversations wait until it does.`
            : "New conversations start on this agent. One already going keeps its own."}
        </span>
      </div>
    </section>
  );
}
