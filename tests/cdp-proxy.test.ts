import assert from "node:assert/strict";
import { on, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import WebSocket from "ws";

import type { CdpConnection, CdpEvent, MiniApp } from "../plugin-api";
import { start_cdp_proxy } from "../src/cdp-proxy";
import { Emitter } from "../src/emitter";

const setup = async (t: TestContext, path = "") => {
    const miniapps: MiniApp[] = [];
    const waiting = new Set<(app: MiniApp) => void>();
    const fail = (error: unknown) => {
        throw error;
    };
    const noop = () => {};
    const proxy = start_cdp_proxy(
        {
            cdpPort: 0,
            debugPort: 0,
            debugMain: false,
            debugFrida: false,
            autoDetect: false,
            pluginOptions: {},
        },
        { info: noop, error: console.error, main_debug: noop, frida_debug: noop },
        {
            miniapps,
            onMiniApp(listener) {
                waiting.add(listener);
                return { dispose: () => waiting.delete(listener) };
            },
            close: noop,
        },
    );
    await once(proxy, "listening");
    const address = proxy.address();
    assert(address && typeof address !== "string");
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/${path}`);
    t.after(() => {
        ws.terminate();
        proxy.close();
    });
    await once(ws, "open");
    const [peer] = proxy.clients;

    let id = 0;
    const createSession = (appId?: string) => {
        const calls: { method: string; params?: object; sessionId?: string }[] = [];
        const events = new Emitter<CdpEvent>(fail);
        const closed = new Emitter(fail);
        let detached = false;
        const connection: CdpConnection = {
            get closed() {
                return detached;
            },
            onEvent: (listener) => events.on(listener),
            onClose: (listener) => closed.on(listener),
            close() {
                if (detached) return;
                detached = true;
                closed.emit();
            },
            async send(method, params, sessionId) {
                calls.push({ method, params, sessionId });
                return { appId };
            },
        };
        return { connection, calls, events };
    };
    const add = (appId?: string) => {
        const session = createSession(appId);
        const app = {
            id: String(++id),
            appId,
            closed: false,
            target: { targetId: "", title: "", type: "", url: "" },
            connect: async () => session.connection,
            onClose: () => ({ dispose: noop }),
        };
        miniapps.push(app);
        for (const listener of waiting) listener(app);
        return {
            ...session,
            app,
            disconnect() {
                app.closed = true;
                miniapps.splice(miniapps.indexOf(app), 1);
                session.connection.close();
            },
        };
    };

    let counter = 0;
    const request = async (method: string, params?: object, sessionId?: string) => {
        const id = ++counter;
        const replies = on(ws, "message", {
            signal: AbortSignal.timeout(2000),
            close: ["close"],
        });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
        for await (const [raw] of replies) {
            const message = JSON.parse(raw.toString());
            if (message.id === id) return message;
        }
        assert.fail(`No reply for ${method}`);
    };
    return { ws, peer, add, request, waiting, createSession, port: address.port };
};

test("the default URL follows the same app across reloads, not the latest app", async (t) => {
    const { ws, peer, add, request } = await setup(t);
    const first = add("wxA");
    const params = { maxTotalBufferSize: 1024 };
    await request("Network.enable", params);
    await request("Page.enable");
    await request("Page.disable");
    await request("Runtime.enable", {}, "old-child");
    await request("Runtime.evaluate", { expression: "1+1" });
    first.disconnect();
    const unrelated = add("wxB");
    const queued = once(peer, "message", { signal: AbortSignal.timeout(1500) });
    const pending = request("Page.getFrameTree");
    await queued;
    const next = add("wxA");
    assert.deepEqual((await pending).result, { appId: "wxA" });
    assert.deepEqual(unrelated.calls, []);
    assert.deepEqual(next.calls, [
        { method: "Network.enable", params, sessionId: undefined },
        { method: "Page.getFrameTree", params: undefined, sessionId: undefined },
    ]);
    const event = { method: "Network.loadingFinished", params: { requestId: "2" } };
    const received = once(ws, "message", { signal: AbortSignal.timeout(1500) });
    next.events.emit(event);
    assert.deepEqual(JSON.parse((await received)[0].toString()), event);
});

test("closing DevTools during a reload cancels the pending subscription", async (t) => {
    const { ws, peer, add, request, waiting } = await setup(t);
    const first = add("wxA");
    await request("Log.enable");
    first.disconnect();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(waiting.size, 1);
    const closed = once(peer, "close", { signal: AbortSignal.timeout(1500) });
    ws.close();
    await closed;
    assert.equal(waiting.size, 0);
});

test("an app-specific URL survives consecutive immediate replacements", async (t) => {
    const { add, request } = await setup(t, "wxA");
    let app = add("wxA");
    await request("Log.enable");
    for (let i = 0; i < 15; i++) {
        app.disconnect();
        app = add("wxA");
        const response = await request("Page.getFrameTree");
        assert.equal(response.result.appId, "wxA");
        assert.equal(app.calls.length, 2);
    }
});

test("reload restores the active screencast with its latest options until stopped", async (t) => {
    const { ws, add, request } = await setup(t);
    const first = add("wxA");
    const params = { format: "jpeg", quality: 80, maxWidth: 400, maxHeight: 800 };
    await request("Page.enable");
    await request("Page.startScreencast", { ...params, maxWidth: 300 });
    await request("Page.stopScreencast");
    await request("Page.startScreencast", params);
    await request("Page.screencastFrameAck", { sessionId: 5 });
    first.disconnect();

    const next = add("wxA");
    await request("Page.getFrameTree");
    assert.deepEqual(next.calls, [
        { method: "Page.enable", params: undefined, sessionId: undefined },
        { method: "Page.startScreencast", params, sessionId: undefined },
        { method: "Page.getFrameTree", params: undefined, sessionId: undefined },
    ]);
    const frame = {
        method: "Page.screencastFrame",
        params: { sessionId: 1, data: "ZnJhbWU=", metadata: {} },
    };
    const received = once(ws, "message", { signal: AbortSignal.timeout(1500) });
    next.events.emit(frame);
    assert.deepEqual(JSON.parse((await received)[0].toString()), frame);
    await request("Page.screencastFrameAck", { sessionId: 1 });
    await request("Page.stopScreencast");
    next.disconnect();

    const last = add("wxA");
    await request("Page.getFrameTree");
    assert.deepEqual(last.calls, [
        { method: "Page.enable", params: undefined, sessionId: undefined },
        { method: "Page.getFrameTree", params: undefined, sessionId: undefined },
    ]);
});

test("a reload does not transfer actions, child commands or frame ACKs to the new session", async (t) => {
    const { add, request, peer } = await setup(t);
    const first = add("wxA");
    await request("Page.enable");
    first.disconnect();
    const requests = [
        request("Runtime.evaluate", { expression: "1 + 1" }),
        request("Input.dispatchMouseEvent", { type: "mousePressed" }),
        request("Page.screencastFrameAck", { sessionId: 1 }),
        request("Page.getFrameTree", {}, "old-child"),
    ];
    const messages = on(peer, "message", { signal: AbortSignal.timeout(2000) });
    for await (const [raw] of messages) {
        if (JSON.parse(raw.toString()).sessionId === "old-child") break;
    }
    const next = add("wxA");
    const replies = await Promise.all(requests);
    await request("Page.getFrameTree");
    assert.deepEqual(next.calls.map(c => c.method), ["Page.enable", "Page.getFrameTree"]);
    for (const reply of replies) assert.equal(reply.error.code, -32000);
    assert.equal(replies[3].sessionId, "old-child");
});

test("stopping the preview while disconnected does not restart it even briefly", async (t) => {
    const { peer, add, request } = await setup(t);
    const first = add("wxA");
    await request("Page.startScreencast");
    first.disconnect();
    const queued = once(peer, "message");
    const stop = request("Page.stopScreencast");
    await queued;
    const next = add("wxA");
    assert.equal((await stop).error, undefined);
    assert(!next.calls.some(c => c.method === "Page.startScreencast"));
});

test("out-of-order replies cannot undo a newer stop or resurrect a rejected start", async (t) => {
    const { add, request } = await setup(t);
    const first = add("wxA");
    let finishStart!: () => void;
    const delayed = new Promise<void>((resolve) => { finishStart = resolve; });
    first.connection.send = async (method) => {
        if (method === "Page.startScreencast") return delayed;
        if (method === "Network.enable") throw new Error("unsupported");
        return {};
    };
    const start = request("Page.startScreencast");
    await request("Page.stopScreencast");
    finishStart();
    await start;
    assert.equal((await request("Network.enable")).error.message, "unsupported");
    first.disconnect();
    const next = add("wxA");
    await request("Page.getFrameTree");
    assert.deepEqual(next.calls.map(c => c.method), ["Page.getFrameTree"]);
});

test("a session lost during screencast setup retries only the interrupted subscription", async (t) => {
    const { peer, add, request } = await setup(t);
    const first = add("wxA");
    first.connection.send = () => new Promise((_, reject) => {
        first.connection.onClose(() => reject(new Error("connection closed")));
    });
    const received = once(peer, "message");
    const start = request("Page.startScreencast", { quality: 70 });
    await received;
    first.disconnect();
    const next = add("wxA");
    assert.equal((await start).error, undefined);
    assert.deepEqual(next.calls, [
        { method: "Page.startScreencast", params: { quality: 70 }, sessionId: undefined },
    ]);
});

test("a pending stop wins over a start and a queued DOM enable precedes CSS", async (t) => {
    const { peer, add, request } = await setup(t);
    const first = add("wxA");
    await request("DOM.enable");
    await request("CSS.enable");
    first.disconnect();
    const queued = on(peer, "message", { signal: AbortSignal.timeout(2000) });
    const responses = Promise.all([
        request("Page.startScreencast"),
        request("Page.stopScreencast"),
        request("DOM.enable"),
    ]);
    for await (const [raw] of queued) {
        if (JSON.parse(raw.toString()).method === "DOM.enable") break;
    }
    const next = add("wxA");
    const [start, stop, dom] = await responses;
    assert.deepEqual(next.calls.map(c => c.method), [
        "DOM.enable", "CSS.enable", "Page.stopScreencast",
    ]);
    assert.equal(start.error.code, -32000);
    assert.equal(stop.error, undefined);
    assert.equal(dom.error, undefined);
});

test("an interrupted initial attach also times out and unsubscribes", async (t) => {
    const { add, ws, waiting, peer } = await setup(t);
    const first = add("wxA");
    first.app.connect = async () => {
        first.disconnect();
        throw new Error("miniapp disconnected");
    };
    const closed = once(ws, "close", { signal: AbortSignal.timeout(12500) });
    const done = once(peer, "close", { signal: AbortSignal.timeout(12500) });
    const [[code]] = await Promise.all([closed, done]);
    assert.equal(code, 1011);
    assert.equal(waiting.size, 0);
});

test("a late attach is released if DevTools leaves before it finishes", async (t) => {
    const { ws, peer, add, waiting } = await setup(t);
    const app = add("wxA");
    let finish!: () => void;
    app.app.connect = async () => {
        await new Promise<void>((resolve) => { finish = resolve; });
        return app.connection;
    };
    await delay(0);
    const closed = once(peer, "close", { signal: AbortSignal.timeout(1500) });
    ws.close();
    await closed;
    finish();
    await delay(0);
    assert.equal(app.connection.closed, true);
    assert.equal(waiting.size, 0);
});

test("numeric URLs stay pinned to one instance; a malformed path affects only its client", async (t) => {
    const { add, ws, request, port } = await setup(t, "1?client=test");
    const bad = new WebSocket(`ws://127.0.0.1:${port}/%ZZ`);
    const [code] = await once(bad, "close", { signal: AbortSignal.timeout(1500) });
    assert.equal(code, 1008);
    const app = add();
    await request("Page.enable");
    const closed = once(ws, "close", { signal: AbortSignal.timeout(1500) });
    app.disconnect();
    await closed;
});

