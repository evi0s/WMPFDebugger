import WebSocket, { WebSocketServer } from "ws";

import type { CdpConnection, CdpError, MiniApp } from "../plugin-api";
import { CliOptions } from "./cli";
import { Logger } from "./logger";
import { DebugServer, listen_failed } from "./miniapp";

// CDP endpoint for DevTools and other external clients
//
//   ws://127.0.0.1:<port>          the miniapp that connected last
//   ws://127.0.0.1:<port>/<appid>  the miniapp with this appid (or id)
//
// a client is an ordinary CdpConnection, like the ones plugins use
const start_cdp_proxy = (
    options: CliOptions,
    logger: Logger,
    debugServer: DebugServer,
): WebSocketServer => {
    const wss = new WebSocketServer({ port: options.cdpPort });
    wss.on("listening", () => {
        logger.info(
            `[server] proxy server running on ws://localhost:${options.cdpPort}`,
        );
        logger.info(
            `[server] link: devtools://devtools/bundled/inspector.html?ws=127.0.0.1:${options.cdpPort}`,
        );
    });
    wss.on("error", (error) => listen_failed(logger, options.cdpPort, error));

    // the miniapp a client asked for, as soon as it is connected
    const find_miniapp = (key: string, ws: WebSocket) =>
        new Promise<MiniApp | undefined>((resolve) => {
            const matches = (miniapp: MiniApp) =>
                key === "" || miniapp.appId === key || miniapp.id === key;
            const miniapp = [...debugServer.miniapps].reverse().find(matches);
            if (miniapp !== undefined) {
                resolve(miniapp);
                return;
            }

            logger.info(`[cdp] CDP client waiting for ${key || "a miniapp"}...`);
            const subscription = debugServer.onMiniApp((miniapp) => {
                if (matches(miniapp)) {
                    subscription.dispose();
                    resolve(miniapp);
                }
            });
            ws.on("close", () => {
                subscription.dispose();
                resolve(undefined);
            });
        });

    wss.on("connection", async (ws: WebSocket, request) => {
        logger.info("[cdp] CDP client connected");
        ws.on("error", (err) => {
            logger.error("[cdp] CDP client err:", err);
        });
        ws.on("close", () => {
            logger.info("[cdp] CDP client disconnected");
        });

        // messages that arrive before the miniapp does
        const backlog: WebSocket.RawData[] = [];
        const hold = (message: WebSocket.RawData) => backlog.push(message);
        ws.on("message", hold);

        const key = decodeURIComponent((request.url ?? "/").slice(1));
        let connection: CdpConnection | undefined;
        while (connection === undefined) {
            const miniapp = await find_miniapp(key, ws);
            if (miniapp === undefined) {
                return;
            }
            try {
                connection = await miniapp.connect();
            } catch (e) {
                // the miniapp left in the meantime, wait for it to come back
                if (!miniapp.closed) {
                    logger.error("[cdp] CDP client err:", e);
                    ws.close();
                    return;
                }
            }
        }
        if (ws.readyState !== WebSocket.OPEN) {
            connection.close();
            return;
        }

        const reply = (message: object) => {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(message));
            }
        };
        const forward = (message: WebSocket.RawData) => {
            let command: any;
            try {
                command = JSON.parse(message.toString());
            } catch (e) {
                logger.error(`[cdp] CDP client err: ${e}`);
                return;
            }
            const { id, method, params, sessionId } = command;
            connection.send(method, params, sessionId).then(
                (result) => reply({ id, result, sessionId }),
                (error: CdpError) =>
                    reply({
                        id,
                        error: {
                            code: error.code ?? -32000,
                            message: error.message,
                            data: error.data,
                        },
                        sessionId,
                    }),
            );
        };

        ws.off("message", hold);
        ws.on("message", forward);
        ws.on("close", () => connection.close());
        connection.onEvent(reply);
        connection.onClose(() => ws.close());
        backlog.forEach(forward);
    });

    return wss;
};

export { start_cdp_proxy };
