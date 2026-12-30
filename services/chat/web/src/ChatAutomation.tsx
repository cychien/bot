import type { Settings } from "../../src/config";
import { AutomationDialog, type OpenedAutomation } from "./AutomationDialog";
import { useBotSettings } from "./useBotSettings";

/** An automation opened from its card, over the chat. */
export function ChatAutomation({ bot, chat, seq, opened, offline, onOpenTab }: {
  bot: string;
  chat: string;
  seq: number | undefined;
  opened: OpenedAutomation & { info: Settings };
  offline: boolean;
  onOpenTab: (tab: string) => void;
}) {
  const { info, busy, apply } = useBotSettings(bot, seq, opened.info);
  return <AutomationDialog opened={opened} info={info ?? opened.info} offline={offline} busy={busy} apply={apply} chat={chat} onOpenTab={onOpenTab} />;
}
