// packaged builds only: replaces the `bindings` package, see scripts/build.ts
// frida's native addon is carried as an asset, and has to be on disk to be loaded
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRawAsset } from "node:sea";

const ADDON_ASSET = "frida_binding.node";

// replaced at build time
declare const FRIDA_VERSION: string;

const bindings = () => {
    const addon = new Uint8Array(getRawAsset(ADDON_ASSET) as ArrayBuffer);
    const cacheRoot = path.join(os.homedir(), ".wmpfdebugger");
    const addonPath = path.join(
        cacheRoot,
        `frida-${FRIDA_VERSION}-${process.platform}-${process.arch}.node`,
    );

    // extract once and reuse
    if (
        !fs.existsSync(addonPath) ||
        fs.statSync(addonPath).size !== addon.byteLength
    ) {
        fs.mkdirSync(cacheRoot, { recursive: true });
        const tempPath = `${addonPath}.${process.pid}`;
        fs.writeFileSync(tempPath, addon);
        fs.renameSync(tempPath, addonPath);
    }

    const addonModule = { exports: {} };
    process.dlopen(addonModule, addonPath);
    return addonModule.exports;
};

export { ADDON_ASSET };
export default bindings;
