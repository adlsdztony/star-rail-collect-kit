import test from "node:test";
import assert from "node:assert/strict";
import { timeline, play } from "../scripts/actions.mjs";
import { CommandQueue, KeepAlive, pageStatus } from "../scripts/session.mjs";

const online = { active: true, player: true, video: [1920, 1080] };

test("out-of-order timeline: overlapping movement and jumps, then screenshot", async () => {
  const events = timeline([{ at: 15, shot: "finish.png" }, { at: 3, key: "space", hold: 3 },
    { at: 0, key: "d", hold: 12 }, { at: 7, key: "space", hold: 3 }]);
  assert.deepEqual(events.map(e => e.at), [0, 3, 6, 7, 10, 12, 15]);
  const sent = [];
  const result = await play(events, async (_, e) => sent.push([e.code, e.type]), path => path);
  assert.deepEqual(sent, [["KeyD", "rawKeyDown"], ["Space", "rawKeyDown"], ["Space", "keyUp"],
    ["Space", "rawKeyDown"], ["Space", "keyUp"], ["KeyD", "keyUp"]]);
  assert.deepEqual(result.shots, ["finish.png"]);
});

test("reject invalid or conflicting batches before input", () => {
  for (const batch of [[], [null], [{ at: -1, key: "w" }], [{ at: 0, key: "w", hold: 30001 }],
    [{ at: 0, key: "w" }, { at: 1, key: "W" }], [{ at: 0, key: "d+d" }],
    [{ at: 0, key: "w" }, { at: 10, shot: true }], [{ at: 0, key: "x", extra: true }],
    [{ at: 0, key: "w" }, { at: 10, key: "bad" }]]) assert.throws(() => timeline(batch));
  assert.doesNotThrow(() => timeline([{ at: 10, key: "a" }, { at: 0, key: "a", hold: 10 }]));
});

test("failed chord releases every pressed key in reverse order", async () => {
  const sent = [];
  await assert.rejects(play(timeline([{ at: 0, key: "shift+a" }]), async (_, e) => {
    sent.push([e.key, e.type, e.modifiers]);
    if (sent.length === 2) throw Error("lost reply");
  }), /lost reply/);
  assert.deepEqual(sent, [["Shift", "rawKeyDown", 8], ["A", "rawKeyDown", 8],
    ["A", "keyUp", 8], ["Shift", "keyUp", 0]]);
});

test("stop interrupts a hold, drains releases, drops pending commands and allows reuse", async () => {
  const queue = new CommandQueue();
  const sent = [];
  const started = Promise.withResolvers();
  const running = queue.run(signal => play(timeline([{ at: 0, key: "a", hold: 30000 }]), async (_, e) => {
    sent.push(e.type);
    started.resolve();
  }, null, signal));
  const pending = queue.run(() => sent.push("unexpected"));
  await started.promise;
  queue.cancel();
  const stopped = queue.run(() => sent.push("stopped"));
  await Promise.all([assert.rejects(running, { name: "AbortError" }),
    assert.rejects(pending, { name: "AbortError" }), stopped]);
  assert.deepEqual(sent, ["rawKeyDown", "keyUp", "stopped"]);
});

test("task-only F13 at 180s or warning, expires at 20 minutes even after pulses", async () => {
  const lease = new KeepAlive();
  const sent = [];
  const send = async (_, e) => sent.push([e.type, e.code, e.windowsVirtualKeyCode]);
  const warning = { ...online, idleWarning: true };
  await lease.check(0, warning, send);
  lease.start(0);
  assert.equal(lease.nextCheck(0), 15000);
  assert.equal(lease.nextCheck(179000), 1000);
  await lease.check(179999, online, send);
  assert.equal(sent.length, 0);
  await lease.check(180000, online, send);
  assert.deepEqual(sent, [["rawKeyDown", "F13", 124], ["keyUp", "F13", 124]]);
  await lease.check(195000, online, send);
  assert.equal(lease.count, 1);
  await lease.check(210000, warning, send);
  assert.equal(lease.count, 2);
  assert.equal(lease.status(1199999).remainingMs, 1);
  await lease.check(1200000, warning, send);
  assert.deepEqual(lease.status(1200000), { active: false, reason: "idle-limit", count: 2, remainingMs: 0 });
  assert.equal(sent.length, 4);
  lease.start(1201000);
  assert.equal(lease.status(1201000).remainingMs, 1200000);
  assert.equal(lease.count, 0);
});

test("foreground input renews an active lease only, disconnect disarms it", async () => {
  const lease = new KeepAlive();
  lease.start(0);
  lease.input(100000);
  assert.equal(lease.status(1200000).remainingMs, 100000);
  await lease.check(1200000, { ...online, disconnected: true, idleWarning: true }, assert.fail);
  assert.equal(lease.reason, "offline");
  lease.input(1200100);
  await lease.check(1200200, online, assert.fail);
  assert.equal(lease.active, false);
  lease.start(1300000);
  lease.stop("stopped");
  await lease.check(1500000, online, assert.fail);
  assert.equal(lease.active, false);
});

test("recognizes observed idle countdown and timeout DOM strings", () => {
  const read = text => {
    const document = { querySelector: () => null, body: { innerText: text }, hasFocus: () => true };
    return Function("document", "return (" + pageStatus + ")()")(document);
  };
  assert.equal(read("由于您长时间未操作，将在20s后退出游戏，进行任意操作可继续").idleWarning, true);
  assert.equal(read("因为您长时间未操作游戏，已中断连接").disconnected, true);
  assert.equal(read("错误码：-1022").disconnected, true);
  assert.equal(read("进入游戏").idleWarning, false);
});
