# Plugins

[English](PLUGIN.md) | [中文](PLUGIN.zh.md)

Everything that talks CDP to a miniapp (an MCP server, script injection, automation, ...) is a plugin, not part of the debugger. A plugin runs inside the debugger process and gets:

* **lifecycle hooks**: the debugger started, a miniapp connected, the debugger shuts down
* **CDP connections** to every miniapp, each one an isolated CDP session of its own
* its own **command line options**

The whole API is [`plugin-api/index.d.ts`](plugin-api/index.d.ts), it is short and it is the reference. You can also point your agent at this document and let it write the plugin you need.

## Using plugins

Plugins live in `~/.wmpfdebugger/plugins`, an ordinary npm project. Whatever is installed there is loaded on startup, with both the prebuilt binaries and the source checkout:

```bash
npm install --prefix ~/.wmpfdebugger/plugins <plugin>
npm uninstall --prefix ~/.wmpfdebugger/plugins <plugin>
```

`<plugin>` is anything npm can install: a package name, a git repository or a local folder. Other package managers work as well, as long as they maintain `package.json` and `node_modules` in that folder (Yarn Plug'n'Play does not):

```bash
npm install --prefix ~/.wmpfdebugger/plugins github:<user>/<repo>
npm install --prefix ~/.wmpfdebugger/plugins /path/to/plugin
yarn --cwd ~/.wmpfdebugger/plugins add <plugin>
```

| | |
|---|---|
| `--plugin <plugin>` | Load one more plugin: a `.js` / `.mjs` / `.ts` file, a package directory, or a package of the current directory or of `~/.wmpfdebugger/plugins`. Repeatable |
| `--no-plugins` | Do not load the installed plugins (`--plugin` still works) |
| `--help` | Also lists the options of all loaded plugins |

There are two kinds of plugins:

* **Official plugins** are published as `@wmpfdebugger/<name>` and maintained in [WMPFDebugger-Plugins](https://github.com/evi0s/WMPFDebugger-Plugins).
* **Community plugins** are published by their authors, usually as `wmpfdebugger-plugin-<name>`. They are listed in the same repository.

**A plugin has the same privileges as the debugger itself: it can do everything you can do on your machine. Community plugins are not reviewed by this project, being listed is not an endorsement. Only install plugins you trust!**

## Writing a plugin

A plugin is a node.js module whose default export is a plugin object:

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

[`@wmpfdebugger/init-script`](https://github.com/evi0s/WMPFDebugger-Plugins/tree/main/init-script) is a complete plugin with an option, events and logging.

### Lifecycle

| Hook | When | If it fails |
|---|---|---|
| `setup(context)` | Once, after the debug server is up and WMPF is hooked. Plugins are set up one after another | The debugger does not start |
| `onMiniAppConnected(miniapp)` | For every miniapp that connects, including the ones that connected before `setup` returned | Logged, nothing else is affected |
| `teardown()` | Once, on shutdown, in reverse order. Has 3 seconds | Logged |

### Miniapps

* Every miniapp has a debug connection of its own. Several miniapps can be connected at the same time.
* **A miniapp opens a new debug connection whenever it loads a page**, and drops the one it had. The debugger takes care of that: it stays the same `MiniApp`, and its CDP connections go on with everything they have set up.
* A miniapp that is closed and opened again is a new one. The old `MiniApp` closes (`closed`, `onClose`) together with all of its CDP connections, 3 seconds after its runtime left, and `onMiniAppConnected` is called with a new `MiniApp` that has the same `appId`. Keep state per `MiniApp` object, and expect `send` to reject when the miniapp leaves. An `onMiniAppConnected` that fails because its miniapp left is not reported as an error.
* `miniapp.target` is the page of the miniapp (`AppIndex`). Other pages of the embedded browser can be reached with `Target.getTargets` and `Target.attachToTarget` (`flatten: true`), see [EXTENSION.md](EXTENSION.md).

### CDP connections

`miniapp.connect()` is the equivalent of one DevTools window: a CDP session on the page of the miniapp.

* Sessions are isolated. `Runtime.enable`, breakpoints, `Network.enable` etc. of one connection do not affect DevTools or other plugins, and nobody sees the traffic of anybody else. There are no message ids to manage.
* `send(method, params)` resolves with the `result` of the command and rejects with a `CdpError` (`code`, `message`, `data`).
* `onEvent(listener)` receives the events of the connection. Events and commands of child sessions (workers, other pages) carry their `sessionId`.
* If the miniapp runtime cannot create sessions (not seen so far), the debugger says so in its log and all connections share one session, as it used to be before plugins.

### Output

The debugger logs to stderr only. stdout belongs to the plugins, which makes stdio transports possible. Use `context.logger` for everything a human should read.

### Options

Options are declared in `plugin.options` and have to be named after the plugin: `hello` or `hello-<something>` for the plugin `hello`. Values arrive in `context.options`.

### Distribution

* Publish to npm, CommonJS or ES module, with the plugin object as the default export of the package entry. No runtime dependency on the debugger is needed or possible: `@wmpfdebugger/plugin-api` contains types only (`devDependencies`).
* Name the package `wmpfdebugger-plugin-<name>` (or `@<you>/wmpfdebugger-plugin-<name>`). The `@wmpfdebugger` scope is reserved for the official plugins. The license of your plugin is your choice.
* To have your plugin listed, open a pull request that adds it to the list in [WMPFDebugger-Plugins](https://github.com/evi0s/WMPFDebugger-Plugins). The plugin itself stays in your own repository. Fixes and improvements to the official plugins are welcome there as well.
* A plugin can also be installed straight from its git repository, without npm. For that, the root of the repository has to be the package, and the JavaScript that `main` points to has to be committed.
* The prebuilt binaries are node.js single executables: a plugin can use everything node.js has, and its own dependencies are resolved from its `node_modules` as usual. Native addons have to match the node.js version of the binary.
* TypeScript files are loaded directly by the source checkout (`tsx`). The prebuilt binaries only strip types, so ship JavaScript.

### Compatibility

`apiVersion` is the contract. Within one version the debugger only adds optional things, so a plugin written for version 1 keeps working with every debugger that provides version 1:

* objects passed to a plugin may gain members, ignore what you do not know
* new hooks are optional
* if you need something that was added later, check that it exists before using it

A debugger refuses to load a plugin with an `apiVersion` it does not provide. The major version of `@wmpfdebugger/plugin-api` is the `apiVersion`.
