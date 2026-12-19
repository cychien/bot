import { Cancel01Icon, Delete02Icon } from "@hugeicons/core-free-icons";
import { type ReactElement, type ReactNode, useState } from "react";
import type { TabView } from "../../src/clientwire";
import { tabName } from "./SessionMark";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Menu, MenuItem, MenuSeparator } from "./ui/menu";

interface Props {
  tab: TabView;
  trigger: ReactElement;
  children?: ReactNode;
  disabled: boolean;
  onClose?: (tab: TabView) => void;
  onDelete: (tab: TabView) => void;
}

export function SessionMenu({ tab, trigger, children, disabled, onClose, onDelete }: Props) {
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <Menu align="end" width={210} trigger={trigger}>
        {children}
        {children && <MenuSeparator />}
        {onClose && <MenuItem icon={Cancel01Icon} onSelect={() => onClose(tab)}>Close session</MenuItem>}
        <MenuItem icon={Delete02Icon} tone="danger" disabled={disabled} onSelect={() => setDeleting(true)}>Delete session</MenuItem>
      </Menu>
      <Dialog
        open={deleting}
        onOpenChange={setDeleting}
        title="Delete session?"
        description={<span className="mt-2 block [overflow-wrap:anywhere]">This will stop any running work and delete “{tabName(tab)}” and its messages on all devices. This cannot be undone.</span>}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(false)}>Cancel</Button>
            <Button
              variant="danger"
              disabled={disabled}
              onClick={() => {
                setDeleting(false);
                onDelete(tab);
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
