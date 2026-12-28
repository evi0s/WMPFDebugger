// WMPFDebugger plugin API, version 1
//
// A plugin is a node.js module whose default export is a `Plugin` object.
// The debugger passes everything a plugin needs into its hooks: a plugin
// never imports anything from the debugger at runtime, only these types.
//
// Stability rules of one `apiVersion`:
//   * the debugger only ever ADDS optional members and optional hooks
//   * a plugin must ignore members it does not know
//   * a plugin that wants something added later has to feature-detect it
//   * anything incompatible means a new `apiVersion`

export interface Plugin {
    /**
     * Unique name, `[a-z][a-z0-9-]*`. Prefixes the log output of the plugin
     * and namespaces its command line options.
     */
    readonly name: string;

    /** The version of this API the plugin was written against. */
    readonly apiVersion: 1;

    /**
     * Command line options of the plugin. Every option has to be named
     * `<name>` or `<name>-<something>`, e.g. `mcp-port` for the plugin `mcp`.
     */
    readonly options?: Readonly<Record<string, PluginOption>>;

    /**
     * When true and all loaded plugins set this flag, the debugger defers
     * attaching to WMPF until `context.ensureAttached()` is called.
     */
    readonly lazyAttach?: boolean;

    /**
     * Called once, after the debugger has started: the debug server is
     * listening and (unless lazy attach is active) the hook script is
     * injected into WMPF.
     * Plugins are set up one after another, in load order. A plugin that
     * throws (or rejects) here aborts the startup.
     */
    setup?(context: PluginContext): void | Promise<void>;

    /**
     * Called every time a miniapp connects to the debugger, including the
     * ones that were connected before `setup` returned.
     * Errors are logged and do not affect the debugger or other plugins.
     * The debugger does not wait for this hook: a miniapp can leave, and
     * another one can connect, while it runs.
     */
    onMiniAppConnected?(miniapp: MiniApp): void | Promise<void>;

    /**
     * Called once when the debugger shuts down, in reverse load order.
     * Miniapps are still connected. The debugger waits for 3 seconds at most.
     */
    teardown?(): void | Promise<void>;
}

export interface PluginOption {
    readonly type: "string" | "boolean";
    /** One line, shown in `--help`. */
    readonly description: string;
    readonly default?: string | boolean;
}

export interface PluginContext {
    /** Version of the debugger (semver). */
    readonly version: string;

    /** Parsed values of the options this plugin declared, by option name. */
    readonly options: Readonly<Record<string, string | boolean | undefined>>;

    /**
     * The debugger writes its own output to stderr only: stdout is free for
     * plugins that need it (e.g. a stdio transport).
     */
    readonly logger: PluginLogger;

    /** The WMPF process the debugger is attached to (`0` while detached in lazy mode). */
    readonly wmpf: {
        readonly pid: number;
        readonly version: number;
    };

    /**
     * Attach to the WMPF process and install the hook script if not already
     * attached. Concurrent calls share one attach attempt.
     */
    ensureAttached?(): Promise<{
        readonly pid: number;
        readonly version: number;
    }>;

    /** The miniapps that are connected right now. */
    readonly miniapps: readonly MiniApp[];
}

export interface PluginLogger {
    info(...messages: unknown[]): void;
    error(...messages: unknown[]): void;
    /** Only shown with `--debug-main`. */
    debug(...messages: unknown[]): void;
}

/**
 * A miniapp runtime that connected to the debugger.
 *
 * Every miniapp has a debug connection of its own, and several can be
 * connected at the same time. A miniapp that is closed and opened again is
 * a new `MiniApp`, with the same `appId`.
 */
export interface MiniApp {
    /** Unique among all miniapps of this debugger process. */
    readonly id: string;

    /** `wx...`, if the runtime reports one. */
    readonly appId: string | undefined;

    /** The page the debugger is attached to, as reported by `Target.getTargetInfo`. */
    readonly target: {
        readonly targetId: string;
        readonly type: string;
        readonly title: string;
        readonly url: string;
    };

    /** True once the miniapp has disconnected. */
    readonly closed: boolean;

    /**
     * Open a CDP connection to the miniapp.
     *
     * Every connection is a CDP session of its own: enabling a domain,
     * setting breakpoints etc. does not affect other plugins or DevTools,
     * and their traffic is not visible here. Open as many as needed.
     */
    connect(): Promise<CdpConnection>;

    /**
     * The listener is called once, when the miniapp disconnects, or right
     * away (asynchronously) if it already has.
     */
    onClose(listener: () => void): Disposable;
}

/**
 * A CDP connection to a miniapp, equivalent to a DevTools websocket
 * connection in flat session mode.
 */
export interface CdpConnection {
    /**
     * Send a command and wait for its result. Rejects with a `CdpError` if
     * the miniapp answers with an error, and with a plain `Error` if the
     * connection closes first.
     *
     * `sessionId` addresses a child session that was attached through this
     * connection (`Target.attachToTarget` with `flatten: true`, or
     * `Target.setAutoAttach`). Leave it out for the miniapp itself.
     */
    send(method: string, params?: object, sessionId?: string): Promise<unknown>;

    /** Receive every event of this connection, child sessions included. */
    onEvent(listener: (event: CdpEvent) => void): Disposable;

    /** True once the connection is closed, by either side. */
    readonly closed: boolean;

    /**
     * The listener is called once, when the connection is closed, or right
     * away (asynchronously) if it already is.
     */
    onClose(listener: () => void): Disposable;

    /** Detach from the miniapp. Pending commands are rejected. */
    close(): void;
}

export interface CdpEvent {
    readonly method: string;
    readonly params: unknown;
    /** Set for events of a child session. */
    readonly sessionId?: string;
}

/** An `Error` with the fields of a CDP error response. */
export interface CdpError extends Error {
    readonly code: number;
    readonly data?: string;
}

export interface Disposable {
    dispose(): void;
}
