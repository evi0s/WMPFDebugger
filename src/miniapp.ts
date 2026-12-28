import WebSocket, { WebSocketServer } from "ws";

import type {
    CdpConnection,
    CdpEvent,
    Disposable,
    MiniApp,
} from "../plugin-api";
import { CliOptions } from "./cli";
import { Emitter } from "./emitter";
import { Logger } from "./logger";

const codex = require("./third-party/RemoteDebugCodex.js");
const messageProto = require("./third-party/WARemoteDebugProtobuf.js");

type CdpMessage = {
    id?: number;
    method?: string;
    params?: any;
    result?: any;
    error?: { code: number; message: string; data?: string };
    sessionId?: string;
};

const bufferToHexString = (buffer: ArrayBuffer) => {
    return Array.from(new Uint8Array(buffer))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
};

const disconnected = () => new Error("miniapp disconnected");

// how long a runtime may take to open its next connection, see `resume`
const RECONNECT_TIMEOUT = 3000;

// call the listener once when the owner closes, or now if it already has
const on_close = (
    closed: boolean,
    emitter: Emitter,
    listener: () => void,
): Disposable => {
    if (closed) {
        queueMicrotask(() => emitter.call(listener));
        return { dispose: () => {} };
    }
    return emitter.on(listener);
};

// a CDP client of one miniapp: a plugin, or a DevTools connection
class DebugConnection implements CdpConnection {
    closed = false;

    private events: Emitter<CdpEvent>;
    private closeEvent: Emitter;
    private pending = new Set<(reason: Error) => void>();

    constructor(
        private miniapp: DebugMiniApp,
        // session of this connection, the root session if undefined
        readonly sessionId: string | undefined,
        onError: (error: unknown) => void,
    ) {
        this.events = new Emitter(onError);
        this.closeEvent = new Emitter(onError);
    }

    send(method: string, params?: object, sessionId?: string) {
        if (this.closed) {
            return Promise.reject(new Error("connection closed"));
        }
        return new Promise<unknown>((resolve, reject) => {
            this.pending.add(reject);
            this.miniapp
                .call(method, params, sessionId ?? this.sessionId)
                .then((result) => {
                    // child sessions belong to the connection that attached them
                    if (
                        method === "Target.attachToTarget" &&
                        result?.sessionId &&
                        !this.closed
                    ) {
                        this.miniapp.adopt(result.sessionId, this);
                    }
                    resolve(result);
                }, reject)
                .finally(() => this.pending.delete(reject));
        });
    }

    deliver(message: CdpMessage) {
        const event: CdpEvent = {
            method: message.method!,
            params: message.params,
            ...(message.sessionId !== this.sessionId && {
                sessionId: message.sessionId,
            }),
        };
        this.events.emit(event);
    }

    onEvent(listener: (event: CdpEvent) => void) {
        return this.events.on(listener);
    }

    onClose(listener: () => void) {
        return on_close(this.closed, this.closeEvent, listener);
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.miniapp.release(this);
        for (const reject of this.pending) {
            reject(new Error("connection closed"));
        }
        this.closeEvent.emit();
    }
}

// a miniapp runtime, and the debug connection it has at the moment
//
// the runtime gives us a single CDP session (the root session) on its page.
// every client gets a session of its own on the same page instead of sharing
// that one, so that clients cannot disturb each other
//
// the runtime drops its connection and opens a new one whenever it loads a
// page. The CDP sessions are not affected: commands and events just go on
// over the new connection, and so do the clients, see `resume`
class DebugMiniApp implements MiniApp {
    appId: string | undefined;
    target = { targetId: "", type: "", title: "", url: "" };
    closed = false;

