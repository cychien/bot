import {
  ArrowLeft01Icon,
  Clock01Icon,
  Delete02Icon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  PlusSignIcon,
  PuzzleIcon,
  SparklesIcon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useId, useState } from "react";
import { BOT_NAME_LIMIT, type BotView, type TabView } from "../../src/clientwire";
import type { Change, Settings, Version } from "../../src/config";
import { HARNESSES, HARNESS_NAMES, type HarnessId } from "../../src/wire";
import { ApiError, botInfo, changeInfo, plan } from "./api";
import { Automations } from "./Automations";
import { ApiConnections } from "./ConnectorAccess";
import { sectionCounts } from "./counts";
import { GitHub } from "./GitHub";
import { Google } from "./Google";
import { change as changeWords, latestVersions } from "./history";
import { ModelSignIns } from "./ModelSignIns";
import { hours } from "./Plan";
import { Skills } from "./Skills";
import { Slack } from "./Slack";
import type { Mark } from "./store";
import { AvatarPicker, BotFace } from "./ui/avatar";
import { Button } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Field, Input, Textarea } from "./ui/field";
import { Icon, type IconData } from "./ui/icon";
import { FlyLogo, HarnessLogo } from "./ui/logos";
import { Menu, MenuItem, MenuSeparator } from "./ui/menu";
import { Group, Hint, Problem } from "./ui/panel";
import { Spinner } from "./ui/spinner";

type Section = "about" | "automations" | "connections" | "skills";
const SECTIONS: readonly Section[] = ["about", "automations", "connections", "skills"];
/** The query a link into the panel names its section with, such as a connector's redirect back from its consent. */
const SECTION_QUERY = "section";

function linkedSection(): Section {
  const named = new URLSearchParams(location.search).get(SECTION_QUERY);
  return SECTIONS.find((s) => s === named) ?? "about";
}

const PROVIDERS: Record<string, { name: string; logo: ReactNode }> = { sprites: { name: "Fly Sprites", logo: <FlyLogo size={14} /> } };

export interface BotPanelProps {
  bot: BotView;
  /** Moves whenever the bot's settings change, so they are read again. */
  seq: number | undefined;
  /** The bot's open tabs, each with its mark. */
  sessions: { tab: TabView; mark: Mark }[];
  offline: boolean;
  /** Beside the chat; otherwise it is the whole screen and leads back to the chat. */
  wide: boolean;
  onBack: () => void;
  onOpenTab: (tab: string) => void;
  onCloseTab: (tab: TabView) => void;
  onHarness: (harness: HarnessId) => void;
  /** A new picture as a data URL, or null to remove it. */
  onAvatar: (image: string | null) => void;
  onDelete: () => void;
}

