import * as frida from "frida";

import { platform } from "./platform";
import { CliOptions } from "./cli";
import { Logger } from "./logger";
import { load_resources, HookConfig } from "./resources";

const autoDetectConfig = async (
    session: frida.Session,
    detectorContent: string | undefined,
    wmpfVersion: number,
): Promise<HookConfig> => {
    if (detectorContent === undefined) {
        throw new Error("[frida] auto-detect script not found");
    }

    const detector = await session.createScript(detectorContent);
    const detectedConfig = new Promise<Omit<HookConfig, "Version">>(
        (resolve, reject) => {
            detector.message.connect((message: frida.Message) => {
                if (message.type === "error") {
                    reject(
                        new Error(
                            `[frida] auto-detect failed: ${message.description}`,
                        ),
                    );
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
            });
        },
    );

    try {
        await detector.load();
        return { Version: wmpfVersion, ...(await detectedConfig) };
    } finally {
        await detector.unload();
    }
};

type WmpfSession = {
    session: frida.Session;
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
    const script = await session.createScript(resources.hook);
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
    return { session, pid: wmpfPid, version: wmpfVersion };
};

export { WmpfSession, start_frida };
