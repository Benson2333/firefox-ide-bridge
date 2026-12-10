# Firefox IDE 桥配置、启用与排障

本文说明三件事：

1. Firefox 需要哪些前置配置，IDE / 工具如何连上桥；
2. IDE 端的“启用开关”怎么用；
3. 出现问题时按什么顺序排查。

---

## 1. 前置条件

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Firefox | 实测 **153.9.0** | 需要支持 WebDriver BiDi 的版本；BiDi 能力随版本变化，升级后请重跑 `doctor` |
| Node.js | ≥ 18.17 | 只用内置模块；Node 20/22/24 均可 |
| 操作系统 | Windows / macOS / Linux | 启动器会自动探测常见安装路径 |

Firefox 不在默认路径时：

```powershell
# 方式一：命令行参数
node src/cli.mjs --firefox "D:\Apps\Firefox\firefox.exe"

# 方式二：环境变量
$env:FIREFOX_PATH = "D:\Apps\Firefox\firefox.exe"
```

自动探测顺序：`--firefox` → `FIREFOX_PATH` → Windows 常见安装目录（含 `C:\Program Files\Mozilla\Firefox`）→ macOS / Linux 常见路径。

---

## 2. Firefox 远程调试端口与启动参数

桥启动 Firefox 时使用以下参数（`src/launcher.mjs`）：

```text
-no-remote
-profile <临时目录>
--remote-debugging-port <随机空闲端口>
[-headless]                      # 仅在 --headless 时
```

要点：

- `--remote-debugging-port` 在 Firefox 上暴露的是 **WebDriver BiDi**，地址为 `ws://127.0.0.1:<port>/session`。
- Firefox **不支持** `GET /json/version`、`/json/list`（实测返回 404）。这些是 Chrome 的发现接口，由本项目的桥提供。
- Firefox **同一时间只允许一个活动 BiDi 会话**。桥内部只建立一条 BiDi 连接，再把多个 CDP 客户端复用到这条连接上。
- `-no-remote` + 独立 `-profile` 保证不干扰用户日常使用的 Firefox 实例。
- 临时 profile 在退出时删除（`--keep-profile` 可保留，`--profile <dir>` 可指定目录）。

### 安全策略（重要）

Firefox 的 BiDi 端点**没有认证**。任何能访问该端口的本地进程都可以完全控制浏览器。因此：

1. 桥**拒绝**把 Firefox BiDi 或 CDP 监听在非回环地址（`127.0.0.1` / `localhost` / `::1` 之外会直接报错）。
2. 默认使用临时 profile，不加载你的日常书签、Cookie 和登录态。
3. 不要在该 profile 中登录敏感账号；调试结束后关闭浏览器。
4. 不要把端口通过反向代理、端口转发或内网穿透暴露出去。
5. CDP 端点和 Firefox 调试端口都应视为“本机特权接口”。

### 写入 profile 的偏好

`user.js` 中只写入与自动化相关的低风险偏好：

```text
browser.shell.checkDefaultBrowser = false
browser.startup.page = 0
browser.startup.homepage = "about:blank"
browser.aboutwelcome.enabled = false
browser.tabs.warnOnClose = false
browser.sessionstore.resume_from_crash = false
browser.newtabpage.enabled = false
datareporting.policy.dataSubmissionEnabled = false
datareporting.healthreport.uploadEnabled = false
toolkit.telemetry.enabled = false
toolkit.telemetry.unified = false
network.cookie.cookieBehavior = 0
```

不设置 `remote.active-protocols` 等会改变远程协议默认值的偏好，避免不同 Firefox 版本行为漂移。

---

## 3. 启动方式与参数

### 3.1 由桥启动 Firefox（推荐）

```powershell
node src/cli.mjs --headless --cdp-port 9333
```

### 3.2 附加到已运行的 Firefox

先用一个独立 profile 启动 Firefox：

```powershell
& "C:\Program Files\Mozilla\Firefox\firefox.exe" `
  -no-remote -profile "$env:TEMP\ff-debug" `
  --remote-debugging-port 9224 about:blank
```

再启动桥：

```powershell
node src/cli.mjs --attach --bidi-port 9224 --cdp-port 9333
```

注意：若该 Firefox 已经有活动的 BiDi 会话（例如另一个桥、WebDriver 客户端），附加会失败并提示 `Maximum number of active sessions`。先关闭占用方。

