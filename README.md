# 崩铁地图收集工具箱

用子代理对照攻略收集《崩坏：星穹铁道》的地图战利品、贼灵和可选的区域任务。当前提供翁法罗斯 20 张小地图的攻略索引。

## 一句话启动

在 Linux 上准备 Chrome、Node.js 22.15 或更新版本、curl 7.76+ 和 util-linux（`setsid`、`flock`）。克隆本仓库，在仓库根目录打开支持子代理和本地命令的助手，发这句话。

> 请作为主代理，按本仓库 AGENTS.md 开始或继续翁法罗斯全收集，每张小地图交给一个子代理，优先查没有记录的点，计数已满的地图直接跳过。

同一句可加上「先做神谕圣地」「暂缓奥赫玛和悬锋城」或「顺便清翁法罗斯任务」。想中断时说「暂停一下」或「这张图结束后暂停」，以后说「继续」。

首次运行由子代理启动独立云游戏浏览器。出现官方登录码时，用自己的账号扫码并完成登录。看到角色和小地图后，子代理会读取现场计数并创建本地进度。运行状态默认放在 `${XDG_STATE_HOME:-$HOME/.local/state}/star-rail-collect-kit`，玩家进度保存在本地 `progress/`。

## 在 Linux 服务器运行

以下是子代理使用的云游戏命令。每次仅由持有会话的子代理发输入。

```sh
./scripts/cloud-game status
./scripts/cloud-game start
./scripts/cloud-game shot
./scripts/cloud-game --help
```

`start` 就绪后，首次登录在[云·星穹铁道](https://sr.mihoyo.com/cloud/#/)首页点「开始游戏」。玩家扫码后，子代理继续点击「进入游戏」，等列车画面出现「点击进入」后再点击一次。以游戏内角色和小地图为开工标记。默认截图会被覆盖，可用 `shot 路径` 保存分类计数或领奖证据，保存到仓库外。

脚本接受 `STAR_RAIL_CHROME` 指定 Chrome，接受 `STAR_RAIL_STATE_DIR` 指定状态目录。所有协作子代理使用同一个状态目录，请将它放在仓库外，避免提交登录凭据、日志或截图。Chrome 调试端口绑定本机回环地址。需要关闭浏览器时用 `./scripts/cloud-game stop`，浏览器会保留登录状态。

## 常驻服务与任务保活

控制命令按需启动一个本机 Node 服务，使用状态目录内的 Unix Socket，复用游戏标签页的 CDP 连接。相同目录下的命令串行执行。改脚本或更换 Chrome 路径后，可用 `./scripts/cloud-game service-stop` 只关服务，下一条命令会加载新版，浏览器仍保留。`stop` 会同时关闭两者。

服务启动默认不发按键。拿到独占输入权、确认已进游戏后，按任务开启保活。

```sh
./scripts/cloud-game task start
./scripts/cloud-game status
# 操作游戏，暂停、交接或结束时执行下行
./scripts/cloud-game task stop
```

- 空闲 180 秒发一次 F13（50 毫秒），每 15 秒检查页面，发现空闲退出倒计时立即补发。保活等待当前动作完成。
- 自开启或上次前台游戏输入起，连续 20 分钟没有新输入就关闭保活。截图、状态查询和后台 F13 不续期。失焦、断线或监测失败时停止保活，不自动重连。确认游戏恢复后重新执行 `task start`。
- `status` 显示 `servicePid`、`idleWarning` 和 `keepalive`（是否开启、停止原因、本次发送次数、剩余毫秒）。`task stop` 同时取消进行中及排队的操作，等待松键，保留浏览器；后续手动命令仍可用。

## 连续按键

用一次 `sequence` 按本机时间轴执行多次按键。例如按住 D 期间跳两次，落地后截图。

```sh
./scripts/cloud-game sequence '[
  {"at":0,    "key":"d",     "hold":1200},
  {"at":100,  "key":"space", "hold":150},
  {"at":450,  "key":"space", "hold":150},
  {"at":1400, "shot":true}
]'
```

`at` 是从本批开始算的毫秒数，`hold` 默认 85 毫秒，支持 `w+d` 等组合。每批最多 256 项，最后一次松键或截图起点不超过 30 秒。同一键的按住区间不能重叠。截图安排在松键后，`true` 用默认路径，也可填文件名。耗时操作会推迟后续事件，建议把截图放在末尾。命令返回实际耗时和截图路径。断线或取消后先核对现场，再决定是否重试。

## 验证控制脚本

`node --test tests/*.test.mjs` 运行调度和保活单元测试。用 `TEST_CHROME=$(command -v google-chrome) node --test tests/*.test.mjs` 一并测试服务启停、按键取消和断线处理。集成测试使用独立临时目录和离线 Chrome 页面，不操作已有游戏会话。

## 资料与模板

- [翁法罗斯攻略索引](docs/翁法罗斯攻略索引.md)
- [子代理调度与暂停交接](docs/子代理调度.md)
- [操作手册](docs/操作手册.md)和[实测经验](docs/经验.md)
- [翁法罗斯难点](docs/翁法罗斯难点.md)
- [区域总览模板](templates/区域总览.md)和[小地图记录模板](templates/小地图记录.md)
