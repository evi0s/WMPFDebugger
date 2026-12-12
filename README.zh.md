# WMPFDebugger

又一个 Windows / macOS 微信小程序调试工具

这个工具通过 patch 一些 Chrome 调试协议（CDP）的过滤器和其他的条件判断来强制小程序连接到外部调试器（也就是远程调试，LanDebug 模式）。这个调试协议是基于 protobuf 实现的私有协议，通过逆向开发者工具提取相应的协议实现，该工具实现了一个简单的小程序调试协议转换为标准 Chrome 调试协议，从而允许我们使用标准基于 chromium 浏览器的内嵌开发者工具来调试任意小程序


## 支持状态

### Windows (x86_64) 支持

**支持的 WMPF 版本：**

* **自动检测** (Beta 测试)
* 26540 (最新, credit @xmexg)
* 26073 - 26535 (PR #311, credit @xmexg)
* 25715
* 25710 (credit @sundaqiang)
* 25707 (credit @xmexg)
* 25558 (credit @potacotion, @bingkxu)


<details>

<summary>更早版本</summary>

* 25510 (credit @potacotion)
* 25459 (credit @1147529365)
* 25364 (credit @lyratu)
* 25297 (credit @Yinuo0602, @82539474)
* 25268 (credit @RuntimeBroker)
* 20089 (credit @lovejiuwu)
* 20079 (credit @LiuYJia, @82539474)
* 20005 (credit @LiuYJia)
* 20001 (credit @B1397KB)
* 19977 (credit @B1397KB, @yunm90872-ui, @chengzongcai)
* 19921
* 19899 (credit @mathmonkeyliu)
* 19881 (credit @WIAIV)
* 19871
* 19841 (credit @AwangYes)
* 19823 (credit @mathmonkeyliu)
* 19769
* 19749 (credit @xiaoriri, @Alfalfaaaa, @chengzongcai)
* 19481 (credit @cosalone, @jiangjie)
* 19459 (credit @snowflake-x)
* 19339 (credit @hidacow)
* 19201 (credit @hidacow)
* 19027 (credit @XKaguya)
* 18955 (credit @MapleLeaf2007)
* 18891 (credit @1357310795)
* 18787
* 18151 (credit @1437649480, @zxjBigPower)
* 18055 (credit @Howard20181)
* 17127 (credit @Howard20181)
* 17071 (credit @hyzaw)
* 17037 (credit @linguo2625469)
* 16965
* 16815
* 16771
* 16467 (credit @51-xinyu)
* 16389 (credit @liding58)
* 16203 (credit @liding58)
* 16133 (credit @liding58)
* 14315 (credit @liding58)
* 14199
* 14161
* 13909
* 13871
* 13655
* 13639
* 13487
* 13341
* 13331
* 11633
* 11581 (成功连接但会随后渲染进程 crash，请自行测试)

</details>

如何使用自动偏移检测：添加 `--auto-detect` 命令行参数。当前仅支持 Windows x86_64，且尚未测试稳定性

如何调试微信内置浏览器页面：参见 [EXTENSION.md](EXTENSION.md)。注意，目前该方法仅有基础调试功能

如何检查版本：打开任务管理器，找到 WeChatAppEx 进程，右键，打开文件所在的位置，检查在 `RadiumWMPF` 和 `extracted` 之间的数字。

如何适配到其他版本：参见 [ADAPTATION.md](ADAPTATION.md)。另外，你也可以提交版本适配的 Issue，我会尝试适配该版本如果我有相应的版本的 binary。仅更新版本的适配请求会被考虑

如何更新到最新的 WMPF 版本（微信版本 > 4.x）：官网 `pc.weixin.qq.com` 下载最新版微信。最新版 WMPF 会随新版安装包被一同安装。

如何更新到最新的 WMPF 版本（微信版本 < 4.x）：搜索框输入 `:showcmdwnd`（不要按回车触发搜索）弹出命令窗口，输入 `/plugin set_grayvalue=202&check_update_force` 并回车等待更新（如果有新版本）。重启微信以生效。

### Linux (x86_64) 支持

**支持的 WMPF 版本：**

* 25806 (最新, credit @Redbeanw44602)
* 25665 (credit @Redbeanw44602)
* 14978 (credit @Redbeanw44602)
* 14910 (credit, @CCLL-0x01)

### macOS (arm64) 支持

**支持的 WMPF 版本：**

* 270627 (最新)
* 270416
* 269136

如何检查版本：

```bash
# 查看版本字符串的数字
grep CFBundleVersion -A 1 "/Applications/WeChat.app/Contents/MacOS/WeChatAppEx.app/Contents/Info.plist"
```

## 准备

* node.js (需要至少 LTS v22)
    - yarn 包管理器
* 基于的 chromium 浏览器，例如 Chrome, Edge, 等等

## 使用

**第 1 步** 克隆并安装依赖

```bash
git clone https://github.com/evi0s/WMPFDebugger
cd WMPFDebugger
yarn
```

**第 2 步** 运行 `src/index.ts`。该命令会启动调试服务器和 CDP 代理服务器，同时相关 hook 代码也会被自动注入到小程序运行时中

```bash
npx tsx src/index.ts
```

**第 3 步** 打开任意你想调试的小程序

**第 4 步** 打开浏览器，访问 `devtools://devtools/bundled/inspector.html?ws=127.0.0.1:62000` 即可。你也可以用 `--cdp-port` 将 CDP 端口（在例子中为 62000）修改到任意其他端口

如果同时运行了多个小程序，上面的链接打开的是最后启动的那个。每个小程序也有自己的链接 `ws=127.0.0.1:62000/<appid>`，小程序连接时会打印在日志中

## 插件

调试器可以通过插件扩展，例如让脚本或 AI Agent 操作小程序。安装到 `~/.wmpfdebugger/plugins` 的插件会被自动加载：

```bash
npm install --prefix ~/.wmpfdebugger/plugins <plugin>
```

官方插件在 [WMPFDebugger-Plugins](https://github.com/evi0s/WMPFDebugger-Plugins) 仓库中维护。详细说明以及如何编写插件，参见 [PLUGIN.zh.md](PLUGIN.zh.md)

## 预编译版本

如果不想配置 node.js 环境，可以在 [releases](https://github.com/evi0s/WMPFDebugger/releases) 页面下载打包好的单可执行文件，支持 Windows (x64)、Linux (x64) 和 macOS (arm64)。下载并解压对应平台的文件，直接运行即可代替第 1 步和第 2 步：

```bash
./wmpfdebugger
```

可执行文件的参数与 `src/index.ts` 一致，支持的 WMPF 版本与其构建时的 commit 一致。

在 macOS 上，需要先移除下载文件的隔离属性：

```bash
xattr -d com.apple.quarantine ./wmpfdebugger
```

如需自行构建当前平台的可执行文件，运行 `yarn build`，产物在 `dist` 目录中。

## 截图

![Console in DevTools](screenshots/console.png)

![Sources in DevTools](screenshots/sources.png)

## 常见问题

参见 [FAQ.zh.md](FAQ.zh.md)

在提出新 Issue 前请**务必**阅读 FAQ。
如果新 Issue 与 FAQ 中已有的问题重复，该 Issue 会被直接关闭且不会作出任何回复

## 许可证与署名

WMPFDebugger 使用 **GNU General Public License v2.0（GPLv2）** 许可证发布。

如果你重新分发、修改或发布本项目的衍生版本，你**必须遵守 GPLv2 的相关要求**，包括保留适用的版权及许可证声明，并在分发受 GPLv2 约束的二进制文件或修改版本时履行相应的源代码提供义务。

请**不要删除项目中已有的署名及贡献者信息**。如果你的项目基于 WMPFDebugger 或由其衍生而来，我们也希望你能够明确注明 **WMPFDebugger 及其贡献者** 为上游项目及原始贡献来源。

> **遵守 GPLv2 是许可证所规定的义务；GPLv2 法定要求之外的署名，则是我们出于尊重所有贡献者工作的诚挚请求。**


## 免责声明

**本库只能作为学习用途，造成的任何问题与本库开发者无关，如侵犯到你的权益，请联系删除**

该程序以 GPLv2 许可证开源，参考许可证第十一及十二条：

本程序为免费授权，故在适用法律范围内不提供品质担保。除非另作书面声明，版权持有人及其他程序提供者“概”不提供任何显式或隐式的品质担保，品质担保所指包括而不仅限于有经济价值和适合特定用途的保证。全部风险，如程序的质量和性能问题，皆由你承担。若程序出现缺陷，你将承担所有必要的修复和更正服务的费用

除非适用法律或书面协议要求，任何版权持有人或本程序按本协议可能存在的第三方修改和再发布者，都不对你的损失负有责任，包括由于使用或者不能使用本程序造成的任何一般的、特殊的、偶发的或重大的损失（包括而不仅限于数据丢失、数据失真、你或第三方的后续损失、其他程序无法与本程序协同运作），即使那些人声称会对此负责


此外，在 `src/third-party` 中，所有代码从微信开发者工具提取，因此腾讯控股有限公司拥有对该代码的所有版权
