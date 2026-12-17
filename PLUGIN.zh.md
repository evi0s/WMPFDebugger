# 插件

[English](PLUGIN.md) | [中文](PLUGIN.zh.md)

所有与小程序进行 CDP 交互的功能（MCP 服务器、脚本注入、自动化等）都是插件，而不是调试器的一部分。插件运行在调试器进程内，可以使用：

* **生命周期 hook**：调试器启动完成、小程序连接、调试器退出
* 到每个小程序的 **CDP 连接**，每条连接都是一个独立的 CDP 会话
* 插件自己的**命令行参数**

完整的 API 定义在 [`plugin-api/index.d.ts`](plugin-api/index.d.ts) 中，内容很短，以它为准。你也可以让你的 Agent 参阅本文件来编写你想实现的功能。

## 使用插件

插件安装在 `~/.wmpfdebugger/plugins` 中，这是一个普通的 npm 项目。安装在其中的插件会在启动时自动加载，预编译版本和源码运行都是如此：

```bash
npm install --prefix ~/.wmpfdebugger/plugins <plugin>
npm uninstall --prefix ~/.wmpfdebugger/plugins <plugin>
```

`<plugin>` 可以是任何 npm 能安装的东西：包名、git 仓库或本地目录。其他包管理器也可以使用，只要它在该目录中维护 `package.json` 和 `node_modules`（Yarn Plug'n'Play 不行）：

```bash
npm install --prefix ~/.wmpfdebugger/plugins github:<user>/<repo>
npm install --prefix ~/.wmpfdebugger/plugins /path/to/plugin
yarn --cwd ~/.wmpfdebugger/plugins add <plugin>
```

| | |
|---|---|
| `--plugin <plugin>` | 额外加载一个插件：`.js` / `.mjs` / `.ts` 文件、包目录，或者当前目录或 `~/.wmpfdebugger/plugins` 中的包。可重复指定 |
| `--no-plugins` | 不加载已安装的插件（`--plugin` 仍然有效） |
| `--help` | 同时列出所有已加载插件的参数 |

插件分为两类：

