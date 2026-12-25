import { afterEach, describe, expect, it, vi } from "vitest";
import { holdStill } from "../src/touch";

/** A child of the body, the page or a sheet over it, and what it is told of the keyboard. */
function layer() {
  const told: Record<string, string> = {};
  const tell = (name: string, value: string) => { told[name] = value; };
  const forget = (name: string) => { delete told[name]; };
  return { told, style: { setProperty: tell, removeProperty: forget }, setAttribute: tell, removeAttribute: forget };
}

/** As much of a phone as its keyboard needs: a page, how much of it shows, and what has the focus. */
function openPhone() {
  const page = { clientWidth: 440, clientHeight: 900 };
  const seen = Object.assign(new EventTarget(), { height: 900, scale: 1 });
  const nothing = { matches: () => false };
  const window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: true }), visualViewport: seen, scrollY: 0 });
  const document = Object.assign(new EventTarget(), { documentElement: page, activeElement: nothing as object, hasFocus: (): boolean => true });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  holdStill();
  return {
    type(within: object) {
      document.activeElement = { matches: () => true, closest: () => within, parentElement: null };
      document.dispatchEvent(new Event("focusin"));
    },
    leave() {
      document.activeElement = nothing;
      document.dispatchEvent(new Event("focusout"));
      return new Promise((resolve) => setTimeout(resolve));
    },
    show(height: number, of = page.clientHeight, width = page.clientWidth) {
      [seen.height, page.clientHeight, page.clientWidth] = [height, of, width];
      seen.dispatchEvent(new Event("resize"));
    },
    turnTo(app: "page" | "browser") {
      document.hasFocus = () => app === "page";
      window.dispatchEvent(new Event(app === "page" ? "focus" : "blur"));
    },
  };
}

describe("a phone's keyboard", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("gets its room from what holds the field, and gives it back before Safari says that it left", async () => {
    const phone = openPhone();
    const [page, sheet] = [layer(), layer()];
    phone.type(page);
    expect(page.told).toEqual({});
    phone.show(564);
    expect(page.told).toEqual({ "--keyboard": "336px", "data-keyboard": "" });
    phone.type(sheet);
    expect([page.told, sheet.told]).toEqual([{}, { "--keyboard": "336px", "data-keyboard": "" }]);
    await phone.leave();
    expect(sheet.told).toEqual({});
  });

  it("is gone once Safari's own bar has the focus, whatever field still has the page's", () => {
    const phone = openPhone();
    const page = layer();
    phone.type(page);
    phone.show(564);
    phone.turnTo("browser");
    expect(page.told).toEqual({});
    phone.turnTo("page");
    expect(page.told).toEqual({ "--keyboard": "336px", "data-keyboard": "" });
  });

  it("needs no room on Android, which makes the page shorter, and can leave a field that keeps the focus", () => {
    const phone = openPhone();
    const page = layer();
    phone.type(page);
    phone.show(564, 564);
    expect(page.told).toEqual({ "--keyboard": "0px", "data-keyboard": "" });
    phone.show(900, 900);
    expect(page.told).toEqual({});
  });

  it("is not what makes the page shorter when the phone turns on its side", () => {
    const phone = openPhone();
    const page = layer();
    phone.type(page);
    phone.show(440, 440, 900);
    expect(page.told).toEqual({});
  });
});