### 3.3 参数表

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--firefox <path>` | 自动探测 | Firefox 可执行文件 |
| `--headless` | 关闭 | 无窗口运行 |
| `--bidi-port <port>` | 随机空闲端口 | Firefox 远程调试端口 |
| `--cdp-port <port>` | `9333` | 桥的 CDP HTTP/WS 端口；`0` 表示随机 |
| `--host <host>` | `127.0.0.1` | 仅允许回环地址 |
| `--attach` | 关闭 | 附加到已启动的 Firefox |
| `--profile <dir>` | 临时目录 | 指定 profile（不会被自动删除） |
| `--start-url <url>` | 无 | 启动后让第一个标签页打开该地址 |
| `--keep-profile` | 关闭 | 退出时保留临时 profile |
| `--verbose` | 关闭 | 打印 BiDi 事件与 Firefox 错误行 |
| `--json` | 关闭 | `doctor` 输出 JSON |

---

## 4. IDE 端的启用开关

### 4.1 先说明一个事实边界

Trae 的 **Browser Use / 内置浏览器面板**目前只面向 Chrome / Edge：

- 安装版本 `3.4.32`（`tronBuildVersion 2.3.115364`）。
- 其浏览器运行时位于 `resources/app/modules/ai-agent/browser-runtime`，是打包后的 Playwright 运行时（`browsers.json` 同时列出 chromium / firefox / webkit），但产品界面与官方文档只提供 Chrome/Edge 的启用方式。
- 在安装目录中未找到“把 Browser Use 指向自定义 CDP 端点”或“切换 Firefox”的公开配置项。

因此：**不改动 Trae 的前提下，无法把 Browser Use 面板直接切换成 Firefox。** 本项目提供的是标准 CDP 端点，供支持 CDP 的 IDE 任务、调试器或自动化工具接入；这是可验证、可回滚的集成方式。

### 4.2 在 Trae / VS Code 中增加“启动/停止”任务开关

在项目根目录 `.vscode/tasks.json` 中加入：

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "Firefox IDE Bridge: Start",
      "type": "shell",
      "command": "node",
      "args": ["src/cli.mjs", "--headless", "--cdp-port", "9333"],
      "options": { "cwd": "${workspaceFolder}/firefox-ide-bridge" },
      "isBackground": true,
      "problemMatcher": [],
      "presentation": { "reveal": "always", "panel": "dedicated" }
    },
    {
      "label": "Firefox IDE Bridge: Doctor",
      "type": "shell",
      "command": "node",
      "args": ["src/cli.mjs", "doctor"],
      "options": { "cwd": "${workspaceFolder}/firefox-ide-bridge" },
      "problemMatcher": []
    }
  ]
}
```

使用方式：`Ctrl+Shift+P` → **Tasks: Run Task** → 选择 `Firefox IDE Bridge: Start`。停止时在该任务终端按 `Ctrl+C`（桥会关闭 Firefox 并清理临时 profile）。

这就是 IDE 端的启用/停用开关：任务启动即启用，终端中止即停用。

### 4.3 把现有 CDP 客户端指向桥

桥暴露的入口：

```text
HTTP 发现:  http://127.0.0.1:9333/json/version
            http://127.0.0.1:9333/json/list
            http://127.0.0.1:9333/json/protocol
浏览器级 WS: ws://127.0.0.1:9333/devtools/browser/firefox-bidi
页面级 WS:   ws://127.0.0.1:9333/devtools/page/<target-id>
健康检查:    http://127.0.0.1:9333/healthz
```

常见客户端的连接方式（以下客户端不是本项目的依赖，是否可用取决于其自身 CDP 实现）：

```js
// Playwright（若已安装）
const browser = await chromium.connectOverCDP('http://127.0.0.1:9333');

// Puppeteer（若已安装）
const browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:9333', defaultViewport: null });

// chrome-remote-interface（若已安装）
const client = await CDP({ port: 9333 });
```

> 已通过端到端验证的是本项目自带的 CDP 测试客户端（见 `tests/`），以及 Trae 自带的 `chrome-remote-interface 0.33.3`（`npm run verify:cri`，7/7 通过）。Playwright / Puppeteer 未逐一做端到端认证；它们可能额外调用未映射的 CDP 命令，遇到时会在响应中收到明确的 `-32601` 错误。

### 4.4 最小验证脚本（只用 Node 内置能力）

```powershell
curl.exe http://127.0.0.1:9333/json/version
curl.exe http://127.0.0.1:9333/json/list
```

期望：

```json
{
  "Browser": "Firefox/153.9.0",
  "Protocol-Version": "1.3",
  "webSocketDebuggerUrl": "ws://127.0.0.1:9333/devtools/browser/firefox-bidi"
}
```

---

## 5. 能力映射与协议差异

### 5.1 标识符映射

