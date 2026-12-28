import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { MiniApp, Plugin, PluginContext } from "../plugin-api";
import { CliOptions } from "./cli";
import { Logger } from "./logger";
import { DebugServer } from "./miniapp";

const { version } = require("../package.json");

const API_VERSION = 1;
const TEARDOWN_TIMEOUT = 3000;

// an npm project: `npm install --prefix ~/.wmpfdebugger/plugins <plugin>`
const PLUGIN_ROOT = path.join(os.homedir(), ".wmpfdebugger", "plugins");

// plugins installed in PLUGIN_ROOT
const installed_plugins = (): string[] => {
    try {
        const manifest = JSON.parse(
            readFileSync(path.join(PLUGIN_ROOT, "package.json")).toString(),
        );
        return Object.keys(manifest.dependencies ?? {});
    } catch (e) {
        return [];
    }
};

// a file, a package directory, or a package of the current directory or
// of PLUGIN_ROOT
const resolve_plugin = (specifier: string): string => {
    const candidates = [
        [process.cwd(), path.resolve(specifier)],
        [process.cwd(), specifier],
        [PLUGIN_ROOT, specifier],
    ];
    for (const [root, request] of candidates) {
        try {
            return createRequire(path.join(root, "noop.js")).resolve(request);
        } catch (e) {
            // try the next one
        }
    }
    throw new Error(`[plugin] plugin not found: ${specifier}`);
};

const validate_plugin = (plugin: Plugin, specifier: string) => {
    const fail = (reason: string): never => {
        throw new Error(`[plugin] invalid plugin ${specifier}: ${reason}`);
    };

    if (typeof plugin !== "object" || plugin === null) {
        fail("the default export is not a plugin object");
    }
    if (typeof plugin.name !== "string" || !/^[a-z][a-z0-9-]*$/.test(plugin.name)) {
        fail("name has to match [a-z][a-z0-9-]*");
    }
    if (plugin.apiVersion !== API_VERSION) {
        fail(
            `it targets plugin API ${plugin.apiVersion}, ` +
                `this debugger provides plugin API ${API_VERSION}`,
        );
    }
    if (plugin.lazyAttach !== undefined && typeof plugin.lazyAttach !== "boolean") {
        fail("lazyAttach is not a boolean");
    }
    for (const hook of ["setup", "onMiniAppConnected", "teardown"] as const) {
        if (plugin[hook] !== undefined && typeof plugin[hook] !== "function") {
            fail(`${hook} is not a function`);
        }
    }
    for (const [name, option] of Object.entries(plugin.options ?? {})) {
        if (name !== plugin.name && !name.startsWith(`${plugin.name}-`)) {
            fail(`option ${name} has to be named ${plugin.name}-...`);
        }
        if (option.type !== "string" && option.type !== "boolean") {
            fail(`option ${name} has to be a string or a boolean`);
        }
    }
};

const load_plugins = async (
    specifiers: string[],
    autoload: boolean,
): Promise<Plugin[]> => {
    const plugins: Plugin[] = [];
    for (const specifier of [
        ...(autoload ? installed_plugins() : []),
        ...specifiers,
    ]) {
        const module = await import(pathToFileURL(resolve_plugin(specifier)).href);
        // `export default`, `module.exports =` or a transpiled `exports.default =`
        const plugin: Plugin = module.default?.default ?? module.default;
        validate_plugin(plugin, specifier);
        if (plugins.some((other) => other.name === plugin.name)) {
            throw new Error(`[plugin] plugin loaded twice: ${plugin.name}`);
        }
        plugins.push(plugin);
    }
    return plugins;
};

type PluginHost = {
    teardown: () => Promise<void>;
};

const start_plugins = async (
    plugins: Plugin[],
    options: CliOptions,
    logger: Logger,
    wmpf: PluginContext["wmpf"] | (() => PluginContext["wmpf"]),
    debugServer: DebugServer,
    ensureAttached?: PluginContext["ensureAttached"],
): Promise<PluginHost> => {
    const getWmpf = typeof wmpf === "function" ? wmpf : () => wmpf;
    for (const plugin of plugins) {
        const prefix = `[plugin:${plugin.name}]`;
        const context: PluginContext = {
            version,
            options: Object.fromEntries(
                Object.keys(plugin.options ?? {}).map((name) => [
                    name,
                    options.pluginOptions[name],
                ]),
            ),
            logger: {
                info: (...messages) => logger.info(prefix, ...messages),
                error: (...messages) => logger.error(prefix, ...messages),
                debug: (...messages) => logger.main_debug(prefix, ...messages),
            },
            get wmpf() {
                return getWmpf();
            },
            ...(ensureAttached !== undefined ? { ensureAttached } : {}),
            get miniapps() {
                return [...debugServer.miniapps];
            },
        };
        try {
            await plugin.setup?.(context);
        } catch (e) {
            logger.error(`${prefix} setup failed`);
            throw e;
        }
        logger.info(`${prefix} loaded`);
    }

    // a failing hook only concerns the plugin it belongs to
    const call_hook = async (
        plugin: Plugin,
        hook: () => unknown,
        expected = () => false,
    ) => {
        try {
            await hook();
        } catch (e) {
            const log = expected() ? logger.main_debug : logger.error;
            log(`[plugin:${plugin.name}]`, e);
        }
    };

    const connected = (miniapp: MiniApp) => {
        for (const plugin of plugins) {
            void call_hook(
                plugin,
                () => plugin.onMiniAppConnected?.(miniapp),
                // nothing to report if the miniapp left while the hook ran
                () => miniapp.closed,
            );
        }
    };
    debugServer.miniapps.forEach(connected);
    debugServer.onMiniApp(connected);

    return {
        teardown: async () => {
            for (const plugin of [...plugins].reverse()) {
                await Promise.race([
                    call_hook(plugin, () => plugin.teardown?.()),
                    new Promise((resolve) =>
                        setTimeout(resolve, TEARDOWN_TIMEOUT).unref(),
                    ),
                ]);
            }
        },
    };
};

export { PluginHost, PLUGIN_ROOT, load_plugins, start_plugins };
