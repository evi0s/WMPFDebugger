import path from "node:path";
import { isSea } from "node:sea";
import { parseArgs, ParseArgsConfig } from "node:util";

import type { Plugin } from "../plugin-api";

type CliOptions = {
    debugPort: number;
    cdpPort: number;
    debugMain: boolean;
    debugFrida: boolean;
    autoDetect: boolean;
    lazyAttach: boolean;
    // values of the options declared by plugins, by option name
    pluginOptions: Record<string, string | boolean | undefined>;
};

type ArgOptions = NonNullable<ParseArgsConfig["options"]>;

const CORE_OPTIONS = {
    "debug-port": { type: "string" },
    "cdp-port": { type: "string" },
    "debug-main": { type: "boolean" },
    "debug-frida": { type: "boolean" },
    "auto-detect": { type: "boolean" },
    "lazy-attach": { type: "boolean" },
    plugin: { type: "string", multiple: true },
    "no-plugins": { type: "boolean" },
    help: { type: "boolean", short: "h" },
} as const satisfies ArgOptions;

// default debugging port, do not change
const DEBUG_PORT = 9421;
// CDP port, change to whatever you like
// use this port by navigating to devtools://devtools/bundled/inspector.html?ws=127.0.0.1:${CDP_PORT}
const CDP_PORT = 62000;

const print_help = (plugins: Plugin[]) => {
    const command = isSea()
        ? path.basename(process.execPath)
        : "npx tsx src/index.ts";
    console.log(`Usage: ${command} [options]

Options:
  --debug-port <port>  Remote debug server port (default: ${DEBUG_PORT})
  --cdp-port <port>    CDP proxy server port (default: ${CDP_PORT})
  --debug-main         Output main process debug messages
  --debug-frida        Output Frida client messages
  --auto-detect        Automatically detect hook offsets (Windows x64)
  --lazy-attach        Defer WMPF attach and debug ports until a plugin asks
  --plugin <plugin>    Load a plugin, a file or a package (repeatable)
  --no-plugins         Do not load the installed plugins
  -h, --help           Show this help message`);

    for (const plugin of plugins) {
        const options = Object.entries(plugin.options ?? {});
        if (options.length === 0) continue;
        console.log(`\nOptions of plugin ${plugin.name}:`);
        for (const [name, option] of options) {
            const flag = `--${name}${option.type === "string" ? " <value>" : ""}`;
            const fallback =
                option.default === undefined || option.default === false
                    ? ""
                    : ` (default: ${option.default})`;
            console.log(`  ${flag.padEnd(20)} ${option.description}${fallback}`);
        }
    }
};

const parse_port = (
    name: string,
    value: string | undefined,
    defaultValue: number,
) => {
    if (value === undefined) {
        return defaultValue;
    }

    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`[main] invalid ${name}: ${value}`);
    }

    return port;
};

// which plugins to load: has to be known before the plugins can tell us
// about their own options, so everything else is ignored here
const parse_plugin_selection = () => {
    const { values } = parseArgs({
        options: {
            plugin: CORE_OPTIONS.plugin,
            "no-plugins": CORE_OPTIONS["no-plugins"],
        },
        strict: false,
    });

    return {
        plugins: (values.plugin ?? []).filter(
            (plugin): plugin is string => typeof plugin === "string",
        ),
        autoload: values["no-plugins"] !== true,
    };
};

const parse_cli_options = (plugins: Plugin[]): CliOptions => {
    const pluginArgs: ArgOptions = {};
    for (const plugin of plugins) {
        for (const [name, option] of Object.entries(plugin.options ?? {})) {
            if (name in CORE_OPTIONS || name in pluginArgs) {
                throw new Error(
                    `[plugin] option --${name} of plugin ${plugin.name} is already taken`,
                );
            }
            pluginArgs[name] = { type: option.type, default: option.default };
        }
    }

    const { values } = parseArgs({
        options: { ...pluginArgs, ...CORE_OPTIONS },
        allowPositionals: false,
    });

    if (values.help) {
        print_help(plugins);
        process.exit(0);
    }

    return {
        debugPort: parse_port("--debug-port", values["debug-port"], DEBUG_PORT),
        cdpPort: parse_port("--cdp-port", values["cdp-port"], CDP_PORT),
        debugMain: values["debug-main"] ?? false,
        debugFrida: values["debug-frida"] ?? false,
        autoDetect: values["auto-detect"] ?? false,
        lazyAttach: values["lazy-attach"] ?? false,
        pluginOptions: Object.fromEntries(
            Object.keys(pluginArgs).map((name) => [
                name,
                (values as Record<string, string | boolean | undefined>)[name],
            ]),
        ),
    };
};

export { CliOptions, parse_plugin_selection, parse_cli_options };