| CDP 概念 | BiDi 来源 | 说明 |
| --- | --- | --- |
| `targetId` | `browsingContext.context` | 只暴露顶层标签页；iframe 不作为独立 target |
| `frameId` | `browsingContext.context` | 顶层 frame 与 targetId 相同 |
| `loaderId` | `navigation` | 导航 ID |
| `executionContextId` | 自增整数 → `realm` | 通过 `script.realmCreated` / `script.getRealms` 建立映射 |
| `objectId` | `sharedId` 或 `handle` | 节点用 `sharedId`，普通对象用 `handle` |
| `requestId` | `network.*.request.request` | 与 Fetch 拦截共用 |
| `timestamp` | BiDi 毫秒时间戳 / 1000 | 统一为秒 |

### 5.2 结构差异

- 请求/响应头：BiDi 是 `[{name, value:{type,value}}]`，桥转成 CDP 的对象形式。
- 控制台：BiDi `log.entryAdded` 的 `type: "console"` → `Runtime.consoleAPICalled`；`type: "javascript"` → `Runtime.exceptionThrown` + `Log.entryAdded`。
- 网络资源类型：BiDi 只给 `destination`，桥映射为 CDP 的 `Document/Image/Script/XHR/...`。
- `Page.captureScreenshot`：支持 PNG/JPEG 与 quality；**忽略** `clip`、`captureBeyondViewport`、`fromSurface`。
- `Page.reload`：Firefox 尚不支持 `ignoreCache`，桥会自动去掉该参数重试（缓存可能不会被强制绕过）。
- `DOM.getBoxModel`：用 `getBoundingClientRect()` 生成，content/padding/border/margin 四个 quad 取同一个边框盒，属于近似值。
- `Runtime.getProperties`：通过 `callFunction` 读取自有属性名，`configurable/enumerable/writable` 统一报 `true`，属于近似值。
- `Page.getNavigationHistory`：只返回当前页一项。
- `Page.setBypassCSP`、`Browser.setDownloadBehavior`、`Security/Performance/Profiler` 等：空实现，不改变页面行为。

### 5.3 明确不支持

| 能力 | 原因 | 替代方案 |
| --- | --- | --- |
| `Debugger.setBreakpointByUrl` / `pause` / `resume` | BiDi 1.0 无暂停原语；RDP 已移除 | 控制台/异常事件 + 预加载脚本 + `Runtime.evaluate` |
| `Network.getResponseBody` / `Fetch.getResponseBody` | BiDi 不暴露响应体 | 在页面内 `fetch` / 读取 DOM |
| `Network.getRequestPostData` | BiDi 不暴露请求体 | 页面内拦截或服务端日志 |
| `Network.emulateNetworkConditions` | BiDi 无网络限速 | 代理或系统级限速 |
| `Page.createIsolatedWorld` | BiDi 无独立世界 | **近似**返回主世界 realm（脚本共享页面全局对象） |
| `Browser.createBrowserContext` | 未映射 BiDi user context | 使用默认上下文 |
| `Input.dispatchTouchEvent` | 未映射 | 使用鼠标事件 |

### 5.4 请求拦截的语义

- `Fetch.enable` 只启用 `beforeRequestSent` 阶段（请求发出前）。
- Firefox 的 BiDi URL 通配符对 `*` 有转义限制（实测 `*` 会报 `unescaped forbidden character`），所以桥采用“**全局拦截 + 桥内按 `urlPattern` 过滤**”：
  - 匹配当前会话模式的请求 → 发 `Fetch.requestPaused`，等待客户端 `continueRequest/failRequest/fulfillRequest`；
  - 不匹配任何已启用会话的请求 → 桥自动 `network.continueRequest` 放行，避免页面卡死。
- 如果客户端启用拦截后既不 continue 也不 fail，请求会一直挂起。这是 CDP 的标准行为。

---

## 6. 常见问题排查

按以下顺序排查，通常能定位绝大多数问题。

### 6.1 `GET /json/version` 返回 404

说明你连到的是 **Firefox 自己的端口**，不是桥的端口。

- Firefox 端口（`--bidi-port`）只有 WebSocket `/session`，没有 `/json/*`。
- 请连接 `--cdp-port`（默认 `9333`）。

### 6.2 `ECONNREFUSED` / 连接被拒绝

1. 确认桥进程仍在运行（终端没有退出）。
2. 确认端口一致：`curl http://127.0.0.1:9333/healthz`。
3. 端口被占用时换一个：`--cdp-port 9334`。
4. 不要用 `0.0.0.0` 或局域网 IP 连接；桥只监听回环地址。

### 6.3 `Maximum number of active sessions`

Firefox 同时只允许一个 BiDi 会话。

- 关闭其他桥实例、WebDriver 客户端或占用 `--bidi-port` 的进程。
- `--attach` 模式下尤其常见：确认目标 Firefox 没有被别的工具占用。

