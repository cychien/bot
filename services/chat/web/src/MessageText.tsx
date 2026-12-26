import { createContext, memo, Suspense } from "react";
import { part } from "./part";

/** The bot whose workspace the links in a message name files of. */
export const BotFiles = createContext<string | null>(null);

const PlainText = ({ children }: { children: string }) => <span className="whitespace-pre-wrap">{children}</span>;
const RichText = part(() => import("./RichText").then((m) => m.default, () => PlainText));
void RichText.ahead();

export const MessageText = memo(function MessageText({ children, growing }: { children: string; growing?: boolean }) {
  return (
    <Suspense fallback={<PlainText>{children}</PlainText>}>
      <RichText growing={growing}>{children}</RichText>
    </Suspense>
  );
});
