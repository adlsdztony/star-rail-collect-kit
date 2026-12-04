import { spawn } from "node:child_process";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lockCamera, moveCamera, withDevTools } from "./headless_camera.mjs";

const gameUrl = "https://sr.mihoyo.com/cloud/#/";
const stateDir = resolve(process.env.STAR_RAIL_STATE_DIR ||
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "star-rail-collect-kit"));
const profile = join(stateDir, "profile");

const help = `Usage: ./scripts/cloud-game <command>
  start | status | stop
  shot [path]
  click <x> <y> [left|middle|right] [hold-ms]
  drag <from-x> <from-y> <to-x> <to-y> [duration-ms]
  scroll <x> <y> <delta-y>
  key <key[+key...]> [hold-ms]
  lock
  turn <dx> [dy]`;

async function browserEndpoint() {
  try {
    const [port, socketPath] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split(/\r?\n/);
    if (!/^\d{1,5}$/.test(port) || !/^\/devtools\/browser\/[a-f0-9-]+$/i.test(socketPath)) return null;
    const address = `127.0.0.1:${port}`;
    const response = await fetch(`http://${address}/json/version`, { signal: AbortSignal.timeout(750) });
    if (!response.ok) return null;
    const { webSocketDebuggerUrl } = await response.json();
    if (new URL(webSocketDebuggerUrl).pathname !== socketPath) return null;
    return { address, socket: `ws://${address}${socketPath}` };
  } catch {
    return null;
  }
}

async function startBrowser() {
  if (await browserEndpoint()) return { running: true, stateDir };
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const logPath = join(stateDir, "chrome.log");
  const log = await open(logPath, "a", 0o600);
  let error;
  try {
    const child = spawn(process.env.STAR_RAIL_CHROME || "google-chrome", [
      "--headless", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
      "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
      `--user-data-dir=${profile}`, "--window-size=1280,800", gameUrl,
    ], { detached: true, stdio: ["ignore", log.fd, log.fd] });
    child.on("error", (reason) => { error = reason; });
    child.unref();
  } finally {
    await log.close();
  }
  for (let i = 0; i < 40 && !error; i++) {
    if (await browserEndpoint()) return { running: true, stateDir };
    await delay(250);
  }
  throw new Error(error?.message ?? `Chrome did not start. See ${logPath}.`);
}

