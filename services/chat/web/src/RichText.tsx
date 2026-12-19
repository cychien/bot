import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

export default function RichText({ children, card = false }: { children: string; card?: boolean }) {
  return <Markdown remarkPlugins={[remarkGfm]} disallowedElements={card ? ["img"] : undefined} unwrapDisallowed={card}>{children}</Markdown>;
}
