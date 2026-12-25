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
    front.show(A, true);
    expect(last()).toEqual({ t: "focus", ...A, here: true, opened: true });
    front.show(B, true);
    expect(last()).toEqual({ t: "focus", ...B, here: true, opened: true });
    front.show({ ...B, tab: "second" }, true);
    expect(last()).toEqual({ t: "focus", bot: "blog", tab: "second", here: true, opened: true });
    front.show(null, true);
    expect(last()).toEqual({ t: "focus", bot: null, tab: null, here: true });
    front.show({ ...B, tab: "second" }, true);
    expect(last()).toEqual({ t: "focus", bot: "blog", tab: "second", here: true, opened: true });
  });

  it("is told again unmarked after a reconnect, and marked when they return to a window that stayed visible", () => {
    const { front, last } = link();
    front.show(A, true);
    front.show(A, true);
    expect(last()).toEqual({ t: "focus", ...A, here: true });
    front.show(null, true);
    expect(last()).toEqual({ t: "focus", bot: null, tab: null, here: true });
    front.show(A, true);
    expect(last()).toEqual({ t: "focus", ...A, here: true, opened: true });
  });

  it("stays marked until the Desk hears it, unless they left meanwhile", () => {
    const { front, state, sent, last } = link();
    state.open = false;
    front.show(A, true);
    front.show(A, true);
    state.open = true;
    front.show(A, true);
    expect(sent).toEqual([{ t: "focus", ...A, here: true, opened: true }]);

    state.open = false;
    front.show(B, true);
    front.show(null, true);
    state.open = true;
    front.show(null, true);
    expect(last()).toEqual({ t: "focus", bot: null, tab: null, here: true });
  });

  it("says whether they use the page, whatever it shows", () => {
    const { front, last } = link();
    front.show(A, true);
    front.show(A, false);
    expect(last()).toEqual({ t: "focus", ...A, here: false });
    front.show(A, true);
    expect(last()).toEqual({ t: "focus", ...A, here: true });
    front.show(null, true);
    expect(last()).toEqual({ t: "focus", bot: null, tab: null, here: true });
  });
});