    private messageCounter = 0;
    private commandCounter = 0;
    private pending = new Map<
        number,
        { resolve: (result: any) => void; reject: (reason: Error) => void }
    >();
    // session id -> the connection it belongs to
    private sessions = new Map<string, DebugConnection>();
    // connections that have to share the root session
    private shared = new Set<DebugConnection>();
    private isolated = true;
    // none while the runtime is between two connections
    private ws: WebSocket | undefined;
    // commands that wait for the next connection
    private outbox: string[] = [];
    private leaving: NodeJS.Timeout | undefined;
    private closeEvent: Emitter;
    private onError = (error: unknown) => {
        this.logger.error(`[miniapp] ${this.label} listener error:`, error);
    };

    constructor(
        readonly id: string,
        ws: WebSocket,
        private logger: Logger,
    ) {
        this.closeEvent = new Emitter(this.onError);
        this.attach(ws);
    }

    // whether there is a connection right now
    get attached() {
        return this.ws !== undefined;
    }

    private attach(ws: WebSocket) {
        this.ws = ws;
        // a websocket can change hands, see `resume`
        ws.on("message", (message: ArrayBuffer) => {
            if (this.ws === ws) this.receive(message);
        });
        ws.on("error", (err) => {
            if (this.ws === ws) this.logger.error(`[miniapp] ${this.label} err:`, err);
        });
        ws.on("close", () => {
            if (this.ws !== ws) return;
            // this may be a page that loads: wait for the next connection
            this.ws = undefined;
            this.leaving = setTimeout(() => this.close(), RECONNECT_TIMEOUT);
        });
    }

    // go on over the connection of `other`, which turned out to be a new
    // connection of this runtime. Nothing is left of `other`
    resume(other: DebugMiniApp) {
        const ws = other.ws;
        if (this.closed || ws === undefined) return;
        other.ws = undefined;
        other.closed = true;

        clearTimeout(this.leaving);
        const previous = this.ws;
        this.logger.main_debug(`[miniapp] ${this.label} goes on over a new connection`);
        this.target = other.target;
        this.messageCounter = other.messageCounter;
        this.attach(ws);
        previous?.close();
        for (const payload of this.outbox.splice(0)) {
            this.transmit(payload);
        }
    }

    get label() {
        return `#${this.id}${this.appId ? ` ${this.appId}` : ""}`;
    }

