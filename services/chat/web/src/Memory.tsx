import { Delete02Icon, MoreHorizontalIcon } from "@hugeicons/core-free-icons";
import { useId, useState } from "react";
import type { Change, Item, Settings } from "../../src/config";
import { MEMORY_TEXT_LIMIT, MEMORY_TITLE_LIMIT } from "../../src/wire";
import { Button, IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Dialog } from "./ui/dialog";
import { Field, Input, Textarea } from "./ui/field";
import { Menu, MenuItem } from "./ui/menu";
import { Group, List, Problem, ROW_PADDING } from "./ui/panel";

type Entry = Extract<Item, { kind: "memory" }>;
type Props = {
  info: Settings;
  offline: boolean;
  busy: boolean;
  problem: string | null;
  apply: (change: Change) => Promise<boolean>;
};

export function Memory({ info, offline, busy, problem, apply }: Props) {
  const id = useId();
  const [selected, setSelected] = useState<Entry | null>(null);
  const [draft, setDraft] = useState({ title: "", text: "", deleting: false });
  const [failed, setFailed] = useState(false);
  const recent = new Map(info.history.filter((v) => v.kind === "memory").reverse().map((v) => [v.key, v.id]));
  const entries = info.items.filter((i) => i.kind === "memory").sort((a, b) => (recent.get(b.key) ?? 0) - (recent.get(a.key) ?? 0));
  const original = selected?.body;
  const current = entries.find((entry) => entry.key === selected?.key)?.body;
  const stale = !!original && (original.title !== current?.title || original.text !== current?.text || original.recall !== current?.recall);
  const { deleting } = draft;
  const title = draft.title.trim();
  const text = draft.text.trim();
  const unchanged = title === original?.title && text === original?.text;
  const disabled = offline || busy || stale || (!deleting && (!title || !text || unchanged));

  function open(entry: Entry, mode: "edit" | "delete") {
    setFailed(false);
    setDraft({ ...entry.body, deleting: mode === "delete" });
    setSelected(entry);
  }

  async function submit() {
    if (!selected || disabled) return;
    const { key } = selected;
    setFailed(false);
    const saved = await apply(deleting
      ? { op: "remove", kind: "memory", key }
      : { op: "put", item: { kind: "memory", key, body: { ...selected.body, title, text } } });
    if (saved) setSelected(null);
    else setFailed(true);
  }

  return (
    <Group title="Saved memories" compact>
      {entries.length === 0 ? (
        <p className="m-0 text-13 leading-5 text-ink-2">Ask this bot to remember a preference. It’ll be available in new chats, even if you switch agents.</p>
      ) : (
        <List>
          {entries.map((entry) => (
            <article key={entry.key} className="relative">
              <button
                type="button"
                aria-label={`Edit ${entry.body.title}`}
                aria-haspopup="dialog"
                disabled={offline || busy}
                onClick={() => open(entry, "edit")}
                className={cx(ROW_PADDING, "m-0 block w-full border-0 bg-transparent text-left [overflow-wrap:anywhere] outline-none enabled:hover:bg-canvas focus-visible:bg-canvas")}
              >
                <span className="block pr-7 text-14 leading-5 font-medium pointer-coarse:pr-8">{entry.body.title}</span>
                <span className="mt-1 line-clamp-3 text-13 leading-[1.55] whitespace-pre-wrap text-ink-2">{entry.body.text}</span>
              </button>
              <Menu align="end" width={148} trigger={
                <IconButton size="sm" icon={MoreHorizontalIcon} label={`Options for ${entry.body.title}`} disabled={offline || busy} className="absolute top-1.5 right-2 data-[popup-open]:bg-subtle pointer-coarse:top-0.5 pointer-coarse:right-1 pointer-coarse:size-8" />
              }>
                <MenuItem icon={Delete02Icon} tone="danger" onSelect={() => open(entry, "delete")}>Delete</MenuItem>
              </Menu>
            </article>
          ))}
        </List>
      )}
      {entries.length > 0 && <p className="mt-2 mb-0 text-12 leading-4 text-ink-3">Only this bot uses these memories, across all its chats and agents.</p>}
      <Dialog
        open={!!selected}
        onOpenChange={(next) => !next && !busy && setSelected(null)}
        title={deleting ? "Delete memory?" : "Edit memory"}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setSelected(null)}>Cancel</Button>
            <Button variant={deleting ? "danger" : "primary"} type="submit" form={id} loading={busy} disabled={disabled}>
              {deleting ? "Delete" : "Save"}
            </Button>
          </>
        }
      >
        <form id={id} className="grid min-w-0 gap-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          {deleting ? (
            <p className="m-0 text-14 text-ink-2 [overflow-wrap:anywhere]">This bot will stop using “{draft.title}” as a saved memory. Past messages will stay in the chat.</p>
          ) : (
            <>
              <Field label="Title" htmlFor={`${id}-title`}>
                <Input id={`${id}-title`} required maxLength={MEMORY_TITLE_LIMIT} value={draft.title} disabled={busy} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
              </Field>
              <Field label="Memory" htmlFor={`${id}-text`}>
                <Textarea id={`${id}-text`} rows={5} required maxLength={MEMORY_TEXT_LIMIT} value={draft.text} disabled={busy} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
              </Field>
            </>
          )}
          {stale ? <Problem>This memory changed. Close this window to see the latest version.</Problem>
            : failed && problem ? <Problem>{problem}</Problem> : null}
        </form>
      </Dialog>
    </Group>
  );
}
