import { parse_cli_options, parse_plugin_selection } from "./cli";
import { start_cdp_proxy } from "./cdp-proxy";
import { start_frida } from "./frida";
import { create_logger } from "./logger";
import { start_debug_server } from "./miniapp";
import { load_plugins, start_plugins } from "./plugins";

const main = async () => {
    const selection = parse_plugin_selection();
    const plugins = await load_plugins(selection.plugins, selection.autoload);
    const options = parse_cli_options(plugins);
    const logger = create_logger(options);

    const debugServer = start_debug_server(options, logger);
    const proxyWss = start_cdp_proxy(options, logger, debugServer);
    const wmpf = await start_frida(options, logger);
    const pluginHost = await start_plugins(
        plugins,
        options,
        logger,
        { pid: wmpf.pid, version: wmpf.version },
        debugServer,
    );

    let shuttingDown = false;
    const shutdown = async () => {
        if (shuttingDown) {
            process.exit(1);
        }
        shuttingDown = true;
        logger.info("[server] shutting down...");
        await pluginHost.teardown();
        debugServer.close();
        proxyWss.close();
        await wmpf.session.detach();
        process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
};

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