test("an aborted first attach does not transfer a queued action to its replacement", async (t) => {
    const { peer, add, request } = await setup(t);
    const first = add("wxA");
    let interrupt!: () => void;
    first.app.connect = async () => {
        await new Promise<void>((resolve) => { interrupt = resolve; });
        first.disconnect();
        throw new Error("connection closed");
    };
    const queued = once(peer, "message", { signal: AbortSignal.timeout(2000) });
    const action = request("Runtime.evaluate", { expression: "1 + 1" });
    await queued;
    interrupt();
    const next = add("wxA");
    assert.equal((await action).error?.code, -32000);
    await request("Page.getFrameTree");
    assert.deepEqual(next.calls.map(c => c.method), ["Page.getFrameTree"]);
});

test("old child targets are detached exactly once before restoring the root session", async (t) => {
    const { ws, add, request } = await setup(t);
    const first = add("wxA");
    await request("Runtime.enable");
    await request("Target.setAutoAttach", { autoAttach: true, flatten: true });
    const events: CdpEvent[] = [];
    ws.on("message", data => {
        const event = JSON.parse(data.toString());
        if (event.method) events.push(event);
    });
    first.events.emit({ method: "Target.attachedToTarget", params: { sessionId: "worker" } });
    first.events.emit({ method: "Target.attachedToTarget", params: { sessionId: "gone" } });
    first.events.emit({ method: "Target.detachedFromTarget", params: { sessionId: "gone" } });
    first.disconnect();
    add("wxA");
    await request("Page.getFrameTree");
    assert.deepEqual(events.slice(3), [
        { method: "Target.detachedFromTarget", params: { sessionId: "worker" } },
        { method: "Runtime.executionContextsCleared", params: {} },
    ]);
});

test("a detached CDP session reattaches to the running app and ignores stale events", async (t) => {
    const { ws, add, createSession, request } = await setup(t);
    const first = add("wxA");
    await request("Log.enable");
    const next = createSession("wxA");
    first.app.connect = async () => next.connection;
    const events: string[] = [];
    ws.on("message", data => {
        const message = JSON.parse(data.toString());
        if (message.method) events.push(message.method);
    });
    first.connection.close();
    first.events.emit({ method: "Log.entryAdded", params: {} });
    await request("Page.getFrameTree");
    assert.deepEqual(events, []);
    assert.deepEqual(next.calls.map(c => c.method), ["Log.enable", "Page.getFrameTree"]);
});

test("an excessive initial backlog closes only that client and releases the waiter", async (t) => {
    const { ws, peer, waiting } = await setup(t);
    const signal = AbortSignal.timeout(4000);
    const closed = Promise.all([once(ws, "close", { signal }), once(peer, "close", { signal })]);
    for (let id = 0; id < 1025; id++) {
        ws.send(JSON.stringify({ id, method: "Page.getFrameTree" }));
    }
    const [[code]] = await closed;
    assert.equal(code, 1009);
    assert.equal(waiting.size, 0);
});
