# @wmpfdebugger/plugin-api

Type definitions of the [WMPFDebugger](https://github.com/evi0s/WMPFDebugger) plugin API.

```bash
npm install --save-dev @wmpfdebugger/plugin-api
```

```ts
import type { Plugin } from "@wmpfdebugger/plugin-api";

const plugin: Plugin = {
    name: "hello",
    apiVersion: 1,

    async onMiniAppConnected(miniapp) {
        const cdp = await miniapp.connect();
        await cdp.send("Runtime.evaluate", { expression: "console.log('hello')" });
    },
};

export default plugin;
```

This package contains types only: a plugin has no runtime dependency on the debugger. The major version of this package is the `apiVersion` of the plugin API.

How plugins work, and how to write one: [PLUGIN.md](https://github.com/evi0s/WMPFDebugger/blob/main/PLUGIN.md) | [中文](https://github.com/evi0s/WMPFDebugger/blob/main/PLUGIN.zh.md)