    // find out which page the root session is attached to
    async identify() {
        try {
            const { targetInfo } = await Promise.race([
                this.call("Target.getTargetInfo"),
                new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error("timeout")), 3000),
                ),
            ]);
            this.target = {
                targetId: targetInfo.targetId,
                type: targetInfo.type,
                title: targetInfo.title,
                url: targetInfo.url,
            };
            // https://servicewechat.com/<appid>/<version>/page-frame.html
            this.appId = /servicewechat\.com\/(wx[0-9a-zA-Z]+)\//.exec(
                targetInfo.url,
            )?.[1];
        } catch (e) {
            this.share(e);
        }
    }

    async connect(): Promise<CdpConnection> {
        let sessionId: string | undefined;
        if (this.isolated) {
            try {
                const attached = await this.call("Target.attachToTarget", {
                    targetId: this.target.targetId,
                    flatten: true,
                });
                sessionId = attached.sessionId;
            } catch (e) {
                this.share(e);
            }
        }
        if (this.closed) {
            throw disconnected();
        }

        const connection = new DebugConnection(this, sessionId, this.onError);
        if (sessionId === undefined) {
            this.shared.add(connection);
        } else {
            this.sessions.set(sessionId, connection);
        }
        return connection;
    }

    onClose(listener: () => void) {
        return on_close(this.closed, this.closeEvent, listener);
    }

    // send a CDP command to the runtime
    call(method: string, params?: object, sessionId?: string): Promise<any> {
        if (this.closed) {
            return Promise.reject(disconnected());
        }
        const id = ++this.commandCounter;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.transmit(JSON.stringify({ id, method, params, sessionId }));
        });
    }

    adopt(sessionId: string, connection: DebugConnection) {
        this.sessions.set(sessionId, connection);
    }

    release(connection: DebugConnection) {
        this.shared.delete(connection);
        for (const [sessionId, owner] of this.sessions) {
            if (owner === connection) {
                this.sessions.delete(sessionId);
            }
        }
        if (connection.sessionId !== undefined && !this.closed) {
            this.call("Target.detachFromTarget", {
                sessionId: connection.sessionId,
            }).catch(() => {});
        }
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.leaving);
        this.ws?.close();
        this.ws = undefined;
        for (const command of this.pending.values()) {
            command.reject(disconnected());
        }
        this.pending.clear();
        for (const connection of [...this.sessions.values(), ...this.shared]) {
            connection.close();
        }
        this.closeEvent.emit();
    }

    // older runtimes may not let us create sessions: fall back to the root
    // session for all clients, as it has always been
    private share(reason: unknown) {
        if (this.isolated && this.attached && !this.closed) {
            this.isolated = false;
            this.logger.error(
                `[miniapp] ${this.label} clients will share one CDP session: ${reason}`,
            );
        }
    }

    private transmit(payload: string) {
        if (this.ws === undefined) {
            this.outbox.push(payload);
            return;
        }
        // encode CDP and send to miniapp
        // wrapDebugMessageData(data, category, compressAlgo)
        const rawPayload = {
            jscontext_id: "",
            op_id: Math.round(100 * Math.random()),
            payload,
        };
        this.logger.main_debug(rawPayload);
        const wrappedData = codex.wrapDebugMessageData(
            rawPayload,
            "chromeDevtools",
            0,
        );
        const outData = {
            seq: ++this.messageCounter,
            category: "chromeDevtools",
            data: wrappedData.buffer,
            compressAlgo: 0,
            originalSize: wrappedData.originalSize,
        };
        const encodedData =
            messageProto.mmbizwxadevremote.WARemoteDebug_DebugMessage.encode(
                outData,
            ).finish();
        this.ws.send(encodedData, { binary: true });
    }

    private receive(message: ArrayBuffer) {
        this.logger.main_debug(
            `[miniapp] client received raw message (hex): ${bufferToHexString(message)}`,
        );
        let unwrappedData: any = null;
        try {
            const decodedData =
                messageProto.mmbizwxadevremote.WARemoteDebug_DebugMessage.decode(
                    message,
                );
            unwrappedData = codex.unwrapDebugMessageData(decodedData);
            this.logger.main_debug(`[miniapp] [DEBUG] decoded data:`);
            this.logger.main_debug(unwrappedData);
        } catch (e) {
            this.logger.error(`[miniapp] miniapp client err: ${e}`);
        }

        if (unwrappedData === null) {
            return;
        }

        if (unwrappedData.category === "chromeDevtoolsResult") {
            try {
                this.dispatch(JSON.parse(unwrappedData.data.payload));
            } catch (e) {
                this.logger.error(`[miniapp] miniapp client err: ${e}`);
            }
        }
    }

    private dispatch(message: CdpMessage) {
        // command result
        if (message.id !== undefined) {
            const command = this.pending.get(message.id);
            if (command === undefined) return;
            this.pending.delete(message.id);
            if (message.error) {
                const { code, data } = message.error;
                command.reject(
                    Object.assign(new Error(message.error.message), { code, data }),
                );
            } else {
                command.resolve(message.result);
            }
            return;
        }

        // event of the root session
        if (message.sessionId === undefined) {
            if (message.method === "Target.detachedFromTarget") {
                const owner = this.sessions.get(message.params.sessionId);
                if (owner && owner.sessionId === message.params.sessionId) {
                    owner.close();
                }
            }
            for (const connection of this.shared) {
                connection.deliver(message);
            }
            return;
        }

        // event of a client session
        const owner = this.sessions.get(message.sessionId);
        if (owner === undefined) {
            for (const connection of this.shared) {
                connection.deliver(message);
            }
            return;
        }
        if (message.method === "Target.attachedToTarget") {
            this.sessions.set(message.params.sessionId, owner);
        } else if (message.method === "Target.detachedFromTarget") {
            this.sessions.delete(message.params.sessionId);
        }
        owner.deliver(message);
    }
}

