import { useEffect, useState } from "react";
import { explain, type GithubSettings, githubIdentity, githubOwnerLink, githubRepos, githubSettings, selectGithub, setGithub } from "./api";
import type { AccountStatus } from "./connectionState";
import { type AppProps, ConnectForm } from "./ConnectorAccess";
import { type Picker, repositorySelection } from "./githubSelection";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/field";
import { Hint } from "./ui/panel";
import { Select } from "./ui/select";

const signIn = (bot: string) => ({ provider: null, url: async () => (await githubOwnerLink(bot)).url });
const install = (bot: string) => ({
  provider: "github",
  url: async () => {
    const { installUrl } = await githubSettings(bot);
    if (!installUrl) throw new Error("The GitHub App isn’t configured on this server.");
    return installUrl;
  },
});

export async function githubAccount(bot: string, configured: boolean): Promise<AccountStatus> {
  const { selected, login, links } = await githubIdentity(bot);
  if (selected && login) return { identity: login };
  if (configured) return { authorize: signIn(bot) };
  if (!login && !links.length) return { authorize: install(bot) };
  return login ? {} : { authorize: signIn(bot) };
}

type Access = "read" | "write";
const READ_ONLY = [{ value: "read", label: "Read only" }] as const;
const CAN_PUSH = [...READ_ONLY, { value: "write", label: "Can push" }] as const;

