# firefox-ide-bridge

让以 Chrome DevTools Protocol（CDP）为控制协议的 IDE / 浏览器自动化工具能够控制 **Firefox**，且不修改 IDE、不引入任何第三方依赖。

> 结论先行：Firefox 不实现 CDP。它提供的是 **WebDriver BiDi**（`--remote-debugging-port` 暴露 `ws://127.0.0.1:<port>/session`）。本项目在本地启动一个 CDP 兼容网关，把 CDP 命令翻译为 BiDi 命令，并提供 `/json/version`、`/json/list`、`/devtools/browser/...`、`/devtools/page/...` 等标准发现入口。

## 环境与验证状态

| 项目 | 值 |
| --- | --- |
| 实测 Firefox | 153.9.0（`C:\Program Files\Mozilla\Firefox\firefox.exe`） |
| Node.js | ≥ 18.17（实测 24.22.3） |
| 第三方依赖 | 无（仅 `node:http` / `node:net` / `node:tls` / `node:crypto` 等内置模块） |
| Chrome / Edge | **完全不启动、不修改、不复用其端口** |
| 自动化测试 | 10 项全部通过（真实 Firefox，headless） |
| 有界面模式实测 | 15/15（导航、DOM、点击输入、控制台、异常、截图、网络拦截、FrameTree） |
| 真实 CDP 客户端 | `chrome-remote-interface 0.33.3`（Trae 自带）7/7 通过 |

## 快速开始

```powershell
cd c:\Benson\QwenWork\firefox-ide-bridge

# 1) 自检：Firefox 路径、BiDi 会话、截图、网络拦截、断点边界
node src/cli.mjs doctor

# 2) 启动桥（默认 CDP 端口 9333，Firefox 使用随机空闲端口）
node src/cli.mjs                 # 有界面：打开可见的 Firefox 窗口
# node src/cli.mjs --headless    # 无界面：适合 CI / 无桌面环境

# 3) 任何 CDP 客户端连接
#    http://127.0.0.1:9333/json/version
#    ws://127.0.0.1:9333/devtools/browser/firefox-bidi
```

输出示例：

```
firefox-ide-bridge 1.0.0
Firefox:        153.9.0 (C:\Program Files\Mozilla\Firefox\firefox.exe)
WebDriver BiDi: ws://127.0.0.1:52134/session
CDP HTTP:       http://127.0.0.1:9333
CDP WebSocket:  ws://127.0.0.1:9333/devtools/browser/firefox-bidi
Profile:        C:\Users\...\Temp\firefox-ide-bridge-xxxx
Press Ctrl+C to stop. Chrome/Edge are untouched.
```

## 它解决什么问题

现有“IDE 控制浏览器”的实现几乎都假设 CDP：

```
IDE / 自动化工具 ──CDP──> Chrome / Edge
```

Firefox 的对应关系是：

```
IDE / 自动化工具 ──CDP──> firefox-ide-bridge ──WebDriver BiDi──> Firefox
```

因此现有控制逻辑只需要把连接地址从 Chrome 的 `9222` 换成桥的 `9333`，命令与事件格式不变。

## 支持的 CDP 能力

| 能力 | CDP 域 | 状态 | 底层 BiDi 命令 |
| --- | --- | --- | --- |
| 版本与目标发现 | `Browser.getVersion`、`Target.getTargets` | 完整 | `session.status`、`browsingContext.getTree` |
| 页面导航 / 刷新 | `Page.navigate`、`Page.reload` | 完整 | `browsingContext.navigate/reload` |
| 新标签 / 关闭 / 激活 | `Target.createTarget`、`Target.closeTarget` | 完整 | `browsingContext.create/close/activate` |
| 脚本注入与求值 | `Runtime.evaluate`、`Runtime.callFunctionOn` | 完整 | `script.evaluate/callFunction` |
| 控制台与异常 | `Runtime.consoleAPICalled`、`Runtime.exceptionThrown` | 完整 | `log.entryAdded` |
| 预加载脚本 | `Page.addScriptToEvaluateOnNewDocument` | 完整 | `script.addPreloadScript` |
| 元素定位 | `DOM.getDocument/querySelector/querySelectorAll/describeNode` | 完整 | `script.callFunction` + sharedId |
| 元素操作 | `DOM.getBoxModel/getOuterHTML/setAttributeValue/focus` | 完整（盒模型为边框盒近似） | `script.callFunction` |
| 鼠标 / 键盘 / 文本 | `Input.dispatchMouseEvent/dispatchKeyEvent/insertText` | 完整 | `input.performActions` |
| 页面截图 | `Page.captureScreenshot`（PNG/JPEG） | 完整 | `browsingContext.captureScreenshot` |
| 资源加载状态 | `Page.loadEventFired`、`Page.lifecycleEvent`、`Page.frameNavigated` | 完整 | `browsingContext.load/domContentLoaded/navigationStarted` |
| 网络监听 | `Network.requestWillBeSent/responseReceived/loadingFinished/loadingFailed` | 完整 | `network.beforeRequestSent/responseStarted/responseCompleted/fetchError` |
| 请求拦截 | `Fetch.enable/continueRequest/failRequest/fulfillRequest` | 完整 | `network.addIntercept/continueRequest/failRequest/provideResponse` |
| Cookie | `Storage.getCookies/setCookie` | 完整 | `storage.getCookies/setCookie` |
| 视口 / UA / 地理位置 | `Emulation.setDeviceMetricsOverride` 等 | 完整 | `browsingContext.setViewport`、`emulation.*` |
| **JS 断点** | `Debugger.setBreakpointByUrl/pause/resume` | **不支持（硬件边界）** | BiDi 1.0 无暂停原语 |
| 响应体读取 | `Network.getResponseBody`、`Fetch.getResponseBody` | **不支持** | BiDi 不暴露响应体 |
| 独立执行环境 | `Page.createIsolatedWorld` | 近似 | 返回主世界 realm（已文档化） |

