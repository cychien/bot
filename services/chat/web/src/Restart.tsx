import { Component, type ReactNode } from "react";
import { clear } from "./cache";
import { Button } from "./ui/button";

declare global {
  interface Window {
    startAgain: () => Promise<void>;
    retry: (most: number) => boolean;
  }
}

interface Condition {
  is: "well" | "restarting" | "failed";
}

/** What stands in for the app when it could not be drawn. It starts again by itself once, then leaves it to the owner. */
export class Restart extends Component<{ children: ReactNode }, Condition> {
  state: Condition = { is: "well" };

  static getDerivedStateFromError(): Condition {
    return { is: "restarting" };
  }

  componentDidCatch() {
    if (!window.retry(1)) this.setState({ is: "failed" });
  }

  render() {
    if (this.state.is === "well") return this.props.children;
    if (this.state.is === "restarting") return null;
    return (
      <div role="alert" className="fixed inset-0 flex flex-col items-center justify-center gap-4 p-6 text-center">
        <p className="text-15 text-ink-2">Bucky couldn’t open.</p>
        <Button onClick={() => void clear().then(window.startAgain)}>Reload</Button>
      </div>
    );
  }
}