export function GitHub(props: AppProps) {
  const { bot, offline, busy, connection, returned, authorize, run } = props;
  const [settings, setSettings] = useState<GithubSettings | null>(null);
  const login = settings?.login;
  const [switching, setSwitching] = useState(false);
  const [picker, setPicker] = useState<Picker>();
  const [problem, setProblem] = useState("");
  const [target, setTarget] = useState({ installation: Number(returned) });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (offline) return;
    let live = true;
    async function load() {
      const next = await githubSettings(bot);
      if (!live) return;
      setSettings(next);
      if (next.login !== login) setPicker(undefined);
      const installation = target.installation || next.connection?.installation || (next.links.length === 1 ? next.links[0]?.installation : undefined);
      if (!installation || !next.login) return;
      if (!next.links.some(l => l.installation === installation)) throw new Error("That GitHub installation is unavailable. Reconnect it to continue.");
      const repos = await githubRepos(bot, installation);
      const saved = next.connection?.installation === installation ? next.connection.repos : [];
      if (live) setPicker(old => repositorySelection(installation, repos, saved, old));
    }
    setProblem("");
    setLoading(true);
    void load().catch(e => { if (live) setProblem(explain(e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [bot, offline, target]);

  async function grant(switchAccount = false) {
    try {
      const { returned: id } = await authorize(switchAccount || (settings?.links.length && !login) ? signIn(bot) : install(bot));
      setSwitching(false);
      setTarget({ installation: Number(id) });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") setTarget({ ...target });
      throw error;
    }
  }

  function choose(id: number, access: Access | null) {
    if (!picker) return;
    const chosen = new Map(picker.chosen);
    if (access) chosen.set(id, access);
    else chosen.delete(id);
    setPicker({ ...picker, chosen });
  }

  const account = settings?.links.find(l => l.installation === picker?.installation);
  const selected = target.installation || settings?.connection?.installation;
  const chooseRepos = !!settings?.links.length && !!login;
  const disabled = offline || busy || loading;
  const identityOnly = !!login && !settings?.selected && !picker?.chosen.size;
  const done = !!settings?.selected && chooseRepos && !settings.connection?.repos.length && !picker?.chosen.size;
  return (
    <ConnectForm
      context={props}
      onSubmit={async () => {
        if (identityOnly) return selectGithub(bot, login);
        if (done) return props.onBack();
        if (!chooseRepos) return grant();
        if (picker && login) return setGithub(bot, login, picker.installation, [...picker.chosen].map(([id, access]) => ({ id, access })));
      }}
      label={identityOnly ? "Connect" : done ? "Done" : chooseRepos ? "Save" : "Continue to GitHub"}
      loading={!settings}
      disabled={switching || (!identityOnly && (loading || !!problem || (chooseRepos && !done && !picker?.chosen.size)))}
      problem={problem}
    >
      {login && (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span className="text-13 text-ink-2">Signed in as <strong className="font-medium text-ink">{login}</strong></span>
          <Button size="sm" disabled={busy || offline} onClick={() => {
            if (settings.connection?.repos.length || picker?.chosen.size) setSwitching(true);
            else run(() => grant(true));
          }}>Switch account</Button>
        </div>
      )}
      {switching && (
        <div className="grid gap-2 rounded-field bg-subtle p-3">
          <Hint>Switching accounts clears this bot’s repository selection. You can choose repositories for the new account after signing in.</Hint>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setSwitching(false)}>Keep account</Button>
            <Button size="sm" disabled={busy} onClick={() => run(() => grant(true))}>Continue to GitHub</Button>
          </div>
        </div>
      )}
      {!chooseRepos ? (
        <p className="m-0 text-14 text-ink-2">{settings?.links.length ? "Sign in to verify repository access." : "Install the GitHub App, then choose which repositories your bot can read or push to."}</p>
      ) : (
        <>
          {settings && settings.links.length > 1 && (
            <Select
              label="GitHub installation"
              placeholder="Choose a GitHub account or organization"
              disabled={disabled}
              value={selected ? String(selected) : null}
              options={settings.links.map(link => ({ value: String(link.installation), label: link.label }))}
              onChange={id => {
                setPicker(undefined);
                setTarget({ installation: Number(id) });
              }}
            />
          )}
          <p className="m-0 text-14 text-ink-2">
            Choose repositories{account && <> from <strong className="font-medium">{account.label}</strong></>} for your bot. Select <strong className="font-medium">Can push</strong> to let it push branches and open pull requests.
          </p>
          {!picker ? (
            loading && !problem && <p role="status" className="m-0 text-13 text-ink-3">Loading repositories…</p>
          ) : !picker.repos.length ? (
            <Hint>No repositories are available to both you and the GitHub App.</Hint>
          ) : (
            <ul className="repo-list">
              {picker.repos.map((repo) => {
                const access = picker.chosen.get(repo.id);
                return (
                  <li key={repo.id} className="repo-row">
                    <label className="repo-name cursor-pointer text-14">
                      <Checkbox disabled={disabled} checked={!!access} onChange={(e) => choose(repo.id, e.target.checked ? "read" : null)} />
                      <span className="truncate" title={repo.slug}>{repo.slug}</span>
                      {repo.private && <span className="shrink-0 text-12 text-ink-3">Private</span>}
                    </label>
                    <Select<Access>
                      size="sm"
                      label={`Access to ${repo.slug}`}
                      disabled={disabled || !access || repo.access !== "write"}
                      value={access ?? "read"}
                      options={repo.access === "write" ? CAN_PUSH : READ_ONLY}
                      onChange={(access) => choose(repo.id, access)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {settings?.installUrl && (
              <button type="button" className="cursor-pointer border-0 bg-transparent p-0 font-sans text-13 text-ink underline underline-offset-3 disabled:cursor-default disabled:opacity-45" disabled={disabled} onClick={() => run(() => grant())}>
                Add repositories on GitHub
              </button>
            )}
            {problem && <Button size="sm" disabled={disabled} onClick={() => setTarget({ ...target })}>Retry</Button>}
          </div>
          {connection && picker && settings?.connection && settings.connection.installation !== picker.installation && (
            <Hint warn>Saving replaces this bot’s access to {settings.connection.label} with the repositories selected here.</Hint>
          )}
        </>
      )}
      {identityOnly && <Hint>You can connect now and choose repositories later. This bot won’t have repository access until you select them.</Hint>}
    </ConnectForm>
  );
}