### 为什么断点做不到

已实测确认（Firefox 153.9.0）：

- `script.pause` → `unknown command`；BiDi 没有 `Debugger` 模块。
- 传统 RDP（`-start-debugger-server`）端口拒绝连接，已被移除。
- `Debugger.enable` 可以返回成功，但任何设置断点的命令都会返回明确的 `-32601` 错误，而不是假装成功。

因此本项目对断点采取“显式降级”：可用的替代手段是 `Runtime.consoleAPICalled`、`Runtime.exceptionThrown`、`Page.addScriptToEvaluateOnNewDocument` 和 `Runtime.evaluate`。详见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。

## 启动模式

### 有界面模式（默认）

```powershell
node src/cli.mjs --cdp-port 9333
# 等价写法
node src/cli.mjs --headed --cdp-port 9333
# 启动时直接打开指定页面
node src/cli.mjs --headed --cdp-port 9333 --start-url https://example.com
```

会打开一个可见的 Firefox 窗口。它使用 `-no-remote` 和独立临时 profile，不会接管你日常使用的 Firefox，也不会读写其用户数据。

- 窗口中的页面就是 CDP 客户端正在控制的页面：可以手动点击、输入、登录，客户端也能同时导航、求值、截图。
- 临时 profile 不含日常书签、扩展、Cookie 与登录状态，退出后默认删除；`--keep-profile` 可保留临时目录。
- 需要在多次启动间保留登录态时，用 `--profile <dir>` 指定固定目录，并确保日常 Firefox 没有同时使用该目录（profile 会被锁）。
- 建议用 `Ctrl+C` 或 CDP 的 `Browser.close` 停止，让桥关闭 Firefox 并清理临时 profile。手动关闭最后一个窗口会使对应页面目标消失，可能中断当前自动化。
- 有界面模式需要交互式桌面会话；在服务、计划任务等无桌面环境请用 `--headless`。

### 无界面模式

```powershell
node src/cli.mjs --headless --cdp-port 9333
```

不显示窗口，适合 CI、批处理与远程服务器；导航、脚本、截图、网络拦截等能力与有界面模式一致（本仓库 10 项自动化测试即在此模式下运行）。

### 附加到已运行的 Firefox

```powershell
# 目标 Firefox 需以 --remote-debugging-port 启动，且尚无活动 BiDi 会话
node src/cli.mjs --attach --bidi-port 9224 --cdp-port 9333
```

桥只连接、不启动也不关闭目标 Firefox；退出后浏览器保持运行。

### 模式对比

| 模式 | 窗口 | 典型场景 | 退出行为 |
| --- | --- | --- | --- |
| 有界面（默认） | 可见 | 手动登录、观察执行、演示 | 关闭 Firefox，删除临时 profile |
| `--headless` | 无 | CI、批量任务、无桌面环境 | 关闭 Firefox，删除临时 profile |
| `--attach` | 由目标实例决定 | 复用已开的 Firefox | 断开连接，保留 Firefox |

## 已知限制

除断点外，以下边界也会影响控制逻辑的预期，使用前请确认：

