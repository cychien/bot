import { Component, createRef, type ReactNode } from "react";
import { move } from "./ui/motion";

/** How long the page takes to give a side panel's room back: the panel stays mounted that long. */
export const PANEL_CLOSE_MS = 220;
const PANEL_OPEN_MS = 280;

interface ShellProps {
  readonly className: string;
  /** What the page is about. The layout moves only while this stays, not when the owner goes elsewhere. */
  readonly view: string;
  readonly sidebar: boolean;
  /** What the panel at the right shows, if there is one. */
  readonly panel: string | null;
  readonly children: ReactNode;
}

/**
 * The app's columns. When a side panel opens or closes, the layout changes at once and each part glides from where it
 * was. `data-glide` names the parts: `left` and `center` say which point of one to follow as its width changes, `thread`
 * follows the left edge of the text inside, so the line being read stays continuous, and `from-left` and `from-right`
 * are the panels, which slide past that edge.
 */
export class Shell extends Component<ShellProps> {
  private readonly root = createRef<HTMLDivElement>();
  private gliding: (Animation | undefined)[] = [];

  private parts(): Map<HTMLElement, DOMRect> {
    return new Map([...this.root.current!.querySelectorAll<HTMLElement>("[data-glide]")].map((part) => {
      const followed = (part.dataset.glide === "thread" && part.querySelector(".thread")) || part;
      return [part, followed.getBoundingClientRect()];
    }));
  }

  override getSnapshotBeforeUpdate(previous: ShellProps): Map<HTMLElement, DOMRect> | null {
    const { view, sidebar, panel } = this.props;
    return previous.view === view && (previous.sidebar !== sidebar || previous.panel !== panel) ? this.parts() : null;
  }

  override componentDidUpdate(previous: ShellProps, _state: unknown, before: Map<HTMLElement, DOMRect> | null): void {
    if (!before) return;
    for (const glide of this.gliding) glide?.cancel();
    const opening = (this.props.sidebar && !previous.sidebar) || (this.props.panel !== null && previous.panel === null);
    this.gliding = [...this.parts()].map(([part, now]) => {
      const was = before.get(part);
      const edge = part.dataset.glide === "from-left" ? -now.width : part.dataset.glide === "from-right" ? now.width : null;
      const from = !was ? edge ?? 0 : was.left - now.left + (part.dataset.glide === "center" ? (was.width - now.width) / 2 : 0);
      const to = part.hasAttribute("data-leaving") ? edge ?? 0 : 0;
      if (Math.abs(from - to) < 1) return;
      return move(part, [{ translate: `${from}px 0` }, { translate: `${to}px 0` }], opening ? PANEL_OPEN_MS : PANEL_CLOSE_MS, { curve: "sheet", fill: to ? "forwards" : "none" });
    });
  }

  override render() {
    return (
      <div ref={this.root} className={this.props.className}>
        <div data-glide="left" className="paper" aria-hidden="true" />
        {this.props.children}
      </div>
    );
  }
}