// a server that cannot have its port: say so, instead of a stack trace.
// eager startup exits; on-demand startup throws so the MCP process stays up.
const listen_error = (port: number, error: NodeJS.ErrnoException): Error =>
    new Error(
        error.code === "EADDRINUSE"
            ? `[server] port ${port} is in use: is another WMPFDebugger running?`
            : `[server] cannot listen on port ${port}: ${error.message}`,
    );

const listen_failed = (
    logger: Logger,
    port: number,
    error: NodeJS.ErrnoException,
): never => {
    const failure = listen_error(port, error);
    logger.error(failure.message);
    process.exit(1);
};

type ListenFailure = "exit" | "throw";

type DebugServer = {
    readonly miniapps: readonly MiniApp[];
    onMiniApp: (listener: (miniapp: MiniApp) => void) => Disposable;
    isListening: () => boolean;
    connectionCount: () => number;
    listen: () => Promise<void>;
    close: () => void;
};

const start_debug_server = (
    options: CliOptions,
    logger: Logger,
    onFailure: ListenFailure = "exit",
): DebugServer => {
    const miniapps: DebugMiniApp[] = [];
    const connected = new Emitter<MiniApp>((error) => {
        logger.error("[miniapp] listener error:", error);
    });
    let wss: WebSocketServer | undefined;
    let opening: Promise<void> | undefined;
    let miniappCounter = 0;

    const accept = (server: WebSocketServer) => {
        server.on("connection", async (ws: WebSocket) => {
            const miniapp = new DebugMiniApp(String(miniappCounter + 1), ws, logger);
            await miniapp.identify();
            if (!miniapp.attached) {
                miniapp.close();
                return;
            }

            // a new connection of a miniapp we have: it goes on, and so do its
            // clients
            const known = miniapps.find(
                (other) =>
                    other.target.targetId !== "" &&
                    other.target.targetId === miniapp.target.targetId,
            );
            if (known !== undefined) {
                known.resume(miniapp);
                return;
            }

            miniappCounter++;
            miniapps.push(miniapp);
            miniapp.onClose(() => {
                miniapps.splice(miniapps.indexOf(miniapp), 1);
                logger.info(`[miniapp] ${miniapp.label} disconnected`);
            });
            logger.info(`[miniapp] ${miniapp.label} connected`);
            logger.info(
                `[miniapp] link: devtools://devtools/bundled/inspector.html` +
                    `?ws=127.0.0.1:${options.cdpPort}/${miniapp.appId ?? miniapp.id}`,
            );
            connected.emit(miniapp);
        });
    };

    const listen = (): Promise<void> => {
        if (wss !== undefined) {
            return Promise.resolve();
        }
        if (opening !== undefined) {
            return opening;
        }
        opening = new Promise<void>((resolve, reject) => {
            const server = new WebSocketServer({ port: options.debugPort });
            const onError = (error: NodeJS.ErrnoException) => {
                server.close();
                opening = undefined;
                const failure = listen_error(options.debugPort, error);
                logger.error(failure.message);
                if (onFailure === "exit") {
                    process.exit(1);
                }
                reject(failure);
            };
            server.once("error", onError);
            server.once("listening", () => {
                server.off("error", onError);
                server.on("error", (error) => {
                    logger.error(
                        `[server] debug server error: ${error.message}`,
                    );
                });
                wss = server;
                logger.info(
                    `[server] debug server running on ws://localhost:${options.debugPort}`,
                );
                logger.info(
                    `[server] debug server waiting for miniapp to connect...`,
                );
                resolve();
            });
            accept(server);
        });
        return opening;
    };

    return {
        miniapps,
        onMiniApp: (listener) => connected.on(listener),
        isListening: () => wss !== undefined,
        connectionCount: () => wss?.clients.size ?? 0,
        listen,
        close: () => {
            const server = wss;
            wss = undefined;
            opening = undefined;
            server?.close();
            [...miniapps].forEach((miniapp) => miniapp.close());
        },
    };
};

export {
    DebugServer,
    ListenFailure,
    listen_error,
    listen_failed,
    start_debug_server,
};
