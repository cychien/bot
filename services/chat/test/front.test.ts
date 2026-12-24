import { describe, expect, it } from "vitest";
import type { ClientFrame } from "../src/clientwire";
import { Front } from "../web/src/front";

const A = { bot: "garden", tab: "garden" };
const B = { bot: "blog", tab: "blog" };

function link() {
  const sent: ClientFrame[] = [];
  const state = { open: true };
  const front = new Front((frame) => state.open && sent.push(frame) > 0);
  const last = () => sent.at(-1);
  return { front, state, sent, last };
}

describe("the conversation in front of a person", () => {
  it("is marked opened when they bring it there: the page's first, another tab, or the page shown again", () => {
    const { front, last } = link();
    front.show(A);
    expect(last()).toEqual({ t: "focus", ...A, opened: true });
    front.show(B);
    expect(last()).toEqual({ t: "focus", ...B, opened: true });
    front.show({ ...B, tab: "second" });
    expect(last()).toEqual({ t: "focus", bot: "blog", tab: "second", opened: true });
    front.show(null);
    expect(last()).toEqual({ t: "focus", bot: null, tab: null });
    front.show({ ...B, tab: "second" });
    expect(last()).toEqual({ t: "focus", bot: "blog", tab: "second", opened: true });
  });

  it("is told again unmarked after a reconnect, and marked when they return to a window that stayed visible", () => {
    const { front, last } = link();
    front.show(A);
    front.show(A);
    expect(last()).toEqual({ t: "focus", ...A });
    front.show(null);
    expect(last()).toEqual({ t: "focus", bot: null, tab: null });
    front.show(A);
    expect(last()).toEqual({ t: "focus", ...A, opened: true });
  });

  it("stays marked until the Desk hears it, unless they left meanwhile", () => {
    const { front, state, sent, last } = link();
    state.open = false;
    front.show(A);
    front.show(A);
    state.open = true;
    front.show(A);
    expect(sent).toEqual([{ t: "focus", ...A, opened: true }]);

    state.open = false;
    front.show(B);
    front.show(null);
    state.open = true;
    front.show(null);
    expect(last()).toEqual({ t: "focus", bot: null, tab: null });
  });
});
