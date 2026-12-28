import * as frida from "frida";

import { platform } from "./platform";
import { CliOptions } from "./cli";
import { Logger } from "./logger";
import { load_resources, HookConfig } from "./resources";

const AUTO_DETECT_TIMEOUT_MS = 15_000;

const autoDetectConfig = async (
    session: frida.Session,
    detectorContent: string | undefined,
    wmpfVersion: number,
): Promise<HookConfig> => {
    if (detectorContent === undefined) {
        throw new Error("[frida] auto-detect script not found");
    }

    const detector = await session.createScript(detectorContent);
    let onMessage: frida.ScriptMessageHandler | undefined;
    let onDetached: frida.SessionDetachedHandler | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const detectedConfig = new Promise<Omit<HookConfig, "Version">>(
        (resolve, reject) => {
            onMessage = (message: frida.Message) => {
                if (message.type === "error") {
                    reject(
                        new Error(
                            `[frida] auto-detect failed: ${message.description}`,
                        ),
                    );
                    return;
                }

                if (!message.payload || typeof message.payload !== "object") {
                    return;
                }
                const payload = message.payload as {
                    type?: string;
                    config?: Omit<HookConfig, "Version">;
                    error?: string;
                };
                if (payload.type === "wmpf-offsets" && payload.config) {
                    resolve(payload.config);
                } else if (payload.type === "wmpf-offsets-error") {
                    reject(
                        new Error(
                            `[frida] auto-detect failed: ${payload.error ?? "unknown error"}`,
                        ),
                    );
                }
            };
            onDetached = (reason) => {
                reject(
                    new Error(
                        `[frida] auto-detect aborted: session detached (${reason})`,
                    ),
                );
            };
            detector.message.connect(onMessage);
            session.detached.connect(onDetached);
            if (session.isDetached()) {
                onDetached(frida.SessionDetachReason.ProcessTerminated, null);
                return;
            }
            timer = setTimeout(() => {
                reject(new Error("[frida] auto-detect timed out"));
            }, AUTO_DETECT_TIMEOUT_MS);
            timer.unref();
        },
    );

    // Prevent unhandledRejection if detector.load() rejects before detectedConfig is awaited.
    detectedConfig.catch(() => {});

    try {
        await detector.load();
        return { Version: wmpfVersion, ...(await detectedConfig) };
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        try {
            if (onMessage !== undefined) detector.message.disconnect(onMessage);
        } catch {}
        try {
            if (onDetached !== undefined) session.detached.disconnect(onDetached);
        } catch {}
        await detector.unload().catch(() => {});
    }
};

type WmpfSession = {
    session: frida.Session;
    script?: frida.Script;
    pid: number;
    version: number;
};

const start_frida = async (
    options: CliOptions,
    logger: Logger,
): Promise<WmpfSession> => {
    const localDevice = await frida.getLocalDevice();
    const { pid: wmpfPid, version: wmpfVersion } = await platform.findWmpfProcess()

    // attach to process
    const session = await localDevice.attach(wmpfPid);
    let script: frida.Script | undefined;

    try {
        const resources = await load_resources();

        let config: HookConfig;
        if (options.autoDetect) {
            logger.info(`[frida] auto-detecting hook offsets...`);
            config = await autoDetectConfig(
                session,
                resources.autodetect,
                wmpfVersion,
            );
            logger.info(`[frida] detected hook offsets: ${JSON.stringify(config)}`);
        } else {
            config = resources.configs[wmpfVersion];
            if (config === undefined) {
                throw new Error(`[frida] version config not found: ${wmpfVersion}`);
            }
        }

        // load script
        script = await session.createScript(resources.hook);
        script.message.connect((message: frida.Message) => {
            if (message.type === "error") {
                logger.error("[frida client]", message);
                return;
            }

            logger.frida_debug("[frida client]", message.payload);
        });
        await script.load();
        await script.exports.install(config, { debugPort: options.debugPort });
        logger.info(
            `[frida] script loaded, WMPF version: ${wmpfVersion}, pid: ${wmpfPid}`,
        );
        logger.info(`[frida] you can now open any miniapps`);
        return { session, script, pid: wmpfPid, version: wmpfVersion };
    } catch (error) {
        if (script !== undefined) {
            await script.unload().catch(() => {});
        }
        await session.detach().catch(() => {});
        throw error;
    }
};

export { WmpfSession, start_frida };
