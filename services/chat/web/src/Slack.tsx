import { Delete02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useState } from "react";
import type { SlackLinkView } from "../../../gateway/src/connector";
import { ApiError, attachSlack, detachSlack, linkSlack, replaceSlackToken, setSlackCanAsk, slackLinks } from "./api";
import { NeededBy } from "./Abilities";
import { type AppProps, ConnectForm, ConnectedApp } from "./ConnectorAccess";
import { Button, IconButton } from "./ui/button";
import { Step, Steps } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Hint } from "./ui/panel";

type Person = { id: string; name: string };
type Mode = "edit" | "token" | "remove";

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

/** The bot's Slack: its own app in a workspace the account linked, and who besides the owner may ask it there. */
export function Slack(props: AppProps) {
  const { bot, info, offline, onInfo, connection } = props;
  const field = useId();
  const [token, setToken] = useState("");
  const [links, setLinks] = useState<SlackLinkView[] | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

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

  function show(next: Mode | null) {
    setProblem(null);
    setToken("");
    setMode(next);
  }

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

  const members = people.map((p) => ({ id: p.id.trim(), name: p.name.trim() })).filter((p) => p.id || p.name);
  const peopleChanged = members.length !== connection?.canAsk.length || members.some((p, i) => p.id !== connection?.canAsk[i]?.id || p.name !== connection?.canAsk[i]?.name);

  async function save() {
    if (mode === "token") {
      if (await act(() => replaceSlackToken(bot, token.trim()))) show(null);
      return;
    }
    const next = await act(() => setSlackCanAsk(bot, members));
    if (next) {
      onInfo(next);
      show(null);
    }
  }

  async function remove() {
    const next = await act(() => detachSlack(bot));
    if (next) {
      onInfo(next);
      show(null);
    }
  }

  const workspace = links?.find((l) => !import.meta.env.DEV || l.team !== "TBUCKYLOCAL");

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

  function update(index: number, patch: Partial<Person>) {
    setPeople((list) => list.map((p, i) => i === index ? { ...p, ...patch } : p));
  }

  return (
    <ConnectedApp
      {...props}
      connection={connection}
      busy={busy}
      mode={mode}
      problem={problem}
      onEdit={() => { setPeople(connection.canAsk); show("edit"); }}
      onClose={() => show(null)}
      onSave={save}
      onRemove={() => show("remove")}
      onConfirm={remove}
      invalid={mode === "token" ? !token.trim() : !peopleChanged}
      saveLabel={mode === "token" ? "Replace token" : "Save"}
      removeHint={`This deletes the bot’s app from ${connection.label}. Slack triggers will wait until you reconnect.`}
    >
      {mode === "token" ? (
        <Field htmlFor={field} label="New Refresh Token" required hint="Use a Slack app configuration token from this workspace. This updates the token for all your bots in the workspace.">
          <Input id={field} value={token} type="password" autoComplete="new-password" placeholder="xoxe-…" autoCapitalize="off" autoCorrect="off" spellCheck={false} required onChange={(e) => setToken(e.target.value)} />
        </Field>
      ) : mode === "edit" && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-14 font-medium">Refresh Token</span>
            <Button size="sm" disabled={busy || peopleChanged} onClick={() => show("token")}>Replace token</Button>
          </div>
          <div className="grid min-w-0 gap-2 border-0 border-t border-solid border-line pt-4">
            <h3 className="m-0 text-14 font-medium">Who can ask in Slack</h3>
            <Hint>Your bot always answers you. Add others by copying their member ID from their Slack profile.</Hint>
            {people.map((person, index) => (
              <div key={index} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2">
                <Input aria-label="Name" placeholder="Name" value={person.name} onChange={(e) => update(index, { name: e.target.value })} />
                <Input aria-label="Member ID" placeholder="Member ID" value={person.id} spellCheck={false} onChange={(e) => update(index, { id: e.target.value.toUpperCase() })} />
                <IconButton icon={Delete02Icon} label={`Remove ${person.name || "this person"}`} onClick={() => setPeople(people.filter((_, i) => i !== index))} />
              </div>
            ))}
            <Button className="mt-1 justify-self-start" size="sm" disabled={busy} onClick={() => setPeople([...people, { name: "", id: "" }])}>Add a person</Button>
          </div>
          <NeededBy info={info} connector="slack" />
        </>
      )}
    </ConnectedApp>
  );
}
