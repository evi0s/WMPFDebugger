import { promises } from "node:fs";
import path from "node:path";
import { getAsset, isSea } from "node:sea";
import * as frida from "frida";

// the platform hook script owns the config schema, see frida/hook/common/config.ts
type HookConfig = { Version: number } & Record<string, unknown>;

// everything under frida/ that belongs to the current platform
type Resources = {
    // bundled frida/hook/<platform>.ts
    hook: string;
    // frida/autodetect/<platform>.js
    autodetect?: string;
    // frida/config/<platform>/addresses.<version>.json, by version
    configs: Record<string, HookConfig>;
};

const RESOURCES_ASSET = "resources.json";

// collect resources from the source tree
const collect_resources = async (projectRoot: string): Promise<Resources> => {
    const fridaRoot = path.join(projectRoot, "frida");

    let hook: string;
    try {
        hook = await new frida.Compiler().build(
            path.join(fridaRoot, "hook", `${process.platform}.ts`),
            {
                projectRoot,
                typeCheck: frida.TypeCheckMode.None,
                sourceMaps: frida.SourceMaps.Omitted,
            },
        );
    } catch (e) {
        throw new Error(`[frida] unable to build hook script: ${e}`);
    }

    const autodetect = await promises
        .readFile(path.join(fridaRoot, "autodetect", `${process.platform}.js`))
        .then((content) => content.toString())
        .catch(() => undefined);

    const configs: Resources["configs"] = {};
    const configRoot = path.join(fridaRoot, "config", process.platform);
    for (const file of await promises.readdir(configRoot)) {
        const config: HookConfig = JSON.parse(
            (await promises.readFile(path.join(configRoot, file))).toString(),
        );
        configs[config.Version] = config;
    }

    return { hook, autodetect, configs };
};

// packaged builds carry the resources as an asset, see scripts/build.ts
const load_resources = async (): Promise<Resources> =>
    isSea()
        ? JSON.parse(getAsset(RESOURCES_ASSET, "utf8"))
        : collect_resources(path.join(__dirname, ".."));

export {
    HookConfig,
    Resources,
    RESOURCES_ASSET,
    collect_resources,
    load_resources,
};
