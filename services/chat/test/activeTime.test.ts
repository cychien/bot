import { expect, it } from "vitest";
import { activeTime } from "../web/src/activeTime";

it("shows the exact active time down to seconds", () => {
  expect([0, 10, 60, 61, 3602, 54000, 540061].map(activeTime)).toEqual(["0s", "10s", "1m", "1m 1s", "1h 2s", "15h", "150h 1m 1s"]);
});