* **官方插件**以 `@wmpfdebugger/<name>` 发布，在 [WMPFDebugger-Plugins](https://github.com/evi0s/WMPFDebugger-Plugins) 仓库中维护
* **社区插件**由其作者发布，通常命名为 `wmpfdebugger-plugin-<name>`。它们收录在同一个仓库的列表中。

**插件拥有与调试器相同的权限：你在这台机器上能做的事情，它都能做。社区插件未经本项目审计，被收录不代表背书。请只安装你信任的插件！**

## 编写插件

插件是一个 node.js 模块，其默认导出是一个插件对象：

```ts
import type { Plugin } from "@wmpfdebugger/plugin-api";

const plugin: Plugin = {
    name: "hello",
    apiVersion: 1,

    async onMiniAppConnected(miniapp) {
        const cdp = await miniapp.connect();
        const { result } = (await cdp.send("Runtime.evaluate", {
            expression: "navigator.userAgent",
        })) as any;
        console.error(miniapp.appId, result.value);
    },
};

export default plugin;
```

```bash
npx tsx src/index.ts --plugin ./hello.ts
```

[`@wmpfdebugger/init-script`](https://github.com/evi0s/WMPFDebugger-Plugins/tree/main/init-script) 是一个完整的插件示例，包含参数、事件和日志。

### 生命周期

| Hook | 调用时机 | 失败时 |
|---|---|---|
| `setup(context)` | 一次，在调试服务器启动且 WMPF 被 hook 之后。各插件依次执行 | 调试器启动失败 |
| `onMiniAppConnected(miniapp)` | 每个小程序连接时，包括在 `setup` 返回之前就已连接的小程序 | 记录日志，不影响其他部分 |
| `teardown()` | 一次，在退出时，按加载的相反顺序执行。最多等待 3 秒 | 记录日志 |

### 小程序

* 每个小程序都有自己的调试连接，可以同时连接多个小程序
* **小程序每加载一个页面，都会新建一条调试连接**，并断开原来那条。调试器会处理好这件事：`MiniApp` 还是同一个，它的 CDP 连接连同已经设置好的一切都照常继续。
* 小程序被关闭后重新打开，则是一个新的小程序。旧的 `MiniApp` 会在运行时离开 3 秒后，连同它的所有 CDP 连接一起关闭（`closed`、`onClose`），`onMiniAppConnected` 会以一个新的 `MiniApp` 被调用，其 `appId` 不变。请按 `MiniApp` 对象保存状态，并预期 `send` 会在小程序断开时 reject。因小程序断开而失败的 `onMiniAppConnected` 不会被当作错误报告
* `miniapp.target` 是小程序的页面（`AppIndex`）。内置浏览器的其他页面可以通过 `Target.getTargets` 和 `Target.attachToTarget`（`flatten: true`）访问，参见 [EXTENSION.md](EXTENSION.md)

### CDP 连接

`miniapp.connect()` 相当于打开一个 DevTools 窗口：它是小程序页面上的一个 CDP 会话。

* 会话之间相互隔离。一条连接上的 `Runtime.enable`、断点、`Network.enable` 等不会影响 DevTools 或其他插件，各方也看不到彼此的流量。不需要管理消息 id
* `send(method, params)` 以命令的 `result` resolve，出错时以 `CdpError`（`code`、`message`、`data`）reject
* `onEvent(listener)` 接收这条连接上的事件。子会话（worker、其他页面）的事件和命令带有各自的 `sessionId`
* 如果小程序运行时无法创建会话（目前尚未遇到），调试器会在日志中说明，所有连接将共用一个会话，与引入插件之前的行为相同

### 输出

调试器只向 stderr 输出日志。stdout 留给插件使用，因此可以实现 stdio 传输。需要给人看的内容请使用 `context.logger`。

### 参数

参数在 `plugin.options` 中声明，并且必须以插件名命名：对于插件 `hello`，参数名为 `hello` 或 `hello-<something>`。参数值通过 `context.options` 传入。

### 发布

* 发布到 npm，CommonJS 或 ES module 均可，包入口的默认导出为插件对象。插件不需要、也无法在运行时依赖调试器：`@wmpfdebugger/plugin-api` 只包含类型（放在 `devDependencies` 中）
* 将包命名为 `wmpfdebugger-plugin-<name>`（或 `@<你>/wmpfdebugger-plugin-<name>`）。`@wmpfdebugger` scope 保留给官方插件。插件使用什么许可证由你自己决定
* 如果希望插件被收录，请向 [WMPFDebugger-Plugins](https://github.com/evi0s/WMPFDebugger-Plugins) 提交 PR，将它加入列表。插件本身保留在你自己的仓库中。对官方插件的修复和改进也欢迎提交到该仓库
* 插件也可以不经过 npm，直接从它的 git 仓库安装。这要求仓库的根目录就是这个包，并且 `main` 指向的 JavaScript 文件已提交到仓库中
* 预编译版本是 node.js 单可执行文件：插件可以使用 node.js 的全部功能，其依赖照常从自己的 `node_modules` 中解析。原生模块（native addon）需要与该可执行文件的 node.js 版本匹配
* 源码运行（`tsx`）可以直接加载 TypeScript 文件。预编译版本只会剥离类型，因此请发布 JavaScript

### 兼容性

`apiVersion` 即契约。在同一个版本内，调试器只会增加可选的内容，因此为版本 1 编写的插件可以在所有提供版本 1 的调试器上运行：

* 传给插件的对象可能会增加成员，请忽略你不认识的成员
* 新增的 hook 都是可选的
* 如果需要使用后来才加入的功能，请在使用前检查它是否存在

调试器会拒绝加载 `apiVersion` 不受支持的插件。`@wmpfdebugger/plugin-api` 的主版本号即 `apiVersion`。