async function gameSocket(browser) {
  const response = await fetch(`http://${browser.address}/json/list`, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`DevTools returned HTTP ${response.status}.`);
  const tabs = (await response.json()).filter((tab) =>
    tab.type === "page" && /^https:\/\/sr\.mihoyo\.com\/cloud(?:[/?#]|$)/.test(tab.url));
  if (tabs.length !== 1 || !/^[a-f0-9]+$/i.test(tabs[0].id)) {
    throw new Error("Expected one Cloud Star Rail tab in the dedicated browser.");
  }
  return `ws://${browser.address}/devtools/page/${tabs[0].id}`;
}

function number(text, label, min = -100000, max = 100000) {
  const value = Number(text);
  if (text === undefined || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function keyInfo(key) {
  const lower = key.toLowerCase();
  const specialKeys = {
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

async function holdKeys(send, chord, duration) {
  const keys = chord.split("+").map(keyInfo);
  const pressed = [];
  let modifiers = 0;
  try {
    for (const [key, code, windowsVirtualKeyCode, flag = 0] of keys) {
      modifiers |= flag;
      const params = { key: modifiers & 8 && /^[a-z]$/.test(key) ? key.toUpperCase() : key, code, windowsVirtualKeyCode };
      pressed.push({ params, flag });
      await send("Input.dispatchKeyEvent", { ...params, type: "rawKeyDown", modifiers });
    }
    await delay(duration);
  } finally {
    for (const { params, flag } of pressed.reverse()) {
      modifiers &= ~flag;
      await send("Input.dispatchKeyEvent", { ...params, type: "keyUp", modifiers }).catch(() => {});
    }
  }
}

async function mouseGesture(send, start, end, button, duration) {
  const buttons = { left: 1, right: 2, middle: 4 }[button];
  const dispatch = (type, point, mask) => send("Input.dispatchMouseEvent", {
    type, ...point, button: type === "mouseMoved" ? "none" : button, buttons: mask, clickCount: 1,
  });
  let position = start;
  try {
    await dispatch("mousePressed", start, buttons);
    if (end) {
      const steps = Math.max(1, Math.ceil(duration / 20));
      for (let i = 1; i <= steps; i++) {
        await delay(duration / steps);
        position = {
          x: Math.round(start.x + (end.x - start.x) * i / steps),
          y: Math.round(start.y + (end.y - start.y) * i / steps),
        };
        await dispatch("mouseMoved", position, buttons);
      }
    } else {
      await delay(duration);
    }
  } finally {
    await dispatch("mouseReleased", position, 0);
  }
}

async function gameCommand(command, args, send, evaluate) {
  const point = (x, y) => ({ x: number(x, "x", 0), y: number(y, "y", 0) });
  switch (command) {
    case "status":
      return evaluate(`(() => {
        const layer = document.querySelector('.game-player__event-layer');
        const video = document.querySelector('.game-player__video');
        const disconnected = document.body.innerText.includes('连接中断');
        return { running: true, title: document.title, active: !document.hidden && document.hasFocus(),
          player: !!layer, disconnected, pointerCaptured: !!layer && document.pointerLockElement === layer,
          video: video?.videoWidth ? [video.videoWidth, video.videoHeight] : null };
      })()`);
    case "shot": {
      const output = resolve(args[0] || join(stateDir, "screen.png"));
      const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
      await writeFile(output, Buffer.from(data, "base64"), { mode: 0o600 });
      return output;
    }
    case "lock":
      return lockCamera(send, evaluate);
    case "turn":
      return moveCamera(evaluate, number(args[0], "dx", -14400, 14400), number(args[1] ?? "0", "dy", -14400, 14400));
    case "key":
      return holdKeys(send, args[0], number(args[1] ?? "85", "hold-ms", 0, 30000));
    case "click": {
      const [x, y, button = "left", duration = "0"] = args;
      if (!["left", "middle", "right"].includes(button)) throw new Error("Use left, middle or right.");
      return mouseGesture(send, point(x, y), null, button, number(duration, "hold-ms", 0, 30000));
    }
    case "drag":
      return mouseGesture(send, point(args[0], args[1]), point(args[2], args[3]), "left", number(args[4] ?? "300", "duration-ms", 1, 5000));
    case "scroll":
      return send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point(args[0], args[1]), deltaX: 0, deltaY: number(args[2], "delta-y") });
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ["help", "--help", "-h"].includes(command)) return console.log(help);
  const counts = { start: [0, 0], stop: [0, 0], status: [0, 0], shot: [0, 1], lock: [0, 0],
    turn: [1, 2], key: [1, 2], click: [2, 4], drag: [4, 5], scroll: [3, 3] };
  const range = Object.hasOwn(counts, command) && counts[command];
  if (!range || args.length < range[0] || args.length > range[1]) throw new Error(help);
  if (command === "start") return console.log(JSON.stringify(await startBrowser()));

  const browser = await browserEndpoint();
  if (!browser) {
    if (command === "status" || command === "stop") return console.log('{"running":false}');
    throw new Error("The dedicated browser is stopped. Run start first.");
  }
  if (command === "stop") {
    await withDevTools(browser.socket, (send) => send("Browser.close")).catch(() => {});
    for (let i = 0; i < 20; i++) {
      if (!(await browserEndpoint())) return console.log('{"running":false}');
      await delay(100);
    }
    throw new Error("Chrome is still running.");
  }

  const result = await withDevTools(await gameSocket(browser),
    (send, evaluate) => gameCommand(command, args, send, evaluate));
  if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
