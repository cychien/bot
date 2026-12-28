import {
  AiBrain01Icon,
  ArrowLeft01Icon,
  Delete02Icon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  SourceCodeIcon,
  UserCircleIcon,
} from "@hugeicons/core-free-icons";
import { type ReactElement, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { BOT_NAME_LIMIT, type BotView, type TabView } from "../../src/clientwire";
import type { Change, Profile, Settings, Version } from "../../src/config";
import { ALONE_MS, HOUR_MS } from "../../../gateway/src/meter";
import { HARNESSES, HARNESS_NAMES, type HarnessId } from "../../src/wire";
import { ApiError, type Apply, botInfo, changeInfo, COULD_NOT_SAVE, plan } from "./api";
import { RETURN_KEY, returningAbility } from "./abilitySettings";
import { Automations } from "./Automations";
import { connectionLink, Connections } from "./Connections";
import { DefaultAgentField, useDefaultAgent } from "./DefaultAgentField";
import { activitySummary } from "./history";
import { activeTime } from "./activeTime";
import { Memory } from "./Memory";
import { RoleField, SpecialtyField } from "./RoleField";
import { Skills } from "./Skills";
import { stoneTint } from "./stoneDesign";
import { AvatarPicker, BotFace } from "./ui/avatar";
import { Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Icon } from "./ui/icon";
import { FlyLogo, HarnessLogo } from "./ui/logos";
import { useNarrow } from "./ui/media";
import { Menu, MenuItem, MenuSeparator } from "./ui/menu";
import { Select } from "./ui/select";
import { BarButton } from "./ui/page";
import { Blank, Expandable, Group, Hint, Problem } from "./ui/panel";
import { Worktrees } from "./Worktrees";

const SECTIONS = [
  { id: "about", label: "About" },
  { id: "automations", label: "Automations" },
  { id: "connections", label: "Connections" },
  { id: "skills", label: "Skills" },
  { id: "memory", label: "Memory" },
] as const;
const ACTIVITY_SHOWN = 10;
const CHIP = "inline-flex h-6 items-center gap-1.5 rounded-full bg-white px-2.5 py-0 text-12 leading-none text-ink-2 shadow-tile pointer-coarse:h-8 pointer-coarse:px-3 pointer-coarse:text-13";
/** The query a link into the panel names its section with, such as a connector's redirect back from its consent. */
const SECTION_QUERY = "section";

function linkedSection(bot: string) {
  const query = new URLSearchParams(location.search);
  const resume = returningAbility(bot, query, sessionStorage.getItem(RETURN_KEY));
  if (resume?.picker) resume.returned = query.get(resume.picker);
  const section = resume ? "skills" : SECTIONS.find((s) => s.id === query.get(SECTION_QUERY))?.id ?? "about";
  return { section, resume, link: section === "connections" ? connectionLink(query) : null };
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
  /** Its sessions at work now. */
  working: ReadonlySet<string>;
  offline: boolean;
  /** Beside the chat; otherwise it is the whole screen and leads back to the chat. */
  wide: boolean;
  onBack: () => void;
  onOpenSession: (tab: TabView) => void;
  onOpenTab: (tab: string) => void;
  onHarness: (harness: HarnessId) => boolean;
  onAloneHours: (hours: number) => boolean;
  /** A new picture as a data URL, or null to remove it. */
  onAvatar: (image: string | null) => boolean;
  onDeleteWorktree: (id: string) => void;
  /** Puts words in the chat's composer; undefined while no session is open. */
  onSay: ((words: string) => void) | undefined;
  onDelete: () => void;
}

export function BotPanel(props: BotPanelProps) {
  const { bot, seq, offline, onSay } = props;
  const [{ section, resume, link }, select] = useState(() => linkedSection(bot.id));
  const [info, setInfo] = useState<Settings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const tabList = useRef<HTMLElement>(null);
  const received = useRef(0);
  const narrow = useNarrow();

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
    sessionStorage.removeItem(RETURN_KEY);
    const url = new URL(location.href);
    const query = url.searchParams;
    const { provider, review } = connectionLink(query);
    if (!query.has(SECTION_QUERY) && !provider && !review) return;
    query.delete(SECTION_QUERY);
    if (provider) query.delete(provider);
    query.delete("review");
    history.replaceState(history.state, "", url);
  }, []);

  useEffect(() => {
    let live = true;
    const before = received.current;
    botInfo(bot.id).then(
      (next) => live && receive(next, before),
      (error: Error) => live && received.current === before && setProblem(error.message),
    );
    return () => {
      live = false;
    };
  }, [bot.id, seq]);

  function receive(next: Settings, before = received.current) {
    // Connector changes can share a revision with a settings read already in flight.
    const stale = before !== received.current;
    received.current++;
    setInfo(current => current && (current.rev > next.rev || (stale && current.rev === next.rev)) ? current : next);
  }

  async function apply(change: Change): Promise<string | null> {
    if (!info) return COULD_NOT_SAVE;
    setBusy(true);
    setProblem(null);
    try {
      receive(await changeInfo(bot.id, info.rev, change));
      return null;
    } catch (error) {
      return error instanceof ApiError ? error.message : COULD_NOT_SAVE;
    } finally {
      setBusy(false);
    }
  }

  /** A switch has no room for bad news, so the page shows it. */
  const toggle = async (change: Change) => setProblem(await apply(change));

  return (
    <section aria-label={`About ${bot.name}`} className="flex h-full min-h-0 flex-col font-sans text-15 text-ink antialiased [color-scheme:light] max-md:bg-white">
      <header className="flex h-[calc(--spacing(10)+var(--inset-top))] shrink-0 items-center gap-0.5 pr-2.5 pl-[var(--chat-inset,10px)] pt-[var(--inset-top)] max-md:h-auto max-md:flex-wrap max-md:px-0">
        <div className="grid h-14 w-full grid-cols-[1fr_auto_1fr] items-center gap-2 px-4 md:hidden">
          <span className="flex"><BarButton icon={ArrowLeft01Icon} label="Back to the chat" onClick={props.onBack} /></span>
          <span className="truncate text-16 font-semibold">{section !== "about" && bot.name}</span>
          <span className="flex justify-end">{narrow && <BotMenu {...props} info={info} busy={busy} apply={apply} trigger={<BarButton icon={MoreHorizontalIcon} label="More" />} />}</span>
        </div>
        {!props.wide && (
          <IconButton icon={ArrowLeft01Icon} label="Back to the chat" onClick={props.onBack} className="mr-1 text-ink-2 max-md:hidden" />
        )}
        <nav
          ref={tabList}
          role="tablist"
          aria-label="Bot info"
          onScroll={(e) => updateTabFades(e.currentTarget)}
          className="bot-info-tabs @container/tabs flex h-full min-w-0 flex-1 scroll-px-6 items-center gap-0.5 overflow-x-auto px-px overscroll-x-contain [scrollbar-width:none] max-md:h-12 max-md:flex-none max-md:w-full max-md:gap-1 max-md:px-4"
        >
          {SECTIONS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={section === t.id}
              onClick={() => select({ section: t.id, link: null, resume: null })}
              className={cx(
                "m-0 shrink-0 cursor-pointer rounded-md border-0 px-1.5 py-1 font-sans text-13 leading-5 whitespace-nowrap outline-none focus-visible:shadow-focus @min-[360px]/tabs:px-2 pointer-coarse:h-9 pointer-coarse:rounded-full pointer-coarse:px-3.5",
                section === t.id ? "bg-white font-medium text-ink shadow-chosen max-md:bg-subtle max-md:shadow-none" : "bg-transparent text-ink-3 hover:bg-hover hover:text-ink",
              )}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-[calc(--spacing(4)+env(safe-area-inset-bottom))]">
        {problem && <Problem>{problem}</Problem>}
        {info?.detail && <p className="m-0 mb-4 rounded-field bg-subtle px-3 py-2 text-13 text-ink-2">{info.detail}</p>}
        {!info ? (
          !problem && <p role="status" className="shimmer m-0 w-fit text-13 text-ink-3">Loading</p>
        ) : section === "about" ? (
          <About {...props} info={info} busy={busy} apply={apply} />
        ) : section === "automations" ? (
          <Automations bot={bot.id} info={info} offline={offline} busy={busy} apply={apply} onToggle={toggle} onOpenSession={props.onOpenSession} onOpenTab={props.onOpenTab} onSay={onSay} />
        ) : section === "connections" ? (
          <Connections bot={bot.id} info={info} offline={offline} onInfo={receive} link={link} />
        ) : section === "memory" ? (
          <Memory info={info} offline={offline} busy={busy} apply={apply} onSay={onSay} />
        ) : (
          <Skills info={info} onInfo={receive} resume={resume} offline={offline} busy={busy} apply={apply} onToggle={toggle} onSay={onSay} />
        )}
      </div>
    </section>
  );
}

