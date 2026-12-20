import { play, timeline } from "./actions.mjs";

const idleMs = 180_000;
const limitMs = 20 * 60_000;
const pollMs = 15_000;

export function pageStatus() {
  const layer = document.querySelector(".game-player__event-layer");
  const video = document.querySelector(".game-player__video");
  const text = document.body.innerText;
  return {
    running: true, title: document.title, active: !document.hidden && document.hasFocus(),
    player: !!layer, pointerCaptured: !!layer && document.pointerLockElement === layer,
    video: video?.videoWidth ? [video.videoWidth, video.videoHeight] : null,
    disconnected: /连接中断|已中断连接|-1022/.test(text),
    idleWarning: /长时间未操作.{0,20}后退出游戏/.test(text),
  };
}

export function online(state) {
  return state.active && state.player && !!state.video && !state.disconnected;
}

// A task must be armed explicitly. Only foreground game inputs renew its lease.
export class KeepAlive {
  active = false;
  reason = "off";
  count = 0;

  start(now) {
    this.active = true;
    this.reason = null;
    this.count = 0;
    this.lastInput = this.lastPulse = now;
  }

  input(now) {
    this.expire(now);
    if (!this.active) return;
    this.lastInput = this.lastPulse = now;
  }

  nextCheck(now) {
    return Math.ceil(Math.min(pollMs, this.lastPulse + idleMs - now, this.lastInput + limitMs - now));
  }

  stop(reason) {
    this.active = false;
    this.reason = reason;
  }

  expire(now) {
    if (this.active && now - this.lastInput >= limitMs) this.stop("idle-limit");
  }

  status(now) {
    this.expire(now);
    return { active: this.active, reason: this.reason, count: this.count,
      remainingMs: this.active ? Math.ceil(limitMs - (now - this.lastInput)) : 0 };
  }

  async check(now, state, send, signal) {
    this.expire(now);
    if (!this.active) return;
    if (!online(state)) {
      this.stop("offline");
      return;
    }
    if (!state.idleWarning && now - this.lastPulse < idleMs) return;
    await play(timeline([{ at: 0, key: "f13", hold: 50 }]), send, null, signal);
    this.lastPulse = now;
    this.count++;
  }
}

// All clients and the idle timer share one input lane. Cancelling a task also
// invalidates waiting commands and waits for keyUp/mouseReleased before replying.
export class CommandQueue {
  pending = new Set();
  tail = Promise.resolve();

  cancel() {
    for (const job of this.pending) job.abort();
  }

  run(fn, job = new AbortController()) {
    this.pending.add(job);
    const result = this.tail.then(() => {
      job.signal.throwIfAborted();
      return fn(job.signal);
    }).finally(() => this.pending.delete(job));
    this.tail = result.catch(() => {});
    return result;
  }
}
