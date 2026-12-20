import { spawn, spawnSync } from "node:child_process";
import { mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { play, timeline } from "./actions.mjs";
import { CommandQueue, KeepAlive, online, pageStatus } from "./session.mjs";
import { connectDevTools, lockCamera, moveCamera, withDevTools } from "./headless_camera.mjs";

const gameUrl = "https://sr.mihoyo.com/cloud/#/";
const stateDir = resolve(process.env.STAR_RAIL_STATE_DIR ||
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "star-rail-collect-kit"));
const profile = join(stateDir, "profile");

const help = `Usage: ./scripts/cloud-game <command>
  start | status | stop | service-stop
  task start | task stop
  sequence '[{"at":0,"key":"d","hold":700},{"at":900,"shot":true}]'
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

async function mouseGesture(send, start, end, button, duration, signal) {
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
        await delay(duration / steps, undefined, { signal });
        position = {
          x: Math.round(start.x + (end.x - start.x) * i / steps),
          y: Math.round(start.y + (end.y - start.y) * i / steps),
        };
        await dispatch("mouseMoved", position, buttons);
      }
    } else {
      await delay(duration, undefined, { signal });
    }
  } finally {
    await dispatch("mouseReleased", position, 0);
  }
}

async function gameCommand(command, args, client, cwd, signal) {
  const { evaluate } = client;
  async function send(method, params) {
    const value = await client.send(method, params);
    if (method.startsWith("Input.")) keepalive.input(performance.now());
    return value;
  }
  const point = (x, y) => ({ x: number(x, "x", 0), y: number(y, "y", 0) });
  async function capture(path) {
    const output = path ? resolve(cwd, path) : join(stateDir, "screen.png");
    const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
    await writeFile(output, Buffer.from(data, "base64"), { mode: 0o600 });
    return output;
  }
  switch (command) {
    case "shot": return capture(args[0]);
    case "sequence": return play(timeline(JSON.parse(args[0])), send, capture, signal);
    case "lock":
      return lockCamera(send, evaluate);
    case "turn": {
      const result = await moveCamera(evaluate, number(args[0], "dx", -14400, 14400), number(args[1] ?? "0", "dy", -14400, 14400), signal);
      if (result.dx || result.dy) keepalive.input(performance.now());
      return result;
    }
    case "key":
      await play(timeline([{ at: 0, key: args[0], hold: number(args[1] ?? "85", "hold-ms", 0, 30000) }]), send, capture, signal);
      return;
    case "click": {
      const [x, y, button = "left", duration = "0"] = args;
      if (!["left", "middle", "right"].includes(button)) throw new Error("Use left, middle or right.");
      return mouseGesture(send, point(x, y), null, button, number(duration, "hold-ms", 0, 30000), signal);
    }
    case "drag":
      return mouseGesture(send, point(args[0], args[1]), point(args[2], args[3]), "left", number(args[4] ?? "300", "duration-ms", 1, 5000), signal);
    case "scroll":
      return send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point(args[0], args[1]), deltaX: 0, deltaY: number(args[2], "delta-y") });
  }
}

const queue = new CommandQueue();
const keepalive = new KeepAlive();
let page;
let timer;

function disarm(reason) {
  clearTimeout(timer);
  keepalive.stop(reason);
}

function dropPage() {
  const previous = page;
  page = undefined;
  previous?.socket.close();
}

async function getPage() {
  if (page?.socket.readyState === WebSocket.OPEN) return page;
  const browser = await browserEndpoint();
  if (!browser) return null;
  const current = await connectDevTools(await gameSocket(browser));
  page = current;
  current.socket.addEventListener("close", () => {
    if (current !== page) return;
    page = undefined;
    disarm("cdp-closed");
    queue.cancel();
  }, { once: true });
  return current;
}

async function inspect(client) {
  const state = await client.evaluate(`(${pageStatus})()`);
  if (keepalive.active && !online(state)) {
    disarm("offline");
    queue.cancel();
  }
  return state;
}

function scheduleCheck() {
  clearTimeout(timer);
  if (!keepalive.active) return;
  // Wait behind any running gesture. Re-read the page and lease after the wait.
  timer = setTimeout(() => {
    queue.run(async signal => {
      keepalive.expire(performance.now());
      if (!keepalive.active) return;
      const client = page;
      const state = await inspect(client);
      await keepalive.check(performance.now(), state, client.send, signal);
    }).catch(error => {
      if (error.name !== "AbortError") disarm("monitor-error");
    }).finally(scheduleCheck);
  }, keepalive.nextCheck(performance.now()));
}

async function closeBrowser() {
  const browser = await browserEndpoint();
  if (!browser) return;
  await withDevTools(browser.socket, send => send("Browser.close")).catch(() => {});
  for (let i = 0; i < 20; i++) {
    if (!(await browserEndpoint())) return;
    await delay(100);
  }
  throw new Error("Chrome is still running.");
}

const counts = { start: [0, 0], stop: [0, 0], "service-stop": [0, 0], task: [1, 1],
  status: [0, 0], shot: [0, 1], lock: [0, 0], sequence: [1, 1], turn: [1, 2],
  key: [1, 2], click: [2, 4], drag: [4, 5], scroll: [3, 3] };

async function execute(cwd, command, args, signal) {
  if (command === "stop" || command === "service-stop") {
    dropPage();
    if (command === "stop") await closeBrowser();
    shutdown();
    return command === "stop" ? { running: false } : { service: false };
  }
  if (command === "task" && args[0] === "stop") return keepalive.status(performance.now());
  if (command === "start") return startBrowser();

  const client = await getPage();
  signal.throwIfAborted();
  if (!client && command !== "status") throw new Error("The dedicated browser is stopped. Run start first.");
  if (command === "status") {
    const state = client ? await inspect(client) : { running: false };
    return { ...state, servicePid: process.pid, keepalive: keepalive.status(performance.now()) };
  }
  if (command === "task" || command === "sequence" || keepalive.active && command !== "shot") {
    const state = await inspect(client);
    signal.throwIfAborted();
    if (!online(state)) throw new Error("Need an active game stream. Check status and shot.");
  }
  if (command === "task") {
    keepalive.expire(performance.now());
    if (!keepalive.active) {
      keepalive.start(performance.now());
      scheduleCheck();
    }
    return keepalive.status(performance.now());
  }

  return gameCommand(command, args, client, cwd, signal);
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  disarm("shutdown");
  queue.cancel();
  server.close();
  queue.tail.then(dropPage);
}

const server = createServer(async (req, res) => {
  try {
    if (closing) throw new Error("Service stopping.");
    if (req.method !== "POST" || req.url !== "/" || !(Number(req.headers["content-length"]) <= 262144)) {
      throw new Error("Invalid request.");
    }
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    if (closing || res.destroyed) throw new Error("Request cancelled.");
    const [cwd, command, ...args] = body.slice(0, -1).split("\0");
    const range = Object.hasOwn(counts, command) && counts[command];
    if (!range || args.length < range[0] || args.length > range[1] ||
        (command === "task" && !["start", "stop"].includes(args[0]))) throw new Error(help);
    if (command === "stop" || command === "service-stop" || command === "task" && args[0] === "stop") {
      disarm("stopped");
      queue.cancel();
    }
    const job = new AbortController();
    res.on("close", () => job.abort());
    const result = await queue.run(signal => execute(cwd, command, args, signal), job);
    res.end(result === undefined ? "" : (typeof result === "string" ? result : JSON.stringify(result)) + "\n");
  } catch (error) {
    res.writeHead(400).end(error.message + "\n");
  }
});

if (process.argv[2] === "--serve") {
  // The launcher holds an exclusive flock, so a leftover socket is stale.
  const path = join(stateDir, "control.sock");
  await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  server.listen(path);
} else if (!process.argv[2] || ["--help", "-h", "help"].includes(process.argv[2])) {
  console.log(help);
} else {
  const result = spawnSync(join(import.meta.dirname, "cloud-game"), process.argv.slice(2), { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}
