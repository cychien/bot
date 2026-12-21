import { Delete02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useState } from "react";
import type { SlackLinkView } from "../../../gateway/src/connector";
import { attachSlack, explain, linkSlack, replaceSlackToken, setSlackCanAsk, slackLinks } from "./api";
import { type AppProps, ConnectForm, NeededBy } from "./ConnectorAccess";
import { Button, IconButton } from "./ui/button";
import { Step, Steps } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Hint } from "./ui/panel";

type Person = { id: string; name: string };

/** The bot's Slack: its own app in a workspace the account linked, and who besides the owner may ask it there. */
export function Slack(props: AppProps) {
  const { bot, info, offline, busy, authorize, connection } = props;
  const field = useId();
  const [token, setToken] = useState("");
  const [links, setLinks] = useState<SlackLinkView[] | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [people, setPeople] = useState<Person[]>(connection?.canAsk ?? []);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (connection || offline) return;
    let live = true;
    slackLinks().then(
      (l) => live && setLinks(l),
      (e) => live && setProblem(explain(e)),
    );
    return () => {
      live = false;
    };
  }, [connection, offline]);

  async function install() {
    const { info: next } = await authorize({
      provider: null,
      url: async () => {
        const linked = workspace ?? await linkSlack(token.trim());
        setToken("");
        setLinks([linked]);
        return (await attachSlack(bot, linked.team)).url;
      },
    });
    if (!next.connections?.some(c => c.provider === "slack" && !c.pending)) throw new Error("Slack didn’t finish connecting. Try again.");
    return next;
  }

  const members = people.map((p) => ({ id: p.id.trim(), name: p.name.trim() })).filter((p) => p.id || p.name);
  const peopleChanged = members.length !== connection?.canAsk.length || members.some((p, i) => p.id !== connection?.canAsk[i]?.id || p.name !== connection?.canAsk[i]?.name);

  const workspace = links?.find((l) => !import.meta.env.DEV || l.team !== "TBUCKYLOCAL");

  if (!connection) {
    return (
      <ConnectForm
        context={props}
        onSubmit={install}
        label="Continue to Slack"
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
              <Input id={field} disabled={busy} type="password" value={token} placeholder="xoxe-…" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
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
    <ConnectForm
      context={props}
      onSubmit={async () => {
        if (!replacing) return setSlackCanAsk(bot, members);
        await replaceSlackToken(bot, token.trim());
        setToken("");
        setReplacing(false);
      }}
      onBack={replacing ? () => { setToken(""); setReplacing(false); } : undefined}
      disabled={replacing ? !token.trim() : !peopleChanged}
      label={replacing ? "Replace token" : "Save"}
    >
      {replacing ? (
        <Field htmlFor={field} label="New Refresh Token" required hint="Use a Slack app configuration token from this workspace. This updates the token for all your bots in the workspace.">
          <Input id={field} value={token} type="password" autoComplete="new-password" placeholder="xoxe-…" autoCapitalize="off" autoCorrect="off" spellCheck={false} required onChange={(e) => setToken(e.target.value)} />
        </Field>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-14 font-medium">Refresh Token</span>
            <Button size="sm" disabled={busy || peopleChanged} onClick={() => setReplacing(true)}>Replace token</Button>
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
    </ConnectForm>
  );
}
