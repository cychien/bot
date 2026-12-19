import { lazy, Suspense } from "react";

const PlainText = ({ children }: { children: string }) => <span className="whitespace-pre-wrap">{children}</span>;
const RichText = lazy(() => import("./RichText").catch(() => ({ default: PlainText })));

export function MessageText({ children }: { children: string }) {
  return (
    <Suspense fallback={<PlainText>{children}</PlainText>}>
      <RichText>{children}</RichText>
    </Suspense>
  );
}