/** A bot's info beside its chat: who it is and what it did, its automations, its connections, and its skills. */
export function BotPanel(props: BotPanelProps) {
  const { bot, seq, offline } = props;
  const [section, setSection] = useState(linkedSection);
  const [info, setInfo] = useState<Settings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const query = new URLSearchParams(location.search);
    if (!query.has(SECTION_QUERY)) return;
    query.delete(SECTION_QUERY);
    history.replaceState(history.state, "", `${location.pathname}${query.size ? `?${query}` : ""}`);
  }, []);

  useEffect(() => {
    let live = true;
    botInfo(bot.id).then(
      (next) => live && setInfo(next),
      (error: Error) => live && setProblem(error.message),
    );
    return () => {
      live = false;
    };
  }, [bot.id, seq]);

  async function apply(change: Change): Promise<boolean> {
    return applyAll([change]);
  }

  /** Each change in turn, each on the revision the one before made. */
  async function applyAll(changes: Change[]): Promise<boolean> {
    if (!info) return false;
    setBusy(true);
    setProblem(null);
    try {
      let next = info;
      for (const c of changes) next = await changeInfo(bot.id, next.rev, c);
      setInfo(next);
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
  ];

  return (
    <section aria-label={`About ${bot.name}`} className="flex h-full min-h-0 flex-col bg-white font-sans text-15 text-ink antialiased [color-scheme:light]">
      <nav role="tablist" aria-label="Bot info" className="flex h-12.25 shrink-0 items-end gap-0.5 overflow-x-auto border-0 border-b border-solid border-line px-3 pt-[env(safe-area-inset-top)] [scrollbar-width:none]">
        {!props.wide && (
          <button
            type="button"
            aria-label="Back to the chat"
            onClick={props.onBack}
            className="m-0 mr-1 grid size-7.5 shrink-0 cursor-pointer place-items-center self-center rounded-md border-0 bg-transparent p-0 text-ink-2 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus"
          >
            <Icon icon={ArrowLeft01Icon} size={18} />
          </button>
        )}
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={section === t.id}
            onClick={() => setSection(t.id)}
            className={cx(
              "-mb-px m-0 shrink-0 cursor-pointer border-0 border-b-2 border-solid bg-transparent px-2 pt-0 pb-3.25 font-sans text-13 leading-5 whitespace-nowrap outline-none focus-visible:text-ink",
              section === t.id ? "border-ink font-medium text-ink" : "border-transparent text-ink-3 hover:text-ink-2",
            )}
          >
            {t.label}
            {t.count ? <span className="ml-1 text-11 leading-none font-normal text-ink-3">{t.count}</span> : null}
          </button>
        ))}
      </nav>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-5 pb-[calc(--spacing(6)+env(safe-area-inset-bottom))]">
        {problem && <Problem>{problem}</Problem>}
        {info?.detail && <p className="m-0 mb-4 rounded-field bg-subtle px-3 py-2 text-13 text-ink-2">{info.detail}</p>}
        {!info ? (
          !problem && <p className="m-0 text-13 text-ink-3">Loading…</p>
        ) : section === "about" ? (
          <About {...props} info={info} busy={busy} applyAll={applyAll} />
        ) : section === "automations" ? (
          <Automations info={info} offline={offline} busy={busy} apply={apply} />
        ) : section === "connections" ? (
          <div>
            <ApiConnections info={info} offline={offline} onInfo={setInfo} />
            <GitHub bot={bot.id} info={info} offline={offline} onInfo={setInfo} />
            <Slack bot={bot.id} info={info} offline={offline} onInfo={setInfo} />
            <Google bot={bot.id} info={info} offline={offline} onInfo={setInfo} />
            <ModelSignIns bot={bot.id} offline={offline} />
          </div>
        ) : (
          <Skills info={info} offline={offline} busy={busy} apply={apply} />
        )}
      </div>
    </section>
  );
}

