import { setTimeout as delay } from "node:timers/promises";

function keyInfo(key) {
  const lower = key.toLowerCase();
  const specialKeys = {
    f13: ["F13", "F13", 124],
    escape: ["Escape", "Escape", 27], space: [" ", "Space", 32],
    enter: ["Enter", "Enter", 13], tab: ["Tab", "Tab", 9],
    up: ["ArrowUp", "ArrowUp", 38], down: ["ArrowDown", "ArrowDown", 40],
    left: ["ArrowLeft", "ArrowLeft", 37], right: ["ArrowRight", "ArrowRight", 39],
    shift: ["Shift", "ShiftLeft", 16, 8], alt: ["Alt", "AltLeft", 18, 1],
    ctrl: ["Control", "ControlLeft", 17, 2],
  };
  if (Object.hasOwn(specialKeys, lower)) return specialKeys[lower];
  if (/^[a-z]$/.test(lower)) return [lower, `Key${lower.toUpperCase()}`, lower.toUpperCase().charCodeAt(0)];
  if (/^\d$/.test(lower)) return [lower, `Digit${lower}`, lower.charCodeAt(0)];
  throw new Error(`Unsupported key ${key}.`);
}

// Compile the entire timeline before dispatch. Releases are scheduled independently
// of later key presses, so e.g. D can remain held across two separate jumps.
export function timeline(actions) {
  if (!Array.isArray(actions) || !actions.length || actions.length > 256) {
    throw new Error("Expected a JSON array of 1–256 actions.");
  }
  const events = [];
  for (const action of actions.toSorted((a, b) => a?.at - b?.at)) {
    const { at, key, hold, shot } = action ?? {};
    if (!Number.isInteger(at) || at < 0 || at > 30000) throw new Error("Invalid at (0–30000 ms).");
    if (shot === true || (typeof shot === "string" && shot.length && !shot.includes("\0"))) {
      if (Object.keys(action).length !== 2) throw new Error("Use {at, shot}.");
      events.push({ at, shot });
      continue;
    }
    if (typeof key !== "string" || Object.keys(action).some(k => !["at", "key", "hold"].includes(k))) {
      throw new Error("Use {at, key, hold} or {at, shot}.");
    }
    const duration = hold === undefined ? 85 : hold;
    if (!Number.isInteger(duration) || duration < 0 || at + duration > 30000) {
      throw new Error("Invalid hold or sequence longer than 30000 ms.");
    }
    const keys = key.split("+").map(keyInfo);
    for (const info of keys) events.push({ at, info, down: true });
    for (const info of keys.reverse()) events.push({ at: at + duration, info, down: false });
  }
  // Stable sort after sorting actions permits a release followed by another
  // press of the same key at the same instant, including zero-length taps.
  events.sort((a, b) => a.at - b.at);
  const held = new Set();
  for (const { info, down } of events) {
    if (!info) {
      if (held.size) throw new Error("Place screenshots outside key holds.");
    } else if (!down) held.delete(info[1]);
    else if (held.has(info[1])) throw new Error("Overlapping key: " + info[1]);
    else held.add(info[1]);
  }
  return events;
}

export async function play(events, send, capture, signal) {
  const held = new Map();
  const shots = [];
  let modifiers = 0;
  async function release(code) {
    const { params, flag } = held.get(code);
    modifiers &= ~flag;
    await send("Input.dispatchKeyEvent", { ...params, type: "keyUp", modifiers });
    held.delete(code);
  }
  const start = performance.now();
  try {
    for (const { at, info, down, shot } of events) {
      const remaining = at - (performance.now() - start);
      if (remaining > 0) await delay(remaining, undefined, { signal });
      signal?.throwIfAborted();
      if (shot) {
        shots.push(await capture(shot === true ? undefined : shot));
        continue;
      }
      const [key, code, windowsVirtualKeyCode, flag = 0] = info;
      if (!down) {
        await release(code);
        continue;
      }
      modifiers |= flag;
      const params = { key: modifiers & 8 && /^[a-z]$/.test(key) ? key.toUpperCase() : key, code, windowsVirtualKeyCode };
      held.set(code, { params, flag });
      await send("Input.dispatchKeyEvent", { ...params, type: "rawKeyDown", modifiers });
    }
    return { elapsedMs: Math.round(performance.now() - start), shots };
  } finally {
    for (const code of [...held.keys()].reverse()) await release(code).catch(() => {});
  }
}
