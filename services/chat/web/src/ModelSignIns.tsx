import { useEffect, useState } from "react";
import type { ModelProvider, ModelSettings } from "../../../gateway/src/modelauth";
import type { HarnessId } from "../../src/wire";
import { ApiError, modelSettings, pickModelLogin } from "./api";
import { ConnectHarness } from "./ConnectHarness";
import { HARNESSES, HARNESS_PROVIDER, visibleLogins } from "./harnesses";
import { ClaudeLogo, OpenAILogo } from "./ui/logos";
import { Menu, MenuItem } from "./ui/menu";
import { ConnectedBadge, Empty, Group, List, Problem, Row, RowButton, RowIcon } from "./ui/panel";

const PROVIDERS = ["anthropic", "openai"] as const;
const PROVIDER: Record<ModelProvider, string> = { anthropic: "Claude", openai: "OpenAI" };
const LOGO = { anthropic: ClaudeLogo, openai: OpenAILogo };

function problemOf(error: unknown): string {
  return error instanceof ApiError ? error.message : "Could not reach the server. Check the connection and try again.";
}

/** The account's model sign-ins, or with `bot` which of them that bot runs on. Nothing secret ever reaches the page.
 * `onLogins` hears how many sign-ins the account has, each time they are read. */
export function ModelSignIns({ bot, offline, title = "Model sign-ins", onLogins }: { bot: string | null; offline: boolean; title?: string; onLogins?: (count: number) => void }) {
  const [settings, setSettings] = useState<ModelSettings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<{ harness: HarnessId; mode: "connect" | "reconnect" } | null>(null);
  const [busy, setBusy] = useState(false);

  async function reload() {
    try {
      const read = await modelSettings();
      setSettings(read);
      setProblem(null);
      onLogins?.(read.logins.length);
    } catch (error) {
      setProblem(problemOf(error));
    }
  }

  useEffect(() => {
    void reload();
  }, []);

  async function act(run: () => Promise<unknown>) {
    setBusy(true);
    setProblem(null);
    try {
      await run();
      await reload();
    } catch (error) {
      setProblem(problemOf(error));
    } finally {
      setBusy(false);
    }
  }

  const defaults = settings?.defaults ?? {};
  const own = bot ? (settings?.bots[bot] ?? {}) : {};
  const logins = visibleLogins(settings?.logins ?? [], own.openai ?? defaults.openai);
  if (bot) {
    const providers = PROVIDERS.filter((p) => logins.some((l) => l.provider === p));
    return (
      <Group title="Model sign-in">
        {problem && <Problem>{problem}</Problem>}
        {!settings ? (
          !problem && <p className="m-0 text-13 text-ink-3">Loading…</p>
        ) : providers.length === 0 ? (
          <Empty>No model sign-in yet. Add one in Global settings.</Empty>
        ) : (
          <List>
            {providers.map((p) => {
              const running = logins.find((l) => l.id === (own[p] ?? defaults[p]));
              return (
                <Row
                  key={p}
                  lead={<RowIcon logo={LOGO[p]} />}
                  title={PROVIDER[p]}
                  detail={running ? `${own[p] ? "" : "Account default: "}${running.label}${running.state === "expired" ? ", which expired" : ""}` : "None picked"}
                  warn={running?.state === "expired"}
                  trail={
                    <Menu align="end" width={240} trigger={<RowButton disabled={busy || offline}>Change</RowButton>}>
                      <MenuItem checked={!own[p]} onSelect={() => void act(() => pickModelLogin(bot, p, null))}>
                        Account default
                      </MenuItem>
                      {logins
                        .filter((l) => l.provider === p)
                        .map((l) => (
                          <MenuItem key={l.id} checked={own[p] === l.id} onSelect={() => void act(() => pickModelLogin(bot, p, l.id))}>
                            {l.label}
                          </MenuItem>
                        ))}
                    </Menu>
                  }
                />
              );
            })}
          </List>
        )}
      </Group>
    );
  }

  return (
    <Group title={title}>
      {problem && <Problem>{problem}</Problem>}
      {!settings ? (
        !problem && <p role="status" className="shimmer m-0 w-fit text-13 text-ink-3">Loading sign-ins</p>
      ) : (
        <List>
          {HARNESSES.map((harness) => {
            const provider = HARNESS_PROVIDER[harness];
            const saved = logins.filter((login) => login.provider === provider);
            const current = saved.find((login) => login.id === defaults[provider]) ?? saved[0];
            const expired = current?.state === "expired";
            const options = provider === "anthropic" ? "Subscription or API key" : "ChatGPT subscription or API key";
            return (
              <Row
                key={provider}
                lead={<RowIcon logo={LOGO[provider]} />}
                title={
                  <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    {PROVIDER[provider]}
                    {current?.state === "ok" && <ConnectedBadge />}
                  </span>
                }
                detail={current ? `${expired ? "Expired · " : ""}${current.label}` : options}
                warn={expired}
                trail={current ? undefined : <span className="text-13 font-medium text-ink-2">Connect</span>}
                disabled={offline || busy}
                onClick={() => setConnecting({ harness, mode: current ? "reconnect" : "connect" })}
              />
            );
          })}
        </List>
      )}

      <ConnectHarness
        harness={connecting?.harness ?? null}
        mode={connecting?.mode}
        offline={offline}
        onClose={() => setConnecting(null)}
        onConnected={() => {
          setConnecting(null);
          void reload();
        }}
      />
    </Group>
  );
}
