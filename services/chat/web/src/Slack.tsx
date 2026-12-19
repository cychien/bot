import { useEffect, useId, useRef, useState } from "react";
import type { SlackLinkView } from "../../../gateway/src/connector";
import { ApiError, attachSlack, detachSlack, linkSlack, setSlackCanAsk, slackLinks } from "./api";
import { NeededBy } from "./Abilities";
import { type AppProps, ConnectForm, ConnectorToggle } from "./ConnectorAccess";
import { Step, Steps } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { SlackLogo } from "./ui/logos";
import { Group, List, Problem, Row, RowButton, RowIcon } from "./ui/panel";

type Person = { id: string; name: string };
type Dialog = { kind: "people"; people: Person[] } | { kind: "remove" };

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

/** The bot's Slack: its own app in a workspace the account linked, and who besides the owner may ask it there. */
export function Slack({ bot, info, offline, onInfo, connection }: AppProps) {
  const field = useId();
  const [token, setToken] = useState("");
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
    setToken("");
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

  if (!connection) {
    return (
      <ConnectForm
        onSubmit={() => workspace ? install(workspace.team) : link(token.trim())}
        label="Continue to Slack"
        busy={busy}
        loading={!links}
        disabled={offline || (!workspace && !token.trim())}
        problem={problem}
      >
        {workspace ? (
          <p className="m-0 text-14 text-ink-2">Add your bot to {workspace.label} so you can mention it in Slack.</p>
        ) : (
          <>
            <Steps>
              <Step n={1}>
                Sign in to your workspace at{" "}
                <a className="text-ink underline underline-offset-3" href="https://api.slack.com/apps" target="_blank" rel="noreferrer">api.slack.com/apps</a>.
              </Step>
              <Step n={2}>Under Your App Configuration Tokens, choose Generate Token and pick your workspace.</Step>
              <Step n={3}>Copy the Refresh Token and paste it below.</Step>
            </Steps>
            <Field label="Refresh Token" htmlFor={field} hint="Bucky uses this token to create one Slack app per bot. It stays on the server and is never shared with your bots.">
              <Input id={field} type="password" value={token} placeholder="xoxe-…" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
                onChange={(e) => setToken(e.target.value)} />
            </Field>
          </>
        )}
        <NeededBy info={info} connector="slack" />
      </ConnectForm>
    );
  }

  return (
    <Group title="Slack" action={<ConnectorToggle info={info} id="slack" offline={offline || busy} onInfo={onInfo} />}>
      {problem && !dialog && <Problem>{problem}</Problem>}
      <List>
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
      </List>
      <NeededBy info={info} connector="slack" />

      <dialog ref={ref} className="confirm library-dialog info-dialog" aria-labelledby="slack-title" onClose={() => setDialog(null)}>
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
