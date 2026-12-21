import { useEffect, useState } from "react";
import { explain, type GithubSettings, githubOwner, githubOwnerLink, githubRepos, githubSettings, setGithub } from "./api";
import type { AccountStatus } from "./connectionState";
import { type AppProps, ConnectForm, NeededBy } from "./ConnectorAccess";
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
  const [settings, owner] = await Promise.all([configured ? null : githubSettings(bot), githubOwner()]);
  const account = settings?.links[0];
  if (!configured && !account) return { authorize: install(bot) };
  return {
    linked: account && `${account.label} · No repositories selected`,
    authorize: owner.login ? undefined : signIn(bot),
  };
}

type Access = "read" | "write";
const READ_ONLY = [{ value: "read", label: "Read only" }] as const;
const CAN_PUSH = [...READ_ONLY, { value: "write", label: "Can push" }] as const;

export function GitHub(props: AppProps) {
  const { bot, info, offline, busy, connection, returned, authorize, run } = props;
  const [settings, setSettings] = useState<GithubSettings | null>(null);
  const [login, setLogin] = useState<string | null>(null);
  const [picker, setPicker] = useState<Picker>();
  const [problem, setProblem] = useState("");
  const [target, setTarget] = useState({ installation: Number(returned) });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (offline) return;
    let live = true;
    async function load() {
      const [next, owner] = await Promise.all([githubSettings(bot), githubOwner()]);
      if (!live) return;
      setSettings(next);
      setLogin(owner.login);
      const installation = target.installation || next.connection?.installation || next.links[0]?.installation;
      if (!installation || !owner.login) return;
      if (!next.links.some(l => l.installation === installation)) throw new Error("That GitHub installation is unavailable. Reconnect it to continue.");
      const repos = await githubRepos(installation);
      const saved = next.connection?.installation === installation ? next.connection.repos : [];
      if (live) setPicker(old => repositorySelection(installation, repos, saved, old));
    }
    setProblem("");
    setLoading(true);
    void load().catch(e => { if (live) setProblem(explain(e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [bot, offline, target]);

  async function grant() {
    try {
      const { returned: id } = await authorize(settings?.links.length && !login ? signIn(bot) : install(bot));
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
  const chooseRepos = !!settings?.links.length && !!login;
  const disabled = offline || busy || loading;
  return (
    <ConnectForm
      context={props}
      onSubmit={async () => {
        if (!chooseRepos) return grant();
        if (picker) return setGithub(bot, picker.installation, [...picker.chosen].map(([id, access]) => ({ id, access })));
      }}
      label={chooseRepos ? "Save" : "Continue to GitHub"}
      loading={!settings}
      disabled={loading || !!problem || (chooseRepos && !picker?.chosen.size)}
      problem={problem}
    >
      {!chooseRepos ? (
        <p className="m-0 text-14 text-ink-2">{settings?.links.length ? "Sign in to verify repository access." : "Install the GitHub App, then choose which repositories your bot can read or push to."}</p>
      ) : (
        <>
          <p className="m-0 text-14 text-ink-2">
            Choose repositories{account && <> from <strong className="font-medium">{account.label}</strong></>} for your bot. Select <strong className="font-medium">Can push</strong> to let it push branches and open pull requests.
          </p>
          {!picker ? (
            !problem && <p role="status" className="m-0 text-13 text-ink-3">Loading repositories…</p>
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
              <button type="button" className="cursor-pointer border-0 bg-transparent p-0 font-sans text-13 text-ink underline underline-offset-3 disabled:cursor-default disabled:opacity-45" disabled={disabled} onClick={() => run(grant)}>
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
      {!props.fromAbility && (
        <div className="flex flex-wrap gap-x-1">
          <NeededBy info={info} connector="github" />
          {login && <Hint>Signed in as {login}.</Hint>}
        </div>
      )}
    </ConnectForm>
  );
}
