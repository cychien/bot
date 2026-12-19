import {
  ArrowLeft01Icon,
  Bookmark02Icon,
  Clock01Icon,
  Delete02Icon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  PlusIcon,
  PuzzleIcon,
  SparklesIcon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { BOT_NAME_LIMIT, type BotView, type TabView } from "../../src/clientwire";
import type { Change, Profile, Settings, Version } from "../../src/config";
import { HARNESSES, HARNESS_NAMES, type HarnessId } from "../../src/wire";
import { ApiError, botInfo, changeInfo, plan } from "./api";
import { Automations } from "./Automations";
import { Connections } from "./Connections";
import { sectionCounts } from "./counts";
import { DefaultAgentField, useDefaultAgent } from "./DefaultAgentField";
import { change as changeWords, latestVersions } from "./history";
import { activeTime } from "./activeTime";
import { Memory } from "./Memory";
import { type Session, SessionIcon, tabName } from "./SessionMark";
import { SessionMenu } from "./SessionMenu";
import { RoleField } from "./RoleField";
import { Skills } from "./Skills";
import { AvatarPicker, BotFace } from "./ui/avatar";
import { AddButton, Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Icon, type IconData } from "./ui/icon";
import { FlyLogo, HarnessLogo } from "./ui/logos";
import { Menu, MenuItem, MenuSeparator } from "./ui/menu";
import { CHIP, Group, Hint, Problem } from "./ui/panel";

const SECTIONS = ["about", "automations", "connections", "skills", "memory"] as const;
type Section = typeof SECTIONS[number];
/** The query a link into the panel names its section with, such as a connector's redirect back from its consent. */
const SECTION_QUERY = "section";

function linkedSection(): Section {
  const named = new URLSearchParams(location.search).get(SECTION_QUERY);
  return SECTIONS.find((s) => s === named) ?? "about";
}

function updateTabFades(rail: HTMLElement) {
  const end = rail.scrollWidth - rail.clientWidth;
  const left = Math.round(rail.scrollLeft);
  rail.toggleAttribute("data-fade-left", end > 0 && left > 0);
  rail.toggleAttribute("data-fade-right", end > 0 && left < end);
}

const PROVIDERS: Record<string, { name: string; logo: ReactNode }> = { sprites: { name: "Fly Sprites", logo: <FlyLogo size={14} /> } };

export interface BotPanelProps {
  bot: BotView;
  /** Moves whenever the bot's settings change, so they are read again. */
  seq: number | undefined;
  currentTab: string | null;
  onNewTab: () => void;
  sessions: Session[];
  offline: boolean;
  /** Beside the chat; otherwise it is the whole screen and leads back to the chat. */
  wide: boolean;
  onBack: () => void;
  onOpenTab: (tab: string) => void;
  onCloseTab: (tab: TabView) => void;
  onDeleteTab: (tab: TabView) => void;
  onHarness: (harness: HarnessId) => boolean;
  /** A new picture as a data URL, or null to remove it. */
  onAvatar: (image: string | null) => void;
  onDelete: () => void;
}

export function BotPanel(props: BotPanelProps) {
  const { bot, seq, offline } = props;
  const [section, setSection] = useState(linkedSection);
  const [info, setInfo] = useState<Settings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const tabList = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const rail = tabList.current!;
    const showCurrent = () => {
      rail.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
      updateTabFades(rail);
    };
    showCurrent();
    const observer = new ResizeObserver(showCurrent);
    observer.observe(rail);
    for (const tab of rail.children) observer.observe(tab);
    return () => observer.disconnect();
  }, [section]);

  useEffect(() => {
    const query = new URLSearchParams(location.search);
    if (!query.has(SECTION_QUERY)) return;
    query.delete(SECTION_QUERY);
    history.replaceState(history.state, "", `${location.pathname}${query.size ? `?${query}` : ""}`);
  }, []);

  useEffect(() => {
    let live = true;
    botInfo(bot.id).then(
      (next) => live && receive(next),
      (error: Error) => live && setProblem(error.message),
    );
    return () => {
      live = false;
    };
  }, [bot.id, seq]);

  function receive(next: Settings) {
    setInfo((current) => current && current.rev > next.rev ? current : next);
  }

  async function apply(change: Change): Promise<boolean> {
    if (!info) return false;
    setBusy(true);
    setProblem(null);
    try {
      receive(await changeInfo(bot.id, info.rev, change));
      return true;
    } catch (error) {
      setProblem(error instanceof ApiError ? error.message : "Could not save. Check the connection and try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  const counts = info ? sectionCounts(info) : null;
  const tabs: { id: Section; label: string; count?: number | undefined }[] = [
    { id: "about", label: "About" },
    { id: "automations", label: "Automations", count: counts?.automations },
    { id: "connections", label: "Connections", count: counts?.connections },
    { id: "skills", label: "Skills", count: counts?.skills },
    { id: "memory", label: "Memory", count: counts?.memory },
  ];

  return (
    <section aria-label={`About ${bot.name}`} className="flex h-full min-h-0 flex-col bg-white font-sans text-15 text-ink antialiased [color-scheme:light]">
      <header className="flex h-[calc(--spacing(10)+env(safe-area-inset-top))] shrink-0 items-center gap-0.5 pr-2.5 pl-[var(--chat-inset,10px)] pt-[env(safe-area-inset-top)] shadow-[inset_0_-1px_var(--color-line)] max-md:pl-1">
        {!props.wide && (
          <IconButton icon={ArrowLeft01Icon} label="Back to the chat" onClick={props.onBack} className="md:mr-1 md:text-ink-2" />
        )}
        <nav
          ref={tabList}
          role="tablist"
          aria-label="Bot info"
          onScroll={(e) => updateTabFades(e.currentTarget)}
          className="bot-info-tabs flex h-full min-w-0 flex-1 scroll-px-6 items-center gap-0.5 overflow-x-auto overscroll-x-contain [scrollbar-width:none]"
        >
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-label={t.count ? `${t.label} (${t.count})` : t.label}
              aria-selected={section === t.id}
              onClick={() => setSection(t.id)}
              className={cx(
                "m-0 shrink-0 cursor-pointer rounded-md border-0 px-2 py-1 font-sans text-13 leading-5 whitespace-nowrap outline-none focus-visible:shadow-focus",
                section === t.id ? "bg-subtle font-medium text-ink" : "bg-transparent text-ink-3 hover:bg-canvas hover:text-ink",
              )}
            >
              {t.label}
              {t.count ? <span className="ml-1 text-11 leading-none font-normal text-ink-3">{t.count}</span> : null}
            </button>
          ))}
        </nav>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-[calc(--spacing(4)+env(safe-area-inset-bottom))]">
        {problem && <Problem>{problem}</Problem>}
        {info?.detail && <p className="m-0 mb-4 rounded-field bg-subtle px-3 py-2 text-13 text-ink-2">{info.detail}</p>}
        {!info ? (
          <>
            {!problem && <p role="status" className="shimmer m-0 w-fit text-13 text-ink-3">Loading</p>}
            {section === "about" && <Sessions {...props} />}
          </>
        ) : section === "about" ? (
          <About {...props} info={info} busy={busy} apply={apply} />
        ) : section === "automations" ? (
          <Automations info={info} offline={offline} busy={busy} apply={apply} />
        ) : section === "connections" ? (
          <Connections bot={bot.id} info={info} offline={offline} onInfo={receive} />
        ) : section === "memory" ? (
          <Memory info={info} offline={offline} busy={busy} problem={problem} apply={apply} />
        ) : (
          <Skills info={info} offline={offline} busy={busy} apply={apply} />
        )}
      </div>
    </section>
  );
}

