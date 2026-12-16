import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";

import type { CdpConnection, CdpError, MiniApp } from "../plugin-api";
import { CliOptions } from "./cli";
import { Logger } from "./logger";
import { DebugServer, listen_failed } from "./miniapp";

const RECONNECT_TIMEOUT = 10_000;
const MAX_QUEUED_COMMANDS = 1024;
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;

// 仅恢复事件订阅，不重放脚本、输入、网络拦截等有副作用的命令。
const SUBSCRIPTIONS = new Set([
    "Runtime.enable", "Debugger.enable", "Console.enable", "Log.enable",
    "Network.enable", "Page.enable", "DOM.enable", "CSS.enable",
    "Overlay.enable", "Inspector.enable", "Audits.enable", "Profiler.enable",
    "Target.setAutoAttach", "Target.setDiscoverTargets",
    "Page.startScreencast",
]);

type Command = {
    id: number;
    method: string;
    params?: object;
    sessionId?: string;
    subscription?: string;
    order: number;
    bytes: number;
};

// 同一订阅的开启和关闭共用一个键。子会话的 ID 只在原连接内有效。
const subscriptionKey = (method: string, sessionId?: string) => {
    if (sessionId !== undefined) return;
    if (method === "Page.stopScreencast") return "Page.startScreencast";
    const key = method.replace(/\.disable$/, ".enable");
    return SUBSCRIPTIONS.has(key) ? key : undefined;
};

