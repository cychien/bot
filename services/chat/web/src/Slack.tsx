import { ConnectorToggle } from "./ConnectorAccess";
import { useEffect, useRef, useState } from "react";
import type { Settings } from "../../src/config";
import type { SlackLinkView } from "../../../gateway/src/connector";
import { ApiError, attachSlack, detachSlack, linkSlack, setSlackCanAsk, slackLinks } from "./api";
import { NeededBy } from "./Abilities";
import { SlackLogo } from "./ui/logos";
import { Group, List, Problem, Row, RowButton, RowIcon } from "./ui/panel";

type Person = { id: string; name: string };
type Dialog = { kind: "link"; token: string } | { kind: "people"; people: Person[] } | { kind: "remove" };

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

/** The bot's Slack: its own app in a workspace the account linked, and who besides the owner may ask it there. */
export function Slack({ bot, info, offline, onInfo }: { bot: string; info: Settings; offline: boolean; onInfo: (info: Settings) => void }) {
  const connection = info.connections?.find((c) => c.provider === "slack") ?? null;
  const [links, setLinks] = useState<SlackLinkView[] | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (connection || offline) return;
    let live = true;
    slackLinks().then(
      (l) => live && setLinks(l),
      (e) => live && setProblem(problemOf(e)),
    );
    return () => {
      live = false;
    };
  }, [connection, offline]);

  useEffect(() => {
    if (dialog) ref.current?.showModal();
    else ref.current?.close();
  }, [dialog]);

  async function act<T>(work: () => Promise<T>): Promise<T | null> {
    setBusy(true);
    setProblem(null);
    try {
      return await work();
    } catch (error) {
      setProblem(problemOf(error));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function install(team: string) {
    const answer = await act(() => attachSlack(bot, team));
    if (answer) location.assign(answer.url);
  }

  async function link(token: string) {
    const made = await act(() => linkSlack(token));
    if (!made) return;
    setLinks([made]);
    await install(made.team);
  }

  async function savePeople(people: Person[]) {
    const next = await act(() => setSlackCanAsk(bot, people.map((p) => ({ id: p.id.trim(), name: p.name.trim() })).filter((p) => p.id || p.name)));
    if (next) {
      onInfo(next);
      setDialog(null);
    }
  }

  async function remove() {
    const next = await act(() => detachSlack(bot));
    if (next) {
      onInfo(next);
      setDialog(null);
    }
  }

  const workspace = links?.[0] ?? null;
  const allowed = connection?.canAsk ?? [];

  return (
    <Group title="Slack" action={<ConnectorToggle info={info} id="slack" offline={offline || busy} onInfo={onInfo} />}>
      {problem && !dialog && <Problem>{problem}</Problem>}
      <List>
        {connection ? (
          <Row
            lead={<RowIcon><SlackLogo size={15} /></RowIcon>}
            title={connection.label}
            detail={allowed.length === 0 ? "Answers only you" : `Answers you, ${names(allowed.map((p) => p.name))}`}
            trail={
              <RowButton disabled={offline || busy} onClick={() => setDialog({ kind: "people", people: allowed.length ? allowed : [{ id: "", name: "" }] })}>
                Edit
              </RowButton>
            }
          />
        ) : (
          <Row
            lead={<RowIcon><SlackLogo size={15} /></RowIcon>}
            title="Not connected"
            detail={workspace ? `Mention it in ${workspace.label}` : "Mention it in your workspace"}
            trail={
              <RowButton disabled={offline || busy || links === null} onClick={() => (workspace ? void install(workspace.team) : setDialog({ kind: "link", token: "" }))}>
                {busy && !dialog ? "Opening…" : "Connect"}
              </RowButton>
            }
          />
        )}
      </List>
      <NeededBy info={info} connector="slack" />

      <dialog ref={ref} className="confirm library-dialog info-dialog" aria-labelledby="slack-title" onClose={() => setDialog(null)}>
        {dialog?.kind === "link" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy && dialog.token.trim()) void link(dialog.token.trim());
            }}
          >
            <h3 id="slack-title">Link your Slack workspace</h3>
            <ol className="field-note steps">
              <li>
                Open{" "}
                <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer">
                  api.slack.com/apps
                </a>{" "}
                signed in to the workspace.
              </li>
              <li>Under Your App Configuration Tokens, choose Generate Token and pick the workspace.</li>
              <li>Copy the Refresh Token and paste it here.</li>
            </ol>
            <label className="field-label">
              Refresh Token
              <input
                className="field"
                type="password"
                value={dialog.token}
                placeholder="xoxe-…"
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setDialog({ kind: "link", token: e.target.value })}
              />
            </label>
            <p className="field-note muted">Bucky uses it to make one Slack app per bot. It stays sealed on the server; bots never see it. You do this once per workspace.</p>
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              <button type="button" className="quiet" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button className="primary" disabled={busy || offline || !dialog.token.trim()}>
                {busy ? "Opening Slack…" : "Continue"}
              </button>
            </div>
          </form>
        )}
        {dialog?.kind === "people" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void savePeople(dialog.people);
            }}
          >
            <h3 id="slack-title">Who may ask it in Slack</h3>
            <p className="field-note muted">
              It always answers you. Add the people it should also answer, by their Slack member ID (in their profile, under the ⋯ menu, Copy member ID). Anyone else gets a private note that it answers only you.
            </p>
            <ul className="people-list">
              {dialog.people.map((p, i) => (
                <li key={i} className="people-row">
                  <input
                    className="field"
                    aria-label="Name"
                    placeholder="Name"
                    value={p.name}
                    onChange={(e) => setDialog({ kind: "people", people: dialog.people.map((q, j) => (j === i ? { ...q, name: e.target.value } : q)) })}
                  />
                  <input
                    className="field"
                    aria-label="Member ID"
                    placeholder="U0123ABCD"
                    value={p.id}
                    autoCapitalize="characters"
                    spellCheck={false}
                    onChange={(e) => setDialog({ kind: "people", people: dialog.people.map((q, j) => (j === i ? { ...q, id: e.target.value.toUpperCase() } : q)) })}
                  />
                  <button type="button" className="quiet small-link" aria-label={`Remove ${p.name || "this person"}`} onClick={() => setDialog({ kind: "people", people: dialog.people.filter((_, j) => j !== i) })}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" className="quiet small-link add-person" onClick={() => setDialog({ kind: "people", people: [...dialog.people, { id: "", name: "" }] })}>
              Add a person
            </button>
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              <button type="button" className="quiet danger-text" disabled={busy} onClick={() => setDialog({ kind: "remove" })}>
                Remove from Slack
              </button>
              <button type="button" className="quiet" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button className="primary" disabled={busy || offline}>
                Save
              </button>
            </div>
          </form>
        )}
        {dialog?.kind === "remove" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void remove();
            }}
          >
            <h3 id="slack-title">Remove it from Slack?</h3>
            <p className="muted">This deletes the bot's Slack app from {connection?.label ?? "the workspace"}. Its rules that run on Slack stay, and wait until you add it again.</p>
            {problem && (
              <p className="error" role="alert">
                {problem}
              </p>
            )}
            <div className="confirm-actions">
              <button type="button" className="quiet" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button className="primary danger" disabled={busy || offline}>
                Remove
              </button>
            </div>
          </form>
        )}
      </dialog>
    </Group>
  );
}

/** "Ana", "Ana and Chen", "Ana, Chen and Lee". */
function names(list: string[]): string {
  return list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}
