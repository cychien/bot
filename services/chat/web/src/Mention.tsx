import { createContext, useContext } from "react";
import type { BotMention, BotView } from "../../src/clientwire";
import { seedOf } from "./botLook";
import { BotFace } from "./ui/avatar";

export const MentionBots = createContext<readonly BotView[]>([]);
export const TurnMentions = createContext<readonly BotMention[] | undefined>(undefined);

export function Mention({ tag, variant }: {
  tag: Omit<BotMention, "start">;
  variant?: "editing" | "status";
}) {
  const bot = useContext(MentionBots).find(b => b.id === tag.bot && b.avatarSeed === tag.seed);
  const face = <BotFace seed={bot ? seedOf(bot) : tag.seed} image={bot?.avatar ?? null} />;
  if (variant === "editing") {
    return (
      <>
        <span className="relative text-transparent">@<span className="absolute top-1/2 -left-[0.08em] size-[0.94em] -translate-y-1/2 rounded-[0.24em]">{face}</span></span>
        {tag.name}
      </>
    );
  }
  const status = variant === "status";
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 align-bottom">
      <span className="size-5 shrink-0 rounded-[5px]">{face}</span>
      <span className={status ? "truncate" : "min-w-0"}>{!status && <span className="sr-only">@</span>}{tag.name}</span>
    </span>
  );
}
