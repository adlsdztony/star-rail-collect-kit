import { setTimeout as delay } from "node:timers/promises";

// Runs in the cloud game's document. Send only motion to its input layer.
export function rotateCameraInPage(dx, dy = 0) {
  if (!Number.isSafeInteger(dx) || !Number.isSafeInteger(dy)) {
    throw new TypeError("Mouse deltas must be integers.");
  }

  const layer = document.querySelector(".game-player__event-layer");
  if (!layer) throw new Error("Cloud game input layer is unavailable. Start the game first.");

  const { left, top, width, height } = layer.getBoundingClientRect();
  if (width <= 0 || height <= 0) throw new Error("Cloud game input layer has no area.");

  const pointerCaptured = document.pointerLockElement === layer;
  if (pointerCaptured && (dx !== 0 || dy !== 0)) {
    layer.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true,
      clientX: Math.round(left + width / 2),
      clientY: Math.round(top + height / 2),
      movementX: dx,
      movementY: dy,
      buttons: 0,
    }));
  }
  return { dx, dy, hidden: document.hidden, pointerCaptured };
}

// Runs in the active game document. The test button gives the browser a user
// gesture for pointer lock without forwarding a mouse press to the game.
function prepareCameraLock() {
  const layer = document.querySelector(".game-player__event-layer");
  if (!layer || document.hidden || !document.hasFocus()) {
    throw new Error("Select the game tab in its browser and enter the game first.");
  }
  if (document.pointerLockElement === layer) return null;
  document.getElementById("star-rail-camera-capture")?.remove();

  const request = Element.prototype.requestPointerLock;
  if (request.name !== "requestPointerLockWithFallback") {
    Element.prototype.requestPointerLock = async function requestPointerLockWithFallback(options) {
      try {
        return await request.call(this, options);
      } catch (error) {
        if (!options?.unadjustedMovement || error.name !== "NotSupportedError") throw error;
        return request.call(this, { ...options, unadjustedMovement: false });
      }
    };
  }

  const button = document.createElement("button");
  button.id = "star-rail-camera-capture";
  button.textContent = "Capture mouse for camera control";
  button.dataset.capture = "pending";
  Object.assign(button.style, {
    position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)",
    zIndex: "2147483647", pointerEvents: "auto",
  });
  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup"]) {
    button.addEventListener(type, (event) => event.stopPropagation());
  }
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    try {
      await layer.requestPointerLock({ unadjustedMovement: true });
      button.dataset.capture = document.pointerLockElement === layer ? "locked" : "Pointer lock was lost.";
    } catch (error) {
      button.dataset.capture = `${error.name}: ${error.message}`;
    }
  }, { once: true });

  layer.append(button);
  const { left, top, width, height } = button.getBoundingClientRect();
  const x = Math.round(left + width / 2);
  const y = Math.round(top + height / 2);
  if (document.elementFromPoint(x, y) !== button) {
    button.remove();
    throw new Error("The camera capture control is covered. Return to the exploration screen.");
  }
  return { x, y };
}

export async function connectDevTools(socketUrl) {
  const socket = new WebSocket(socketUrl);
  try {
    await new Promise((resolve, reject) => {
      const timeout = AbortSignal.timeout(5000);
      timeout.addEventListener("abort", () => reject(new Error("DevTools connection timed out.")), { once: true });
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("Could not connect to the DevTools tab.")), { once: true });
    });

    let nextId = 0;
    const send = async (method, params = {}) => {
      const id = ++nextId;
      const listeners = new AbortController();
      const { signal } = listeners;
      try {
        return await new Promise((resolve, reject) => {
          AbortSignal.timeout(5000).addEventListener("abort", () => reject(new Error(`${method} timed out.`)), { signal });
          socket.addEventListener("close", () => reject(new Error("DevTools closed the connection.")), { signal });
          socket.addEventListener("message", ({ data }) => {
            const reply = JSON.parse(data);
            if (reply.id !== id) return;
            if (reply.error) reject(new Error(reply.error.message));
            else resolve(reply.result);
          }, { signal });
          socket.send(JSON.stringify({ id, method, params }));
        });
      } finally {
        listeners.abort();
      }
    };

    const evaluate = async (expression) => {
      const reply = await send("Runtime.evaluate", { expression, returnByValue: true });
      if (reply.exceptionDetails) {
        throw new Error(reply.exceptionDetails.exception?.description ?? "Cloud game input failed.");
      }
      return reply.result.value;
    };

    return { send, evaluate, socket };
  } catch (error) {
    socket.close();
    throw error;
  }
}

export async function withDevTools(socketUrl, run) {
  const { send, evaluate, socket } = await connectDevTools(socketUrl);
  try {
    return await run(send, evaluate);
  } finally {
    socket.close();
  }
}

export async function lockCamera(send, evaluate) {
  await send("Page.bringToFront");
  const point = await evaluate(`(${prepareCameraLock})()`);
  if (!point) return { pointerCaptured: true };

  const button = "document.getElementById('star-rail-camera-capture')";
  try {
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1,
    });
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1,
    });
    for (let attempt = 0; attempt < 20; attempt++) {
      const status = await evaluate(`${button}?.dataset.capture`);
      if (status === "locked") return { pointerCaptured: true };
      if (status !== "pending") throw new Error(status ?? "Camera capture control was removed.");
      await delay(75);
    }
    throw new Error("Browser pointer lock did not finish.");
  } finally {
    await evaluate(`${button}?.remove()`).catch(() => {});
  }
}

export async function moveCamera(evaluate, dx, dy, signal) {
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 320));
  let previousX = 0;
  let previousY = 0;
  let result;
  for (let step = 1; step <= steps; step++) {
    const x = Math.round(dx * step / steps);
    const y = Math.round(dy * step / steps);
    const delta = JSON.stringify([x - previousX, y - previousY]);
    result = await evaluate(`(${rotateCameraInPage})(...${delta})`);
    if (!result.pointerCaptured) {
      if (dx === 0 && dy === 0) return result;
      throw new Error(`Pointer lock unavailable after moving (${previousX}, ${previousY}). Run lock in exploration.`);
    }
    previousX = x;
    previousY = y;
    if (step < steps) await delay(85, undefined, { signal });
  }
  return { dx: previousX, dy: previousY, hidden: result.hidden, pointerCaptured: result.pointerCaptured };
}
