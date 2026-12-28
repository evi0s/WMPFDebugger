import { parse_cli_options, parse_plugin_selection } from "./cli";
import { start_cdp_proxy } from "./cdp-proxy";
import { start_frida, WmpfSession } from "./frida";
import { create_logger } from "./logger";
import { start_debug_server } from "./miniapp";
import { load_plugins, start_plugins } from "./plugins";

const DETACHED_WMPF = { pid: 0, version: 0 } as const;
// ports stay up while a tool just ran, or a CDP / miniapp client is connected
const IDLE_RELEASE_MS = 60_000;

const main = async () => {
    const selection = parse_plugin_selection();
    const plugins = await load_plugins(selection.plugins, selection.autoload);
    const options = parse_cli_options(plugins);
    const logger = create_logger(options);

    const lazyAttach =
        options.lazyAttach ||
        (plugins.length > 0 && plugins.every((plugin) => plugin.lazyAttach === true));
    const onFailure = lazyAttach ? "throw" : "exit";

    const debugServer = start_debug_server(options, logger, onFailure);
    const proxy = start_cdp_proxy(options, logger, debugServer, onFailure);

    let shuttingDown = false;
    let activeWmpf: WmpfSession | undefined;
    let attaching: Promise<WmpfSession> | undefined;
    let users = 0;
    let lastUse = 0;
    // set when the last miniapp or CDP client disconnects, so release waits
    // a full idle period after that moment instead of the next timer tick
    let lastDisconnectAt = 0;
    let prevClients = 0;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let clientWatch: ReturnType<typeof setInterval> | undefined;
    let gate: Promise<void> = Promise.resolve();

    const enqueue = (fn: () => Promise<void>) => {
        const run = gate.then(fn, fn);
        gate = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    };

    const clients = () => debugServer.connectionCount() + proxy.connectionCount();

    const scheduleIdle = (delay = IDLE_RELEASE_MS) => {
        if (!lazyAttach) {
            return;
        }
        if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
        }
        idleTimer = setTimeout(() => {
            idleTimer = undefined;
            void releaseIfIdle();
        }, delay);
        idleTimer.unref();
    };

    const noteUse = () => {
        lastUse = Date.now();
        if (lazyAttach && (debugServer.isListening() || proxy.isListening())) {
            scheduleIdle();
        }
    };

    const stopClientWatch = () => {
        if (clientWatch !== undefined) {
            clearInterval(clientWatch);
            clientWatch = undefined;
        }
        prevClients = 0;
    };

    // Notice the moment the last client leaves, then wait a full idle period.
    const armClientWatch = () => {
        if (!lazyAttach || clientWatch !== undefined) {
            return;
        }
        prevClients = clients();
        clientWatch = setInterval(() => {
            const connected = clients();
            if (prevClients > 0 && connected === 0) {
                lastDisconnectAt = Date.now();
                scheduleIdle();
            }
            prevClients = connected;
        }, 1000);
        clientWatch.unref();
    };

    const detachWmpf = async (target: WmpfSession) => {
        if (target.script !== undefined) {
            await target.script.unload().catch(() => {});
        }
        await target.session.detach().catch(() => {});
    };

    const openServers = async () => {
        if (debugServer.isListening() && proxy.isListening()) {
            return;
        }
        await debugServer.listen();
        try {
            await proxy.listen();
        } catch (error) {
            debugServer.close();
            throw error;
        }
        armClientWatch();
    };

    const releaseServers = async () => {
        if (activeWmpf !== undefined) {
            const current = activeWmpf;
            activeWmpf = undefined;
            await detachWmpf(current);
        }
        stopClientWatch();
        proxy.close();
        debugServer.close();
        logger.info(
            `[server] idle; released ports ${options.debugPort} and ${options.cdpPort}`,
        );
    };

    const releaseIfIdle = () =>
        enqueue(async () => {
            if (shuttingDown || !lazyAttach) {
                return;
            }
            if (!debugServer.isListening() && !proxy.isListening()) {
                return;
            }
            const connected = clients();
            const quietSince = Math.max(lastUse, lastDisconnectAt);
            const remain = IDLE_RELEASE_MS - (Date.now() - quietSince);
            if (
                users > 0 ||
                attaching !== undefined ||
                connected > 0 ||
                remain > 0
            ) {
                scheduleIdle(connected > 0 ? IDLE_RELEASE_MS : Math.max(remain, 1000));
                return;
            }
            await releaseServers();
        });

    const ensureAttached = async () => {
        if (shuttingDown) {
            throw new Error("[frida] debugger is shutting down");
        }
        users++;
        noteUse();
        try {
            await enqueue(async () => {
                if (shuttingDown) {
                    throw new Error("[frida] debugger is shutting down");
                }
                await openServers();
                noteUse();
            });
            if (activeWmpf !== undefined && !activeWmpf.session.isDetached()) {
                return { pid: activeWmpf.pid, version: activeWmpf.version };
            }
            activeWmpf = undefined;
            if (attaching === undefined) {
                attaching = (async () => {
                    const created = await start_frida(options, logger);
                    if (shuttingDown) {
                        await detachWmpf(created);
                        throw new Error("[frida] debugger is shutting down");
                    }
                    created.session.detached.connect((reason) => {
                        if (activeWmpf?.session === created.session) {
                            activeWmpf = undefined;
                            if (!shuttingDown) {
                                logger.info(
                                    `[frida] session detached (${reason}); will re-attach on demand`,
                                );
                            }
                        }
                    });
                    if (created.session.isDetached()) {
                        await detachWmpf(created);
                        throw new Error("[frida] session detached during attach");
                    }
                    activeWmpf = created;
                    return created;
                })().finally(() => {
                    attaching = undefined;
                });
            }
            const attached = await attaching;
            noteUse();
            return { pid: attached.pid, version: attached.version };
        } finally {
            users--;
        }
    };

    if (lazyAttach) {
        logger.info(
            "[server] lazy ports; " +
                `${options.debugPort}/${options.cdpPort} open on the first tool call`,
        );
    } else {
        await ensureAttached();
    }

    const pluginHost = await start_plugins(
        plugins,
        options,
        logger,
        () =>
            activeWmpf !== undefined
                ? { pid: activeWmpf.pid, version: activeWmpf.version }
                : DETACHED_WMPF,
        debugServer,
        ensureAttached,
    );

    const shutdown = async () => {
        if (shuttingDown) {
            process.exit(1);
        }
        shuttingDown = true;
        if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
        }
        stopClientWatch();
        logger.info("[server] shutting down...");
        await pluginHost.teardown();
        debugServer.close();
        proxy.close();
        if (attaching !== undefined) {
            await Promise.race([
                attaching.catch(() => undefined),
                new Promise((resolve) => setTimeout(resolve, 2000).unref()),
            ]);
        }
        if (activeWmpf !== undefined) {
            const current = activeWmpf;
            activeWmpf = undefined;
            await detachWmpf(current);
        }
        process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
};

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