const canWaitForReload = (command: Command) =>
    command.subscription !== undefined ||
    (command.sessionId === undefined && command.method === "Page.getFrameTree");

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
                !miniapp.closed &&
                (key === "" || miniapp.appId === key || miniapp.id === key);
            const miniapp = [...debugServer.miniapps].reverse().find(matches);
            if (miniapp !== undefined) {
                resolve(miniapp);
                return;
            }

            logger.info(`[cdp] CDP client waiting for ${key || "a miniapp"}...`);
            const cancel = () => {
                subscription.dispose();
                resolve(undefined);
            };
            const subscription = debugServer.onMiniApp((miniapp) => {
                if (matches(miniapp)) {
                    subscription.dispose();
                    ws.off("close", cancel);
                    resolve(miniapp);
                }
            });
            ws.once("close", cancel);
        });

    wss.on("connection", async (ws: WebSocket, request) => {
        let key: string;
        let active: CdpConnection | undefined;
        let reconnecting = false;
        let deadline: NodeJS.Timeout | undefined;
        let order = 0;
        let queuedBytes = 0;
        const subscriptions = new Map<string, Command>();
        // 尚未发出，或未收到结果的订阅。普通命令一经发出就不再重试。
        const backlog = new Set<Command>();

        logger.info("[cdp] CDP client connected");
        ws.on("error", (err) => {
            logger.error("[cdp] CDP client err:", err);
        });
        ws.on("close", () => {
            clearTimeout(deadline);
            backlog.clear();
            subscriptions.clear();
            active?.close();
            logger.info("[cdp] CDP client disconnected");
        });

        try {
            key = decodeURIComponent((request.url ?? "/").split("?")[0].slice(1));
        } catch {
            ws.close(1008, "invalid miniapp path");
            return;
        }

        const reply = (message: object) => {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(message));
            }
        };
        const fail = ({ id, sessionId }: Command, error: Partial<CdpError>) =>
            reply({
                id,
                sessionId,
                error: {
                    code: error.code ?? -32000,
                    message: error.message,
                    data: error.data,
                },
            });

        const dequeue = (command: Command) => {
            if (backlog.delete(command)) queuedBytes -= command.bytes;
        };

        const forward = (connection: CdpConnection, command: Command) => {
            const { id, method, params, sessionId, subscription } = command;
            if (!subscription) dequeue(command);
            connection.send(method, params, sessionId).then(
                (result) => {
                    if (subscription) {
                        if (connection !== active) return;
                        dequeue(command);
                        // 回复可能乱序，较早的 enable 不能覆盖已成功的 disable。
                        const previous = subscriptions.get(subscription);
                        if (!previous || previous.order < command.order) {
                            subscriptions.set(subscription, command);
                        }
                    }
                    reply({ id, result, sessionId });
                },
                (error: CdpError) => {
                    if (subscription && connection !== active) return;
                    if (subscription && connection.closed && error.code === undefined) return;
                    dequeue(command);
                    fail(command, error);
                },
            );
        };

        ws.on("message", (message: WebSocket.RawData) => {
            if (ws.readyState !== WebSocket.OPEN) return;
            const raw = message.toString();
            let parsed;
            try {
                parsed = JSON.parse(raw);
            } catch (e) {
                logger.error(`[cdp] CDP client err: ${e}`);
                return;
            }
            if (typeof parsed?.method !== "string") return;
            const { id, method, params, sessionId } = parsed;
            const command: Command = {
                id, method, params, sessionId,
                order: ++order,
                bytes: Buffer.byteLength(raw),
                subscription: subscriptionKey(method, sessionId),
            };
            const connection = active?.closed ? undefined : active;
            if (!connection && (reconnecting || active) && !canWaitForReload(command)) {
                fail(command, { message: "miniapp reconnecting" });
                return;
            }
            if (!connection || command.subscription) {
                queuedBytes += command.bytes;
                if (backlog.size >= MAX_QUEUED_COMMANDS || queuedBytes > MAX_QUEUED_BYTES) {
                    ws.close(1009, "too many queued CDP commands");
                    return;
                }
                backlog.add(command);
            }
            if (connection) forward(connection, command);
        });

        const restore = (connection: CdpConnection) => {
            // 断线时仍在途的请求与等待期间的新请求按发送顺序合并。
            const latest = new Map(subscriptions);
            for (const command of backlog) {
                const name = command.subscription;
                if (name && (latest.get(name)?.order ?? 0) < command.order) {
                    latest.set(name, command);
                }
            }
            for (const command of backlog) {
                if (command.subscription && latest.get(command.subscription) !== command) {
                    dequeue(command);
                    fail(command, { message: "subscription superseded" });
                }
            }
            if (subscriptions.get("Runtime.enable")?.method === "Runtime.enable") {
                reply({ method: "Runtime.executionContextsCleared", params: {} });
            }
            // 按依赖顺序恢复，例如 CSS.enable 必须在 DOM.enable 之后。
            for (const method of SUBSCRIPTIONS) {
                const command = latest.get(method);
                if (!command) continue;
                if (backlog.has(command)) {
                    forward(connection, command);
                } else if (command.method === method) {
                    connection.send(method, command.params).catch((error) => {
                        if (!connection.closed) {
                            logger.error(`[cdp] cannot restore ${method}:`, error);
                        }
                    });
                }
            }
            return latest.get("Page.startScreencast")?.method === "Page.startScreencast";
        };

        const relay = async (miniapp: MiniApp, connection: CdpConnection) => {
            active = connection;
            let awaitingFrame = false;
            const children = new Set<string>();
            const events = connection.onEvent((event) => {
                // 父会话断开不会逐个上报 worker 分离，DevTools 的连接却仍保留。
                if (connection.closed) return;
                if (event.sessionId === undefined && event.method.startsWith("Target.")) {
                    const child = (event.params as { sessionId?: string })?.sessionId;
                    if (child && event.method === "Target.attachedToTarget") {
                        children.add(child);
                    } else if (child && event.method === "Target.detachedFromTarget") {
                        children.delete(child);
                    }
                }
                if (
                    awaitingFrame &&
                    event.sessionId === undefined &&
                    event.method === "Page.screencastFrame"
                ) {
                    awaitingFrame = false;
                    logger.info(`[cdp] screencast resumed on miniapp #${miniapp.id}`);
                }
                reply(event);
            });
            if (reconnecting) {
                logger.info(`[cdp] reconnected to miniapp #${miniapp.id} ${key}`);
                awaitingFrame = restore(connection);
            }
            for (const command of backlog) {
                if (!reconnecting || !command.subscription) forward(connection, command);
            }
            reconnecting = false;

            await new Promise<void>((resolve) => connection.onClose(resolve));
            events.dispose();
            active = undefined;
            for (const sessionId of children) {
                reply({ method: "Target.detachedFromTarget", params: { sessionId } });
            }
        };

        const startDeadline = () => {
            deadline ??= setTimeout(() => {
                logger.info(`[cdp] timed out reconnecting to ${key}`);
                ws.close(1011, "miniapp reconnect timeout");
            }, RECONNECT_TIMEOUT);
        };

        while (ws.readyState === WebSocket.OPEN) {
            const miniapp = await find_miniapp(key, ws);
            if (!miniapp || ws.readyState !== WebSocket.OPEN) return;
            // 默认地址只在首次连接时选最新的小程序，重载期间不能串到其他应用。
            key ||= miniapp.appId ?? miniapp.id;
            startDeadline();
            let connection: CdpConnection | undefined;
            try {
                connection = await miniapp.connect();
            } catch (e) {
                if (!miniapp.closed) {
                    logger.error("[cdp] CDP client err:", e);
                    ws.close();
                    return;
                }
            }
            if (ws.readyState !== WebSocket.OPEN) {
                connection?.close();
                return;
            }
            if (connection && !connection.closed) {
                clearTimeout(deadline);
                deadline = undefined;
                await relay(miniapp, connection);
            } else if (!reconnecting) {
                // 初次 attach 也可能被重载打断，不把旧页面的操作带到新页面。
                for (const command of backlog) {
                    if (canWaitForReload(command)) continue;
                    dequeue(command);
                    fail(command, { message: "miniapp reconnecting" });
                }
            }
            if (ws.readyState !== WebSocket.OPEN) return;
            if (miniapp.closed && key === miniapp.id) {
                ws.close();
                return;
            }
            logger.info(
                `[cdp] miniapp #${miniapp.id} session closed, reconnecting to ${key}...`,
            );
            reconnecting = true;
            startDeadline();
            // 仅 CDP 会话被分离时，给正在重载的运行时一点时间断开旧连接。
            if (!miniapp.closed) await delay(200);
        }
    });

    return wss;
};

export { start_cdp_proxy };