function Sessions({ bot, sessions, currentTab, onNewTab, offline, onOpenTab, onCloseTab, onDeleteTab }: BotPanelProps) {
  const disabled = offline || bot.state === "deleting";
  return (
    <Group
      title="Sessions"
      compact
      action={<AddButton size="sm" label="New session" onClick={onNewTab} disabled={disabled} />}
    >
      <ul className="-mx-2 my-0 grid list-none p-0">
        {sessions.map(({ tab, open, mark }) => (
          <li key={tab.id} className="relative flex min-w-0 items-center rounded-md pr-2 hover:bg-canvas not-last:after:absolute not-last:after:inset-x-2 not-last:after:bottom-0 not-last:after:h-px not-last:after:bg-line">
            <button
              type="button"
              onClick={() => onOpenTab(tab.id)}
              disabled={tab.closedAt !== null && offline}
              title={tabName(tab)}
              aria-current={tab.id === currentTab ? "page" : undefined}
              className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2 text-left text-13 outline-none focus-visible:shadow-focus"
            >
              <SessionIcon tab={tab} mark={mark} size={15} />
              <span className="truncate">{tabName(tab)}</span>
            </button>
            <SessionMenu
              tab={tab}
              trigger={<MoreButton label={`More options for ${tabName(tab)}`} />}
              disabled={disabled}
              onClose={open ? onCloseTab : undefined}
              onDelete={onDeleteTab}
            />
          </li>
        ))}
      </ul>
    </Group>
  );
}

