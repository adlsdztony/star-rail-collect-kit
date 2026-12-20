import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { withDevTools } from "../scripts/headless_camera.mjs";

const exec = promisify(execFile);

// Use a fresh Chrome profile and a DNS error page. No real login or game input.
test("CLI shares a service, serializes commands, cancels holds and stops on disconnect",
  { skip: !process.env.TEST_CHROME, timeout: 30000 }, async t => {
    const dir = await mkdtemp("/tmp/rail-test-");
    const launcher = join(dir, "offline-chrome");
    await writeFile(launcher, `#!/bin/sh
exec "$TEST_CHROME" --no-proxy-server --disable-background-networking \\
  --host-resolver-rules='MAP sr.mihoyo.com ~NOTFOUND' "$@"
`, { mode: 0o700 });
    const cli = async (...args) => {
      const { stdout } = await exec(join(import.meta.dirname, "../scripts/cloud-game"), args, {
        cwd: dir, env: { ...process.env, STAR_RAIL_STATE_DIR: dir, STAR_RAIL_CHROME: launcher },
      });
      return stdout.trim();
    };
    t.after(async () => {
      await cli("stop");
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    await cli("start");
    const [port] = (await readFile(join(dir, "profile/DevToolsActivePort"), "utf8")).split("\n");
    const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const tab = tabs.find(tab => tab.url.startsWith("https://sr.mihoyo.com/cloud/"));
    await withDevTools(tab.webSocketDebuggerUrl, async (_, evaluate) => {
      async function until(condition) {
        for (let i = 0; i < 100; i++) {
          if (await evaluate(condition)) return;
          await delay(30);
        }
        assert.fail(condition);
      }
      await until("location.protocol === 'chrome-error:' && document.readyState === 'complete'");
      await evaluate(`(() => {
        document.body.innerHTML = '<div class="game-player__event-layer"></div><div class="game-player__video"></div>';
        Object.assign(document.querySelector(".game-player__video"), {videoWidth:1280, videoHeight:720});
        window.presses = [];
        for (const type of ["keydown","keyup"]) addEventListener(type, e => presses.push(e.type + e.code));
      })()`);
      const status = async () => JSON.parse(await cli("status"));
      const initial = await status();
      assert.equal(initial.keepalive.active, false);
      assert.equal(JSON.parse(await cli("task", "start")).active, true);
      const seq = await cli("sequence", '[{"at":0,"key":"d","hold":50},{"at":80,"shot":"test shot.png"}]');
      assert.deepEqual(JSON.parse(seq).shots, [join(dir, "test shot.png")]);
      assert.equal((await status()).servicePid, initial.servicePid);
      const hold = assert.rejects(cli("key", "w", "5000"), /abort/i);
      await until("presses.includes('keydownKeyW')");
      await cli("task", "stop");
      await hold;
      assert.deepEqual(await evaluate("presses"), ["keydownKeyD","keyupKeyD","keydownKeyW","keyupKeyW"]);
      assert.equal((await status()).keepalive.active, false);
      await cli("task", "start");
      await evaluate("document.body.append('已中断连接 -1022')");
      assert.equal((await status()).keepalive.reason, "offline");
      await assert.rejects(cli("task", "start"), /active game stream/);
      await cli("service-stop");
      assert.notEqual((await status()).servicePid, initial.servicePid);
    });
  });