interface SettingsProps {
  info: Settings | null;
  busy: boolean;
  apply: Apply;
}

const profileOf = (bot: BotView, info: Settings | null) => info?.items.find((i) => i.kind === "profile")?.body ?? { name: bot.name, job: bot.job ?? "", specialty: bot.specialty };

function About(props: BotPanelProps & SettingsProps & { info: Settings }) {
  const { bot, working, offline, info, onHarness } = props;
  const narrow = useNarrow();
  const activeSeconds = useActiveSeconds(bot.id, bot.online, working.size > 0);
  const role = profileOf(bot, info).job.trim();
  const missing = bot.state === "ready" && !bot.harnesses.includes(bot.harness);
  const computer = PROVIDERS[bot.provider];

  return (
    <>
      <div style={{ background: bot.avatar ? undefined : stoneTint(bot.avatarSeed) }} className="rounded-2xl bg-canvas p-3.5 max-md:p-4">
        <div className="flex items-center gap-3 max-md:gap-3.5">
          <span aria-hidden="true" className="grid size-11 shrink-0 place-items-center rounded-lg max-md:size-15 max-md:rounded-2xl">
            <BotFace seed={bot.avatarSeed} image={bot.avatar} variant="icon" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="m-0 truncate text-16 leading-5.5 font-semibold tracking-[-0.01em] max-md:text-20 max-md:leading-7">{bot.name}</h2>
            {activeSeconds !== null && (
              <p className="m-0 mt-0.5 text-12 leading-4 text-ink-3">
                <time dateTime={`PT${activeSeconds}S`} className="whitespace-nowrap tabular-nums">{activeTime(activeSeconds)}</time> of compute time this period
              </p>
            )}
          </div>
          {!narrow && <BotMenu {...props} trigger={<MoreButton label="More" />} />}
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5 max-md:mt-4 max-md:gap-2">
          <Menu
            trigger={
              <button type="button" disabled={offline} className={cx(CHIP, "m-0 cursor-pointer border-0 font-sans outline-none enabled:hover:bg-canvas focus-visible:shadow-focus disabled:cursor-default")}>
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
      </div>
      {missing ? (
        <Hint warn>Its computer does not have {HARNESS_NAMES[bot.harness]} yet. New sessions wait until it does.</Hint>
      ) : bot.state === "ready" && !info.synced ? (
        <Hint>The latest change reaches the bot by its next message.</Hint>
      ) : null}

      {bot.specialty && (
        <Group title="Specialty" compact>
          <p className="m-0 text-14 leading-[1.6] [overflow-wrap:anywhere]">{bot.specialty}</p>
        </Group>
      )}
      <Group title="Role" compact>
        {role ? (
          <p className="m-0 text-14 leading-[1.6] whitespace-pre-wrap [overflow-wrap:anywhere]">{role}</p>
        ) : (
          <BotEditor {...props}>
            {(edit) => <Blank action={<Button size="sm" disabled={offline || bot.state === "deleting"} onClick={edit}>Add</Button>}>What it does, how it sounds and the rules it keeps.</Blank>}
          </BotEditor>
        )}
      </Group>

      {bot.worktrees && <Worktrees list={bot.worktrees} working={working} offline={offline} onOpen={props.onOpenTab} onDelete={props.onDeleteWorktree} />}

      {(info.history.length > 0 || !!info.activity?.length) && (
        <Group title="Activity" compact>
          <Activity info={info} />
        </Group>
      )}
    </>
  );
}

function BotEditor({ bot, offline, info, busy, apply, onHarness, onAloneHours, onAvatar, children }: BotPanelProps & SettingsProps & { children: (edit: () => void) => ReactNode }) {
  const [editing, setEditing] = useState(false);
  const profile = profileOf(bot, info);

  return (
    <>
      {children(() => setEditing(true))}
      <EditBot
        open={editing}
        bot={bot}
        profile={profile}
        busy={busy}
        offline={offline}
        onClose={() => setEditing(false)}
        onSave={async (next, harness, aloneHours, picture) => {
          const changed = next.name !== profile.name || next.job !== profile.job || next.specialty !== (profile.specialty ?? "");
          const refused = changed ? await apply({ op: "put", item: { kind: "profile", key: "", body: next } }) : null;
          if (refused !== null) return refused;
          if (harness !== bot.harness && !onHarness(harness)) return COULD_NOT_SAVE;
          if (aloneHours !== null && aloneHours !== bot.aloneHours && !onAloneHours(aloneHours)) return COULD_NOT_SAVE;
          if (picture && !onAvatar(picture.image)) return COULD_NOT_SAVE;
          setEditing(false);
          return null;
        }}
      />
    </>
  );
}

/** What can be done with the bot as a whole. */
function BotMenu({ trigger, ...props }: BotPanelProps & SettingsProps & { trigger: ReactElement }) {
  const { bot, offline, info, onDelete } = props;
  const [deleting, setDeleting] = useState(false);

  return (
    <>
      <BotEditor {...props}>
        {(edit) => (
          <Menu align="end" trigger={trigger}>
            <MenuItem icon={PencilEdit02Icon} onSelect={edit} disabled={!info || offline || bot.state === "deleting"}>
              Edit bot
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon={Delete02Icon} tone="danger" onSelect={() => setDeleting(true)} disabled={bot.state === "deleting"}>
              Delete bot
            </MenuItem>
          </Menu>
        )}
      </BotEditor>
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

function Activity({ info }: { info: Settings }) {
  const entries = [...(info.activity ?? []), ...info.history].sort((a, b) => b.at - a.at);
  return (
    <Expandable items={entries} limit={ACTIVITY_SHOWN} label="activity entries">
      {(shown) => (
        <ol className="m-0 list-none p-0 text-12 text-ink-3">
          {shown.map((v) => {
            const isLog = "ability" in v;
            const { kind, title, detail } = isLog
              ? { kind: "Ability", title: info.abilities?.find((a) => a.id === v.ability)?.name ?? v.ability, detail: `reported “${v.text}”` }
              : activitySummary(v);
            return (
              <li key={`${isLog ? "log" : "change"}:${v.id}`} className="relative flex h-7 items-center gap-2 not-last:after:absolute not-last:after:top-6 not-last:after:left-2 not-last:after:h-2 not-last:after:w-px not-last:after:bg-line-2">
                <span title={kind} className="grid size-4 shrink-0 place-items-center">
                  <ActivityIcon entry={v} label={kind === title ? undefined : kind} />
                </span>
                <span title={`${title} ${detail}`} className="flex min-w-0 items-baseline gap-1 text-ink-2">
                  <strong className={cx("truncate font-medium text-ink", isLog && "max-w-1/2 shrink-0")}>{title}</strong>
                  <span className={cx("truncate", !isLog && "shrink-0")}> {detail}</span>
                </span>
                <time dateTime={new Date(v.at).toISOString()} className="ml-auto shrink-0 whitespace-nowrap text-ink-3/80 tabular-nums">{when(v.at)}</time>
              </li>
            );
          })}
        </ol>
      )}
    </Expandable>
  );
}

const ACTIVITY_MARKS = {
  skill: <path d="M12 2.5C13.2 9 15 10.8 21.5 12 15 13.2 13.2 15 12 21.5 10.8 15 9 13.2 2.5 12 9 10.8 10.8 9 12 2.5Z" fill="currentColor" stroke="none" />,
  routine: <path d="M18.4 6.8A8.25 8.25 0 1 0 20.25 12M12 7.8V12l2.8 1.8" strokeWidth={2} />,
  trigger: <path d="M13.6 2.5 5.5 13.6h5.3L9.6 21.5l8.6-11.6h-5.6Z" fill="currentColor" strokeWidth={1} />,
};

function ActivityIcon({ entry, label }: { entry: Version | NonNullable<Settings["activity"]>[number]; label?: string }) {
  const props = { label, size: 14, strokeWidth: 1.7 };
  if ("ability" in entry || entry.kind === "ability") return <Icon icon={SourceCodeIcon} {...props} />;
  if (entry.kind === "memory") return <Icon icon={AiBrain01Icon} {...props} />;
  if (entry.kind !== "automation" && entry.kind !== "skill") return <Icon icon={UserCircleIcon} {...props} />;

  const mark = entry.kind === "skill" ? "skill" : entry.rule ? "trigger" : "routine";
  return (
    <svg
      viewBox="0 0 24 24" width={14} height={14}
      fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round"
      role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}
    >
      {ACTIVITY_MARKS[mark]}
    </svg>
  );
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
  /** Says why it was refused, or null once it is saved. */
  onSave: (profile: Profile, harness: HarnessId, aloneHours: number | null, picture: { image: string | null } | null) => Promise<string | null>;
}) {
  const id = useId();
  const [draft, setDraft] = useState(profile);
  const agent = useDefaultAgent(open, bot.harness);
  const blocked = offline || !draft.name.trim() || agent.blocked;
  const [aloneHours, setAloneHours] = useState<number | null>(null);
  const [picture, setPicture] = useState<{ image: string | null } | null>(null);
  const [pictureProblem, setPictureProblem] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setProblem(null);
    setDraft(profile);
    setAloneHours(null);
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
          setProblem(null);
          void onSave({ name: draft.name.trim(), job: draft.job.trim(), specialty: draft.specialty?.trim() ?? "" }, agent.value, aloneHours, picture).then(setProblem);
        }}
      >
        <div className="flex items-end gap-3.5">
          <AvatarPicker seed={bot.avatarSeed} image={picture ? picture.image : bot.avatar} onChange={(image) => setPicture({ image })} onProblem={setPictureProblem} />
          <Field label="Name" required htmlFor={`${id}-name`} className="flex-1">
            <Input id={`${id}-name`} required value={draft.name} maxLength={BOT_NAME_LIMIT} autoComplete="off" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
        </div>
        {pictureProblem && <p className="m-0 text-12 text-bad">{pictureProblem}</p>}
        <SpecialtyField value={draft.specialty ?? ""} onChange={specialty => setDraft({ ...draft, specialty })} />
        <RoleField value={draft.job} onChange={(job) => setDraft({ ...draft, job })} />
        <DefaultAgentField agent={agent} disabled={busy || offline} hint="New sessions start with this agent." />
        <AloneField open={open} hours={aloneHours ?? bot.aloneHours} onChange={setAloneHours} disabled={busy || offline} />
        {problem && <Problem>{problem}</Problem>}
      </form>
    </Dialog>
  );
}

const ALONE_HOURS = [2, 5, 10, 20, 0];

/** How long the bot works with nobody there. The default is ALONE_MS, or no end where compute time has none. */
function AloneField({ open, hours, onChange, disabled }: { open: boolean; hours: number | undefined; onChange: (hours: number) => void; disabled: boolean }) {
  const id = useId();
  const [unlimited, setUnlimited] = useState(false);
  useEffect(() => {
    if (open && hours === undefined) void plan().then((view) => setUnlimited(view.includedSeconds === null), () => {});
  }, [open]);
  return (
    <Field label="Works alone for" htmlFor={id} hint="With nobody here, it then pauses and asks you before it goes on.">
      <Select
        id={id}
        label="Works alone for"
        value={String(hours ?? (unlimited ? 0 : ALONE_MS / HOUR_MS))}
        onChange={(value) => onChange(Number(value))}
        options={ALONE_HOURS.map((option) => ({ value: String(option), label: option ? `Up to ${option} compute hours` : "As long as it takes" }))}
        disabled={disabled}
      />
    </Field>
  );
}

/** This period's compute seconds of `bot`, or null until the plan is read or when it cannot be. */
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
