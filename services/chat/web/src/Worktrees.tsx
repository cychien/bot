import { ArrowUpRight01Icon, Delete02Icon, GitBranchIcon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import type { WorktreeView } from "../../src/clientwire";
import { Button, ButtonAnchor, IconButton } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Icon } from "./ui/icon";
import { Expandable, Group, List, Row, RowIcon } from "./ui/panel";
import { deletionText, openPreview, worktreeState } from "./worktreeText";

const SHOWN = 3;

/** Above the composer: the branch this session makes its change on, and where anyone with the link can try it. */
export function WorktreeLine({ worktree }: { worktree: WorktreeView }) {
  const url = openPreview(worktree, Date.now());
  return (
    <div className="thread mx-auto mt-2 -mb-0.5 flex h-5 min-w-0 items-center gap-3 px-3.5 text-12 text-ink-3 pointer-coarse:text-13">
      <span title={`${worktree.repo} · ${worktree.name}`} className="flex min-w-0 items-center gap-1.5">
        <Icon icon={GitBranchIcon} size={14} label="Branch" />
        <span className="truncate">{worktree.name}</span>
      </span>
      {url && (
        <a href={url} target="_blank" rel="noreferrer" className="reach flex shrink-0 items-center gap-0.5 rounded-sm font-medium text-ink-2 no-underline outline-none [--reach:10px] hover:text-ink focus-visible:shadow-focus">
          Preview
          <Icon icon={ArrowUpRight01Icon} size={14} />
        </a>
      )}
    </div>
  );
}

/** In Bot info: every worktree on the bot's computer. */
export function Worktrees({ list, working, offline, onOpen, onDelete }: {
  list: readonly WorktreeView[];
  /** The sessions at work now, whose worktrees cannot be deleted. */
  working: ReadonlySet<string>;
  offline: boolean;
  onOpen: (tab: string) => void;
  onDelete: (id: string) => void;
}) {
  const [asked, setAsked] = useState<WorktreeView | null>(null);
  const [open, setOpen] = useState(false);
  const busy = (w: WorktreeView) => w.tab !== null && working.has(w.tab);

  return (
    <Group title="Worktrees" compact>
      <Expandable items={list} limit={SHOWN} label="worktrees">
        {(shown) => (
          <List>
            {shown.map((w) => {
              const url = openPreview(w, Date.now());
              return (
                <Row
                  key={w.id}
                  lead={<RowIcon kind="worktree" />}
                  title={w.name}
                  detail={`${worktreeState(w, busy(w), Date.now())} · ${w.repo}`}
                  onClick={w.tab === null ? undefined : () => onOpen(w.tab!)}
                  actions={
                    <>
                      {url && <ButtonAnchor variant="ghost" size="sm" href={url} target="_blank" rel="noreferrer" className="-ml-2 px-2">Preview</ButtonAnchor>}
                      <IconButton
                        icon={Delete02Icon}
                        size="sm"
                        className="not-hover:text-ink-3/60"
                        label={busy(w) ? `${w.name} is in use` : `Delete ${w.name}`}
                        disabled={offline || busy(w)}
                        onClick={() => {
                          setAsked(w);
                          setOpen(true);
                        }}
                      />
                    </>
                  }
                />
              );
            })}
          </List>
        )}
      </Expandable>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={`Delete ${asked?.name}?`}
        description={asked && deletionText(asked)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
            <Button
              variant="danger"
              onClick={() => {
                setOpen(false);
                onDelete(asked!.id);
              }}
            >
              Delete
            </Button>
          </>
        }
      />
    </Group>
  );
}
