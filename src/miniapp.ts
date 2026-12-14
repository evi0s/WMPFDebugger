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

// one debug connection of a miniapp runtime
//
// the runtime gives us a single CDP session (the root session) on its page.
// every client gets a session of its own on the same page instead of sharing
// that one, so that clients cannot disturb each other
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
    private closeEvent: Emitter;
    private onError = (error: unknown) => {
        this.logger.error(`[miniapp] ${this.label} listener error:`, error);
    };

    constructor(
        readonly id: string,
        private ws: WebSocket,
        private logger: Logger,
    ) {
        this.closeEvent = new Emitter(this.onError);
        ws.on("message", (message: ArrayBuffer) => this.receive(message));
        ws.on("error", (err) => {
            logger.error(`[miniapp] ${this.label} err:`, err);
        });
        ws.on("close", () => this.close());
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
        this.ws.close();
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
        if (this.isolated && !this.closed) {
            this.isolated = false;
            this.logger.error(
                `[miniapp] ${this.label} clients will share one CDP session: ${reason}`,
            );
        }
    }

    private transmit(payload: string) {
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

// a server that cannot have its port: say so, instead of a stack trace
const listen_failed = (
    logger: Logger,
    port: number,
    error: NodeJS.ErrnoException,
): never => {
    logger.error(
        error.code === "EADDRINUSE"
            ? `[server] port ${port} is in use: is another WMPFDebugger running?`
            : `[server] cannot listen on port ${port}: ${error.message}`,
    );
    process.exit(1);
};

type DebugServer = {
    readonly miniapps: readonly MiniApp[];
    onMiniApp: (listener: (miniapp: MiniApp) => void) => Disposable;
    close: () => void;
};

const start_debug_server = (options: CliOptions, logger: Logger): DebugServer => {
    const wss = new WebSocketServer({ port: options.debugPort });
    wss.on("listening", () => {
        logger.info(
            `[server] debug server running on ws://localhost:${options.debugPort}`,
        );
        logger.info(`[server] debug server waiting for miniapp to connect...`);
    });
    wss.on("error", (error) => listen_failed(logger, options.debugPort, error));

    const miniapps: DebugMiniApp[] = [];
    const connected = new Emitter<MiniApp>((error) => {
        logger.error("[miniapp] listener error:", error);
    });
    let miniappCounter = 0;

    wss.on("connection", async (ws: WebSocket) => {
        const miniapp = new DebugMiniApp(String(++miniappCounter), ws, logger);
        await miniapp.identify();
        if (miniapp.closed) {
            return;
        }

        // a miniapp that connects again replaces its previous connection
        miniapps
            .filter((other) => other.target.targetId === miniapp.target.targetId)
            .filter((other) => other.target.targetId !== "")
            .forEach((other) => other.close());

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

    return {
        miniapps,
        onMiniApp: (listener) => connected.on(listener),
        close: () => {
            wss.close();
            [...miniapps].forEach((miniapp) => miniapp.close());
        },
    };
};

export { DebugServer, listen_failed, start_debug_server };
