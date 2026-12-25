import { describe, expect, it } from "vitest";
import { AVATAR_LIMIT } from "../../src/clientwire";
import { encodePicture } from "../src/image";

/** A canvas whose browser writes `sizes` types only, and answers any other with a PNG, as browsers do. */
function browser(sizes: Record<string, (quality: number) => number>) {
  const painted: string[] = [];
  const context = { globalCompositeOperation: "source-over" as GlobalCompositeOperation, fillStyle: "", fillRect: () => void painted.push(`${context.globalCompositeOperation} ${context.fillStyle}`) };
  const toDataURL = (type = "image/png", quality = 1) => {
    const written = sizes[type] ? type : "image/png";
    return `data:${written};base64,`.padEnd(sizes[written]!(quality), "A");
  };
  return { painted, encode: () => encodePicture({ width: 256, height: 256, toDataURL }, context) };
}

describe("a bot's picture", () => {
  const photo = () => 170_000;

  it("is a WebP where the browser writes one", () => {
    const { encode, painted } = browser({ "image/webp": () => 17_000, "image/png": photo, "image/jpeg": () => 20_000 });
    expect(encode()).toMatch(/^data:image\/webp;/);
    expect(painted).toEqual([]);
  });

  it("is a JPEG on white where the browser writes a photo only as a PNG over the limit", () => {
    const { encode, painted } = browser({ "image/png": photo, "image/jpeg": () => 20_000 });
    const picture = encode();
    expect(picture).toMatch(/^data:image\/jpeg;/);
    expect(picture.length).toBeLessThanOrEqual(AVATAR_LIMIT);
    expect(painted).toEqual(["destination-over #fff"]);
  });

  it("stays a PNG, with its transparency, when that is small enough", () => {
    const { encode, painted } = browser({ "image/png": () => 9_000, "image/jpeg": () => 8_000 });
    expect(encode()).toMatch(/^data:image\/png;/);
    expect(painted).toEqual([]);
  });

  it("drops quality before it refuses, and says so when nothing fits", () => {
    expect(browser({ "image/png": photo, "image/jpeg": (quality) => (quality > 0.8 ? AVATAR_LIMIT + 1 : AVATAR_LIMIT) }).encode()).toHaveLength(AVATAR_LIMIT);
    expect(() => browser({ "image/png": photo, "image/jpeg": photo }).encode()).toThrow("too much detail");
  });
});
