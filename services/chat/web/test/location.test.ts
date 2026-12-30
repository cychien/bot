import { expect, it, vi } from "vitest";
import { approximateLocation } from "../../src/position";
import { locate } from "../src/location";

const coords = { latitude: 25.033964, longitude: 121.564468, accuracy: 35 };
const timestamp = Date.parse("2026-12-29T11:05:00+08:00");

it("requests one low-accuracy fix and keeps only a rounded point with uncertainty and observation time", async () => {
  const getCurrentPosition = vi.fn(success => success({ coords, timestamp }));
  const result = await locate({ getCurrentPosition } as unknown as Geolocation);
  expect(getCurrentPosition).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.any(Function), {
    enableHighAccuracy: false, maximumAge: 60_000, timeout: 12_000,
  });
  expect(result).toEqual({ point: { latitude: 25.034, longitude: 121.564, radius: 200, timestamp }, message: expect.stringMatching(/^Approximate location 25\.034, 121\.564 \(±200 m\) · .*2026.*GMT/) });
});

it("gives a text fallback when access is denied, unavailable, timed out or blocked", async () => {
  for (const code of [1, 2, 3, null]) {
    const getCurrentPosition = vi.fn((_, fail) => {
      if (code === null) throw new Error("blocked");
      fail({ code });
    });
    expect(await locate({ getCurrentPosition } as unknown as Geolocation)).toMatchObject({ error: expect.stringContaining("landmark") });
  }
});

it("never suggests sending an invalid position", () => {
  for (const invalid of [{ latitude: NaN }, { latitude: 91 }, { longitude: -181 }, { accuracy: -2 }]) {
    expect(approximateLocation({ coords: { ...coords, ...invalid }, timestamp })).toHaveProperty("error");
  }
  expect(approximateLocation({ coords, timestamp: NaN })).toHaveProperty("error");
});
