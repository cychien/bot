import { type ComponentType, lazy, useState } from "react";

/** A part of the app that loads when it is first drawn, or before that with `ahead`, and then draws at once. */
export function part<P extends object>(load: () => Promise<ComponentType<P>>) {
  let loaded: ComponentType<P> | undefined;
  const ahead = async () => (loaded ??= await load());
  const Later = lazy(async () => ({ default: await ahead() }));
  function Part(props: P) {
    const [Shown] = useState(() => loaded ?? Later);
    return <Shown {...props} />;
  }
  return Object.assign(Part, { ahead });
}
