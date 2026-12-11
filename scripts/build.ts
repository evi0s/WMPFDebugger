// build a single executable for the current platform: dist/wmpfdebugger[.exe]
// usage: npx tsx scripts/build.ts
//
// this is a node.js single executable application: the node binary running
// this script, plus the bundled src/ and the resources of this platform
import { execFileSync } from "node:child_process";
import { promises } from "node:fs";
import path from "node:path";
import { build, Plugin } from "esbuild";

import { collect_resources, RESOURCES_ASSET } from "../src/resources";
import { ADDON_ASSET } from "../src/sea/bindings";

const { inject } = require("postject");

const projectRoot = path.join(__dirname, "..");
const dist = path.join(projectRoot, "dist");
const executable = path.join(
    dist,
    process.platform === "win32" ? "wmpfdebugger.exe" : "wmpfdebugger",
);

// the modules extracted from wechatdevtools receive `require` as a parameter,
// which hides their dependencies from the bundler: unwrap it
const thirdParty: Plugin = {
    name: "third-party",
    setup(build) {
        build.onLoad({ filter: /[\\/]third-party[\\/].+\.js$/ }, async (args) => {
            const source = (await promises.readFile(args.path)).toString();
            const contents = source
                .replace("function(require, directRequire) {", "function(directRequire) {")
                .replace(/\}\(require, require\)\s*$/, "}(require)");
            if (source.includes("directRequire") && contents === source) {
                throw new Error(`unexpected module wrapper: ${args.path}`);
            }
            return { contents };
        });
    },
};

const codesign = (...args: string[]) => {
    if (process.platform === "darwin") {
        execFileSync("codesign", [...args, executable], { stdio: "inherit" });
    }
};

const main = async () => {
    await promises.rm(dist, { recursive: true, force: true });
    await promises.mkdir(dist);

    // hook script, auto-detect script and version configs
    const resources = path.join(dist, RESOURCES_ASSET);
    await promises.writeFile(
        resources,
        JSON.stringify(await collect_resources(projectRoot)),
    );

    // src/ and its dependencies
    const bundle = path.join(dist, "index.js");
    // <frida>/build/src/frida.js
    const fridaRoot = path.join(require.resolve("frida"), "../../..");
    await build({
        entryPoints: [path.join(projectRoot, "src/index.ts")],
        outfile: bundle,
        bundle: true,
        platform: "node",
        format: "cjs",
        // the native addon cannot be bundled, load it from the assets
        alias: { bindings: path.join(projectRoot, "src/sea/bindings.ts") },
        plugins: [thirdParty],
        define: {
            FRIDA_VERSION: JSON.stringify(
                require(path.join(fridaRoot, "package.json")).version,
            ),
        },
    });

    const blob = path.join(dist, "sea.blob");
    const seaConfig = path.join(dist, "sea-config.json");
    await promises.writeFile(
        seaConfig,
        JSON.stringify({
            main: bundle,
            output: blob,
            disableExperimentalSEAWarning: true,
            assets: {
                [RESOURCES_ASSET]: resources,
                [ADDON_ASSET]: path.join(fridaRoot, "build/frida_binding.node"),
            },
        }),
    );
    execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], {
        stdio: "inherit",
    });

    await promises.copyFile(process.execPath, executable);
    codesign("--remove-signature");
    await inject(executable, "NODE_SEA_BLOB", await promises.readFile(blob), {
        sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
        machoSegmentName: "NODE_SEA",
    });
    codesign("--sign", "-");

    for (const file of [resources, bundle, blob, seaConfig]) {
        await promises.rm(file);
    }
    const size = (await promises.stat(executable)).size;
    console.log(`[build] ${executable} (${(size / 1048576).toFixed(1)} MiB)`);
};

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