| 限制 | 表现 | 建议 |
| --- | --- | --- |
| JavaScript 断点 | `Debugger.setBreakpointByUrl` 等返回 `-32601`；BiDi 1.0 无暂停原语，传统 RDP 已被 Firefox 移除 | 用控制台/异常事件、预加载脚本和 `Runtime.evaluate` 替代 |
| 响应体读取 | `Network.getResponseBody`、`Fetch.getResponseBody` 不可用 | 在页面内 `fetch` 后用 `Runtime.evaluate` 取回，或在拦截时直接改写响应 |
| 独立执行环境 | `Page.createIsolatedWorld` 为近似实现，返回主世界 realm | 不要把隔离世界当作安全边界；需要隔离时用 iframe 或预加载脚本自行封装 |
| 盒模型精度 | `DOM.getBoxModel` 为边框盒近似 | 精确坐标用 `getBoundingClientRect` |
| 单 BiDi 会话 | 同一 Firefox 同时只允许一个 BiDi 连接；附加时已有会话会报 `Maximum number of active sessions` | 先关闭旧桥/其他调试器，或让桥启动独立实例 |
| 临时 profile 隔离 | 看不到日常书签、扩展与登录态，退出即丢弃 | 需要持久化时用 `--profile`，且不要与日常实例共用目录 |
| 手动关闭窗口 | 页面目标消失，正在执行的命令可能失败 | 用 `Ctrl+C` 或 `Browser.close` 收尾 |
| Trae Browser Use 面板 | 已安装的 Trae 版本只提供 Chrome/Edge 选项，没有 Firefox 开关 | 面板不会切换浏览器；把任务或 CDP 客户端指向 `http://127.0.0.1:9333` |
| CDP 覆盖范围 | 未在能力表中列出的域/命令会返回明确错误（通常 `-32601`） | 先查「支持的 CDP 能力」，确认映射后再接入 |
| 网络仅回环 | 默认监听 `127.0.0.1`，BiDi 端点没有认证 | 不要直接暴露公网；远程访问用 SSH 隧道 |
| 拦截后未放行 | 被暂停的请求会一直挂起，页面表现为一直加载 | 确保每个 `Fetch.requestPaused` 都有 continue/fulfill/fail |

其中断点是协议层硬边界，不是配置问题；其余限制均已在 [docs/CONFIGURATION.md](docs/CONFIGURATION.md) 的排障章节展开。

## 目录结构

```
firefox-ide-bridge/
├─ src/
│  ├─ cli.mjs            # start / doctor 命令
│  ├─ index.mjs          # 编程接口 startFirefoxBridge()
│  ├─ launcher.mjs       # Firefox 定位、profile、启动参数、端口等待
│  ├─ bidi-client.mjs    # WebDriver BiDi 会话（单会话复用）
│  ├─ ws.mjs             # 零依赖 RFC6455 WebSocket（客户端 + 服务端）
│  └─ cdp/
│     ├─ bridge.mjs      # HTTP 发现接口 + /devtools WebSocket 升级
│     ├─ client.mjs      # CDP 客户端会话、Target/Browser 域
│     ├─ session.mjs     # Page/Runtime/DOM/Input/Network/Fetch/Log/Debugger
│     ├─ protocol.mjs    # /json/protocol 协议描述
│     └─ mapper.mjs      # CDP ↔ BiDi 数据结构转换
├─ scripts/verify-cri.mjs # 可选：用已有 CRI 客户端做兼容性验证
├─ tests/                # node:test，真实 Firefox
└─ docs/CONFIGURATION.md # 配置、IDE 开关、排障、协议差异
```

## 测试

```powershell
npm test            # 10 项兼容性测试（会自动启动 headless Firefox）
npm run verify:cri  # 可选：用本机已有的 chrome-remote-interface 再验证一遍
```

覆盖：CDP 发现接口与 `/json/protocol`、导航与加载事件、DOM 查询与点击输入、控制台/异常、预加载脚本、截图签名、目标创建/关闭、页面级 WebSocket、网络监听、Fetch 放行/失败/改写、Cookie、断点降级、零依赖与不触碰 Chrome/Edge、附加模式不杀 Firefox。

`verify:cri` 会从 `CRI_PATH`、Trae CN、Trae、VS Code 的安装目录中查找已有的 `chrome-remote-interface`（这是**外部已有客户端**，不是本项目依赖）；找不到时直接跳过。实测结果：

```
[PASS] chrome-remote-interface connect
[PASS] Page.navigate + loadEventFired
[PASS] Runtime.evaluate: CRI
[PASS] DOM.querySelector + getOuterHTML: <h1 id="h">cri</h1>
[PASS] Page.captureScreenshot: 7932 base64 chars
[PASS] Runtime.consoleAPICalled: warning:cri-console
[PASS] Page.getFrameTree
7/7 checks passed.
```

## 与 Chrome / Edge 的关系

- 桥只操作 `firefox.exe` 和独立临时 profile。
- 默认 CDP 端口为 `9333`，不使用 Chrome 常用的 `9222`。
- 不读取、不写入 Chrome/Edge 的用户数据目录、扩展或进程。
- 测试中包含静态检查：源码不得引用 `chrome.exe` / `msedge.exe`，且只允许相对路径与 `node:` 内置导入。

## 进一步阅读

- [Firefox 前置配置、IDE 启用开关与排障](docs/CONFIGURATION.md)
- [Trae / VS Code 任务示例](docs/CONFIGURATION.md#4-ide-端的启用开关)
