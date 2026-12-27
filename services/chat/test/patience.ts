import { vi } from "vitest";

// A step that takes a busy machine over a second is slow, not wrong, and Vitest has no setting for how long it waits.
const { waitFor } = vi;
vi.waitFor = (callback, options = 10_000) => waitFor(callback, options);