### 6.4 `Firefox executable not found`

- 使用 `--firefox "完整路径"` 或设置 `FIREFOX_PATH`。
- 路径包含空格时务必加引号。
- 确认指向的是 `firefox.exe`，不是快捷方式。

### 6.5 Firefox 启动了但端口一直不通

- 换一个 `--bidi-port`（可能被安全软件拦截）。
- 检查是否有企业策略禁用远程调试。
- 用 `--verbose` 观察 Firefox 错误行；启动失败时启动器会附带 stderr 片段。
- 首次启动新 profile 可能较慢，默认等待 40 秒。

### 6.6 断点不生效 / Debugger 命令报错

这是已知硬边界，不是配置错误：

- `script.pause` 在 Firefox BiDi 中不存在；
- `-start-debugger-server`（传统 RDP）在此版本已不可用；
- 桥对 `Debugger.setBreakpointByUrl` 等命令返回 `-32601`，并在消息中说明原因。

可用替代：

```js
// 观察异常与控制台
Runtime.enable();
// 页面加载前注入观测代码
Page.addScriptToEvaluateOnNewDocument({ source: 'window.__trace = [];' });
// 主动求值/读取状态
Runtime.evaluate({ expression: 'window.__trace' });
```

### 6.7 网络事件缺失

- 必须先 `Network.enable`（每个 CDP 会话单独启用）。
- BiDi 的事件以顶层 `browsingContext` 为粒度；iframe 内请求可能归到子上下文，桥只转发与当前 target 匹配的事件。
- `data:` URL、缓存命中和部分内部请求可能没有完整的 response 事件。
- 请求被 Fetch 拦截时，先看到 `Fetch.requestPaused`，放行后才有后续网络事件。

### 6.8 页面一直转圈（拦截后卡住）

- 客户端收到 `Fetch.requestPaused` 后必须调用 `Fetch.continueRequest`、`Fetch.failRequest` 或 `Fetch.fulfillRequest`。
- 不需要拦截时调用 `Fetch.disable`。
- 桥只会在“没有任何会话匹配该 URL”时自动放行。

### 6.9 `Network.getResponseBody` 报错

BiDi 不提供响应体。请在页面内读取（`fetch`、DOM、`localStorage` 等），或改为在服务端记录。

### 6.10 截图空白 / 尺寸不对

- `--headless` 下使用软件渲染，首次截图前请等待 `Page.loadEventFired`。
- `Page.captureScreenshot` 的 `clip` 参数被忽略；需要裁剪时先 `Emulation.setDeviceMetricsOverride`。
- 截图返回 base64，PNG 应以 `iVBORw0KGgo` 开头，JPEG 应以 `/9j/` 开头。

### 6.11 profile 被占用 / Firefox 复用了已有实例

- 桥始终使用 `-no-remote` 和独立 profile。
- 如果手动指定 `--profile`，确保没有另一个 Firefox 正在使用同一目录。
- 异常退出后残留的 profile 可以手动删除（默认位于系统临时目录下的 `firefox-ide-bridge-*`）。

### 6.12 中文路径或权限问题

- Windows 下路径建议使用引号；Node 内部按 UTF-8 处理。
- 若安装在 `Program Files`，无需管理员权限即可启动，但不要把 profile 指到只读目录。
- 公司安全软件可能拦截本地监听端口，必要时申请例外。

### 6.13 如何确认没有影响 Chrome / Edge

```powershell
# 桥运行时查看端口与进程
Get-NetTCPConnection -LocalPort 9333 -ErrorAction SilentlyContinue
Get-Process firefox -ErrorAction SilentlyContinue

# 测试套件中的静态检查
npm test
```

- 默认 CDP 端口是 `9333`，不占用 Chrome 常用的 `9222`。
- 源码中不允许出现 `chrome.exe` / `msedge.exe` 引用（测试会断言）。
- 桥不读写 Chrome/Edge 的用户数据目录或扩展目录。

---

## 7. 一次完整的验证流程

```powershell
cd c:\Benson\QwenWork\firefox-ide-bridge

# 1) 能力自检（会真实启动一次 headless Firefox）
node src/cli.mjs doctor

# 2) 运行兼容性测试（导航、交互、日志、网络、拦截、截图、目标、附加模式）
npm test

# 3) 可选：用本机已有的 chrome-remote-interface 再验证一次
npm run verify:cri

# 4) 启动桥
node src/cli.mjs --headless --cdp-port 9333

# 5) 另开终端验证发现接口
curl.exe http://127.0.0.1:9333/json/version
curl.exe http://127.0.0.1:9333/json/list

# 6) Ctrl+C 停止，确认 Firefox 进程已退出、临时 profile 已删除
```