function About({ bot, sessions, offline, info, busy, applyAll, onOpenTab, onCloseTab, onHarness, onAvatar, onDelete }: BotPanelProps & { info: Settings; busy: boolean; applyAll: (changes: Change[]) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const awake = useAwakeSeconds(bot.id);
  const profile = info.items.find((i) => i.kind === "profile")?.body as { name: string; job: string } | undefined;
  const job = profile?.job ?? bot.job ?? "";
  const missing = bot.state === "ready" && !bot.harnesses.includes(bot.harness);
  const computer = PROVIDERS[bot.provider];

  return (
    <>
      <div className="flex items-center gap-3.5">
        <span aria-hidden="true" className="grid size-12 shrink-0 place-items-center rounded-[14px] border border-solid border-line bg-subtle text-18 font-semibold text-ink-2">
          <BotFace name={bot.name} image={bot.avatar} />
        </span>
        <h2 className="m-0 min-w-0 flex-1 truncate text-17 leading-[1.3] font-semibold tracking-[-0.01em]">{bot.name}</h2>
        <Menu align="end" trigger={<QuietIcon icon={MoreHorizontalIcon} label="More" />}>
          <MenuItem icon={PencilEdit02Icon} onSelect={() => setEditing(true)} disabled={offline || bot.state === "deleting"}>
            Edit bot
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon={Delete02Icon} tone="danger" onSelect={() => setDeleting(true)} disabled={bot.state === "deleting"}>
            Delete bot
          </MenuItem>
        </Menu>
      </div>
      <div className="mt-3.5 flex flex-wrap gap-1.5">
        <Menu
          trigger={
            <button type="button" aria-label={`Agent: ${HARNESS_NAMES[bot.harness]}`} disabled={offline} className={cx(CHIP, "m-0 cursor-pointer border-0 font-sans outline-none hover:bg-line focus-visible:shadow-focus disabled:cursor-default disabled:hover:bg-subtle")}>
              <HarnessLogo harness={bot.harness} size={13} />
              {HARNESS_NAMES[bot.harness]}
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
        {awake !== null && <span className={CHIP}>{hours(awake)}h awake this month</span>}
      </div>
      {missing ? (
        <Hint warn>Its computer does not have {HARNESS_NAMES[bot.harness]} yet. New conversations wait until it does.</Hint>
      ) : bot.state === "ready" && !info.synced ? (
        <Hint>The latest change reaches the bot by its next message.</Hint>
      ) : null}

      <Group title="Role" className="mt-6.5">
        <p className={cx("m-0 text-14 leading-[1.6] whitespace-pre-wrap [overflow-wrap:anywhere]", job.trim() ? "text-ink" : "text-ink-3")}>{job.trim() || "No role yet. Say what it is for in Edit bot."}</p>
      </Group>

      <Group title="Sessions" count={sessions.length} className="mt-6.5">
        <ul className="m-0 grid list-none p-0">
          {sessions.map(({ tab, mark }) => (
            <li key={tab.id} className="flex items-center gap-2.5 border-0 border-t border-solid border-line py-1.5 first:border-t-0 first:pt-0">
              <button
                type="button"
                onClick={() => onOpenTab(tab.id)}
                className="m-0 flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent px-0 py-1 text-left font-sans text-14 leading-[1.4] font-medium text-ink outline-none hover:text-ink-2 focus-visible:shadow-focus"
              >
                {mark === "running" ? <Spinner /> : mark === "question" ? <span aria-label="Asks you something" className="size-2 shrink-0 rounded-full bg-attn" /> : null}
                <span className="truncate">{tab.main ? "Main" : tab.title || "New tab"}</span>
              </button>
              {!tab.main && <QuietIcon icon={Delete02Icon} label="Close session" size={15} onClick={() => onCloseTab(tab)} disabled={offline} />}
            </li>
          ))}
        </ul>
      </Group>

      {(info.history.length > 0 || !!info.activity?.length) && (
        <Group title="Activity" className="mt-6.5">
          <Activity info={info} botName={bot.name} offline={offline} busy={busy} onUndo={(id) => void applyAll([{ op: "undo", id }])} />
        </Group>
      )}

      <EditBot
        open={editing}
        bot={bot}
        info={info}
        busy={busy}
        offline={offline}
        onClose={() => setEditing(false)}
        onSave={async (changes, picture) => {
          if (picture) onAvatar(picture.image);
          if (changes.length === 0 || (await applyAll(changes))) setEditing(false);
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
              variant="primary"
              className="bg-bad! hover:bg-bad/90!"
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

const CHIP = "inline-flex h-6 items-center gap-1.5 rounded-full bg-subtle px-2.25 text-12 text-ink-2";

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
            <span className="min-w-0 flex-1 text-ink-3">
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
  if (v.kind === "skill") return v.added ? PlusSignIcon : SparklesIcon;
  return PencilEdit02Icon;
}

function when(at: number): string {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** The bot's name, picture, role, soul, and instructions, saved together. */
function EditBot({
  open,
  bot,
  info,
  busy,
  offline,
  onClose,
  onSave,
}: {
  open: boolean;
  bot: BotView;
  info: Settings;
  busy: boolean;
  offline: boolean;
  onClose: () => void;
  onSave: (changes: Change[], picture: { image: string | null } | null) => Promise<void>;
}) {
  const id = useId();
  const text = (kind: "soul" | "instructions") => (info.items.find((i) => i.kind === kind)?.body as { text: string } | undefined)?.text ?? "";
  const profile = info.items.find((i) => i.kind === "profile")?.body as { name: string; job: string } | undefined;
  const saved = { name: profile?.name ?? bot.name, job: profile?.job ?? bot.job ?? "", soul: text("soul"), instructions: text("instructions") };
  const [draft, setDraft] = useState(saved);
  const [picture, setPicture] = useState<{ image: string | null } | null>(null);
  const [pictureProblem, setPictureProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDraft(saved);
    setPicture(null);
    setPictureProblem(null);
  }, [open]);

  function changes(): Change[] {
    const out: Change[] = [];
    const name = draft.name.trim();
    if (name !== saved.name || draft.job !== saved.job) out.push({ op: "put", item: { kind: "profile", key: "", body: { name, job: draft.job } } });
    for (const kind of ["soul", "instructions"] as const) if (draft[kind] !== saved[kind]) out.push({ op: "put", item: { kind, key: "", body: { text: draft[kind] } } });
    return out;
  }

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
          <Button variant="primary" type="submit" form={`${id}-form`} loading={busy} disabled={offline || !draft.name.trim()}>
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
          void onSave(changes(), picture);
        }}
      >
        <div className="flex items-end gap-3.5">
          <AvatarPicker name={draft.name} image={picture ? picture.image : bot.avatar} onChange={(image) => setPicture({ image })} onProblem={setPictureProblem} />
          <Field label="Name" required htmlFor={`${id}-name`} className="flex-1">
            <Input id={`${id}-name`} required value={draft.name} maxLength={BOT_NAME_LIMIT} autoComplete="off" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
        </div>
        {pictureProblem && <p className="m-0 text-12 text-bad">{pictureProblem}</p>}
        <Field label="Role" htmlFor={`${id}-job`} hint="What it is for. It reads this before each conversation.">
          <Textarea id={`${id}-job`} rows={3} value={draft.job} onChange={(e) => setDraft({ ...draft, job: e.target.value })} />
        </Field>
        <Field label="Soul" htmlFor={`${id}-soul`} hint="How it speaks and behaves.">
          <Textarea id={`${id}-soul`} rows={3} value={draft.soul} onChange={(e) => setDraft({ ...draft, soul: e.target.value })} />
        </Field>
        <Field label="Instructions" htmlFor={`${id}-instructions`} hint="Rules it follows in every conversation.">
          <Textarea id={`${id}-instructions`} rows={4} value={draft.instructions} onChange={(e) => setDraft({ ...draft, instructions: e.target.value })} />
        </Field>
      </form>
    </Dialog>
  );
}

/** This month's awake seconds of `bot`, or null until the plan is read or when it cannot be. */
function useAwakeSeconds(bot: string): number | null {
  const [seconds, setSeconds] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    plan().then(
      (view) => live && setSeconds(view.byBot.find((b) => b.bot === bot)?.seconds ?? 0),
      () => live && setSeconds(null),
    );
    return () => {
      live = false;
    };
  }, [bot]);
  return seconds;
}

function QuietIcon({ icon, label, size = 18, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconData; label: string; size?: number }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="m-0 grid size-7 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-ink-3 outline-none hover:bg-subtle hover:text-ink focus-visible:shadow-focus disabled:cursor-default disabled:opacity-45 data-[popup-open]:bg-subtle data-[popup-open]:text-ink"
      {...props}
    >
      <Icon icon={icon} size={size} />
    </button>
  );
}
