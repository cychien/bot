// The phase, from services/phase.json, the one place it is written. Read when the Worker is built, so flipping it is
// an edit and a deploy. Anything but 2 is phase 1, the inert default.
import phaseSwitch from "../../phase.json";

export const PHASE: 1 | 2 = phaseSwitch.phase === 2 ? 2 : 1;