function About(props: BotPanelProps & { info: Settings; busy: boolean; apply: (change: Change) => Promise<boolean> }) {
  const { bot, sessions, offline, info, busy, apply, onHarness, onAvatar, onDelete } = props;
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const working = sessions.some(({ tab }) => tab.running || tab.view === "terminal" || tab.view === "returning");
  const activeSeconds = useActiveSeconds(bot.id, bot.online, working);
  const profile = info.items.find((i) => i.kind === "profile")?.body ?? { name: bot.name, job: bot.job ?? "" };
  const role = profile.job.trim();
  const missing = bot.state === "ready" && !bot.harnesses.includes(bot.harness);
  const computer = PROVIDERS[bot.provider];

  return (
    <>
      <div className="flex items-center gap-2.5">
        <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-md">
          <BotFace seed={bot.avatarSeed} image={bot.avatar} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="m-0 truncate text-15 leading-5 font-semibold tracking-[-0.01em]">{bot.name}</h2>
          {activeSeconds !== null && (
            <p className="m-0 text-12 leading-4 text-ink-3">
              <time dateTime={`PT${activeSeconds}S`} className="whitespace-nowrap tabular-nums">{activeTime(activeSeconds)}</time> active this month
            </p>
          )}
        </div>
        <Menu align="end" trigger={<MoreButton label="More" />}>
          <MenuItem icon={PencilEdit02Icon} onSelect={() => setEditing(true)} disabled={offline || bot.state === "deleting"}>
            Edit bot
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon={Delete02Icon} tone="danger" onSelect={() => setDeleting(true)} disabled={bot.state === "deleting"}>
            Delete bot
          </MenuItem>
        </Menu>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        <Menu
          trigger={
            <button type="button" disabled={offline} className={cx(CHIP, "m-0 cursor-pointer border-0 font-sans outline-none hover:bg-line focus-visible:shadow-focus disabled:cursor-default disabled:hover:bg-subtle")}>
              <HarnessLogo harness={bot.harness} size={13} />
              Default {HARNESS_NAMES[bot.harness]}
            </button>
          }
          width={220}
        >
          {HARNESSES.map((h) => (
            <MenuItem key={h} lead={<HarnessLogo harness={h} size={15} />} checked={h === bot.harness} onSelect={() => h !== bot.harness && onHarness(h)}>
              {HARNESS_NAMES[h]}
            </MenuItem>
          ))}
        </Menu>
        {computer && (
          <span className={CHIP}>
            {computer.logo}
            {computer.name}
          </span>
        )}
      </div>
      {missing ? (
        <Hint warn>Its computer does not have {HARNESS_NAMES[bot.harness]} yet. New conversations wait until it does.</Hint>
      ) : bot.state === "ready" && !info.synced ? (
        <Hint>The latest change reaches the bot by its next message.</Hint>
      ) : null}

      <Group title="Role" compact>
        {role ? (
          <p className="m-0 text-14 leading-[1.6] whitespace-pre-wrap [overflow-wrap:anywhere]">{role}</p>
        ) : (
          <span className={CHIP}>empty</span>
        )}
      </Group>

      <Sessions {...props} />

      {(info.history.length > 0 || !!info.activity?.length) && (
        <Group title="Activity" compact>
          <Activity info={info} botName={bot.name} offline={offline} busy={busy} onUndo={(id) => void apply({ op: "undo", id })} />
        </Group>
      )}

      <EditBot
        open={editing}
        bot={bot}
        profile={profile}
        busy={busy}
        offline={offline}
        onClose={() => setEditing(false)}
        onSave={async (next, harness, picture) => {
          const changed = next.name !== profile.name || next.job !== profile.job;
          if (changed && !(await apply({ op: "put", item: { kind: "profile", key: "", body: next } }))) return;
          if (harness !== bot.harness && !onHarness(harness)) return;
          if (picture) onAvatar(picture.image);
          setEditing(false);
        }}
      />
      <Dialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${bot.name}?`}
        description="Its computer, its files, and its chat are deleted. This cannot be undone."
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setDeleting(false);
                onDelete();
              }}
            >
              Delete
            </Button>
          </>
        }
      />
    </>
  );
}

/** The settings' history as a timeline, newest first, with Undo on each setting's latest change. */
function Activity({ info, botName, offline, busy, onUndo }: { info: Settings; botName: string; offline: boolean; busy: boolean; onUndo: (id: number) => void }) {
  const undoable = latestVersions(info.history);
  const shown = [...(info.activity ?? []), ...info.history].sort((a, b) => b.at - a.at).slice(0, 20);
  return (
    <ol className="m-0 grid list-none p-0">
      {shown.map((v, i) => {
        if ("ability" in v) {
          const name = info.abilities?.find((a) => a.id === v.ability)?.name ?? v.ability;
          return (
            <li key={v.id} className="flex items-start gap-3 pt-1.25 pb-2.25 text-13 leading-[1.45] text-ink-3">
              <span className="grid h-4.75 w-4.25 place-items-center"><Icon icon={PuzzleIcon} size={14} /></span>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]"><b className="font-medium text-ink">{name}</b> · {v.text}</span>
              <span className="text-12 leading-[19px] whitespace-nowrap tabular-nums">{when(v.at)}</span>
            </li>
          );
        }
        const { verb, what } = changeWords(v);
        const who = v.author === "user" ? "You" : v.author === "bot" ? botName : v.author === "bucky" ? "Bucky" : v.author;
        return (
          <li key={v.id} className="relative flex items-start gap-3 pt-1.25 pb-2.25 text-13 leading-[1.45]">
            {i < shown.length - 1 && <span aria-hidden="true" className="absolute top-6.5 -bottom-0.75 left-2 w-px bg-line" />}
            <span className="grid h-4.75 w-4.25 shrink-0 place-items-center text-ink-3">
              <Icon icon={glyph(v)} size={14} />
            </span>
            <span className="min-w-0 flex-1 text-ink-3 [overflow-wrap:anywhere]">
              <b className="font-medium text-ink">{who}</b> {verb} <b className="font-medium text-ink">{what}</b>
              {undoable.has(v.id) && !v.fixed && (
                <button
                  type="button"
                  disabled={busy || offline}
                  onClick={() => onUndo(v.id)}
                  className="m-0 ml-2 cursor-pointer border-0 bg-transparent p-0 font-sans text-12 font-medium text-ink-2 underline decoration-line underline-offset-3 outline-none hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45"
                >
                  {v.undoes === null ? "Undo" : "Redo"}
                </button>
              )}
            </span>
            <span className="text-12 leading-[19px] whitespace-nowrap text-ink-3 tabular-nums">{when(v.at)}</span>
          </li>
        );
      })}
    </ol>
  );
}

function glyph(v: Version): IconData {
  if (v.undoes !== null) return Undo02Icon;
  if (v.removed) return Delete02Icon;
  if (v.kind === "automation") return Clock01Icon;
  if (v.kind === "ability") return PuzzleIcon;
  if (v.kind === "memory") return Bookmark02Icon;
  if (v.kind === "skill") return v.added ? PlusIcon : SparklesIcon;
  return PencilEdit02Icon;
}

function when(at: number): string {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function EditBot({
  open,
  bot,
  profile,
  busy,
  offline,
  onClose,
  onSave,
}: {
  open: boolean;
  bot: BotView;
  profile: Profile;
  busy: boolean;
  offline: boolean;
  onClose: () => void;
  onSave: (profile: Profile, harness: HarnessId, picture: { image: string | null } | null) => Promise<void>;
}) {
  const id = useId();
  const [draft, setDraft] = useState(profile);
  const agent = useDefaultAgent(open, bot.harness);
  const blocked = offline || !draft.name.trim() || agent.blocked;
  const [picture, setPicture] = useState<{ image: string | null } | null>(null);
  const [pictureProblem, setPictureProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDraft(profile);
    setPicture(null);
    setPictureProblem(null);
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title="Edit bot"
      width={520}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form={`${id}-form`} loading={busy} disabled={blocked}>
            Save
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || blocked || !agent.value) return;
          void onSave({ name: draft.name.trim(), job: draft.job.trim() }, agent.value, picture);
        }}
      >
        <div className="flex items-end gap-3.5">
          <AvatarPicker seed={bot.avatarSeed} image={picture ? picture.image : bot.avatar} onChange={(image) => setPicture({ image })} onProblem={setPictureProblem} />
          <Field label="Name" required htmlFor={`${id}-name`} className="flex-1">
            <Input id={`${id}-name`} required value={draft.name} maxLength={BOT_NAME_LIMIT} autoComplete="off" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
        </div>
        {pictureProblem && <p className="m-0 text-12 text-bad">{pictureProblem}</p>}
        <RoleField value={draft.job} onChange={(job) => setDraft({ ...draft, job })} />
        <DefaultAgentField agent={agent} disabled={busy || offline} hint="New sessions start with this agent." />
      </form>
    </Dialog>
  );
}

/** This month's active seconds of `bot`, or null until the plan is read or when it cannot be. */
function useActiveSeconds(bot: string, online: boolean, working: boolean): number | null {
  const [seconds, setSeconds] = useState<number | null>(null);
  const previous = useRef<{ online: boolean; working: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    const refresh = () => plan().then(
      (view) => live && setSeconds(view.byBot.find((b) => b.bot === bot)?.seconds ?? 0),
      () => live && setSeconds(null),
    );
    const visible = () => document.visibilityState === "visible" && void refresh();
    const last = previous.current;
    previous.current = { online, working };
    if (seconds === null || !last || (last.working && !working) || (last.online && !online)) visible();
    document.addEventListener("visibilitychange", visible);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", visible);
    };
  }, [bot, online, working]);
  return seconds;
}

function MoreButton(props: Omit<React.ComponentProps<typeof IconButton>, "icon">) {
  return <IconButton icon={MoreHorizontalIcon} className="data-[popup-open]:bg-subtle data-[popup-open]:text-ink" {...props} />;
}
