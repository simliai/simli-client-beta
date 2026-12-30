import test from "node:test";
import assert from "node:assert/strict";
import {
    SimliClient,
    AnimateV2Session,
    generateSimliSessionToken,
    getSimliFaceAssets,
    getSimliBackgroundAsset,
    getSimliForegroundAsset,
    getSimliRendererAsset,
    getSimliAssets,
    LogLevel,
    AnimateFallbackError,
    DEFAULT_ANIMATE_RUNTIME_URL,
    DEFAULT_ANIMATE_RUNTIME_INTEGRITY,
    DEFAULT_SUSTAINED_INTERVAL_MS,
    DEFAULT_TELEMETRY_ENDPOINT,
    resolveSustainedAnalyticsEndpoint,
} from "../dist/index.js";
import { forgetBundle, sharedBundle } from "../dist/transports/bundleCache.js";
import { FpsReader, SlowCallWatch } from "../dist/transports/frameTiming.js";
import { fitViewport, viewportBudget, viewportDiffers } from "../dist/transports/viewport.js";

// Prevent unit tests from firing real HTTP requests to production analytics.
const _realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith(`${DEFAULT_TELEMETRY_ENDPOINT}/analytics/`)) {
        return new Response(null, { status: 204 });
    }
    if (typeof _realFetch === "function") return _realFetch(url, init);
    throw new Error(`Unexpected fetch in test: ${s}`);
};

function makeFakeDom() {
    const children = [];
    const parent = {
        children,
        insertBefore(node, ref) {
            const existing = children.indexOf(node);
            if (existing >= 0) children.splice(existing, 1);
            const idx = children.indexOf(ref);
            if (idx >= 0) children.splice(idx, 0, node);
            else children.push(node);
        },
    };
    const ownerDocument = {
        createElement(tag) {
            const tracksStopped = [];
            const el = {
                tagName: tag.toUpperCase(),
                attrs: {},
                className: "",
                style: {},
                removed: false,
                tracksStopped,
                setAttribute(k, v) { this.attrs[k] = v; },
                captureStream(fps) {
                    const track = {
                        kind: "video",
                        fps,
                        stopped: false,
                        stop() { this.stopped = true; tracksStopped.push(this); },
                    };
                    return {
                        id: "fake-video-stream",
                        fps,
                        getTracks() { return [track]; },
                    };
                },
                remove() {
                    this.removed = true;
                    const idx = children.indexOf(el);
                    if (idx >= 0) children.splice(idx, 1);
                },
            };
            return el;
        },
    };
    const video = {
        className: "avatar-video",
        style: { width: "640px", height: "640px", objectFit: "cover", display: "block" },
        parentElement: parent,
        nextSibling: null,
        srcObject: null,
        playCalls: 0,
        play() { this.playCalls++; return Promise.resolve(); },
        ownerDocument,
    };
    children.push(video);
    const audio = {
        srcObject: null,
        playCalls: 0,
        play() { this.playCalls++; return Promise.resolve(); },
    };
    return { parent, video, audio, ownerDocument };
}

function withFakeAudioContext(fn) {
    const prevAC = globalThis.AudioContext;
    const created = [];
    globalThis.AudioContext = class FakeAudioContext {
        constructor() {
            this.closed = false;
            this.destinations = [];
            created.push(this);
        }
        createMediaStreamDestination() {
            const track = { kind: "audio", stopped: false, stop() { this.stopped = true; } };
            const dest = {
                kind: "media-stream-dest",
                stream: { id: "fake-audio-stream", getTracks() { return [track]; } },
                track,
            };
            this.destinations.push(dest);
            return dest;
        }
        resume() { return Promise.resolve(); }
        close() { this.closed = true; return Promise.resolve(); }
    };
    return Promise.resolve().then(() => fn(created)).finally(() => {
        if (prevAC === undefined) delete globalThis.AudioContext;
        else globalThis.AudioContext = prevAC;
    });
}

function makeFakeWebRTCTransport(mode, token) {
    const events = new Map();
    const calls = { connected: false, disconnected: false, audio: [], immediate: [], signals: [], cameras: [] };
    const transport = {
        mode,
        token,
        calls,
        videoElementAnchor: null,
        audioElementAnchor: null,
        session_token: token,
        events,
        logger: null,
        signalingConnection: {
            logger: null,
            async connect(cb) { cb(); },
            disconnect() {},
            sendSignal(s) { calls.signals.push(s); },
            sendAudioData(b) { calls.audio.push(b); },
            sendAudioDataImmediate(b) { calls.immediate.push(b); },
            sendCamera(v, l) { calls.cameras.push({ v, l }); },
        },
        on(ev, cb) {
            if (!events.has(ev)) events.set(ev, new Set());
            events.get(ev).add(cb);
        },
        off(ev, cb) {
            events.get(ev)?.delete(cb);
        },
        emit(ev, ...args) {
            events.get(ev)?.forEach((cb) => cb(...args));
        },
        async connect() {
            calls.connected = true;
            queueMicrotask(() => transport.emit("start"));
        },
        disconnect() {
            calls.disconnected = true;
        },
    };
    return transport;
}

function makeFakeRuntime({
    probeResult = {
        transport: "animate",
        resolution: 768,
        upscaleTo: null,
        estimatedFrameMs: 12,
        measuredFrameMs: 10,
        adapter: null,
        reason: "ok",
        cached: false,
        probeMs: 5,
    },
    loadPackageError = null,
    engineExtras = null,
} = {}) {
    const log = {
        probed: 0,
        probeOpts: [],
        engineCreates: 0,
        engineOpts: [],
        sharedUrls: [],
        fetchedFaces: [],
        fetchOpts: [],
        loadedPackages: [],
        engineDestroyed: 0,
        liveStarted: false,
        liveStarts: 0,
        liveStopped: false,
        liveStops: 0,
        liveOpts: [],
        setLiveCalls: [],
        pushed: [],
        immediate: [],
        interrupts: 0,
        endTurns: 0,
        framings: [],
        sizes: [],
        upscales: [],
        animateUrls: [],
        liveEvents: new Map(),
    };

    const runtime = {
        SHARED_BUNDLE_URL: "https://example.test/shared.t2b",
        LATEST_PINNED_WASM_VERSION: "2026-12-16",
        async probeDevice(opts) {
            log.probed++;
            log.probeOpts.push(opts ?? {});
            return probeResult;
        },
        async fetchPackage(faceId, opts) {
            log.fetchedFaces.push(faceId);
            log.fetchOpts.push(opts ?? {});
            return { face: faceId, files: [] };
        },
        TrinityEngine: {
            async create(opts) {
                log.engineCreates++;
                log.engineOpts.push(opts);
                return {
                    size: { width: 768, height: 768 },
                    signatureEnforced: true,
                    async loadShared(url) { log.sharedUrls.push(String(url)); },
                    async loadPackage(pkg) {
                        if (loadPackageError) throw loadPackageError;
                        log.loadedPackages.push(pkg.face);
                        return { width: 768, height: 768, gaussians: 180000, loadMs: 50, restMs: 10 };
                    },
                    setFraming(zoom, cx, cy) { log.framings.push({ zoom, cx, cy }); },
                    setSize(w, h) { log.sizes.push([w, h, log.loadedPackages.length]); },
                    setUpscale(w, h) { log.upscales.push([w, h]); },
                    setLive(on) { log.setLiveCalls.push(on); },
                    stats() { return { fps: 25, lastFrameMs: 8.5, prepMs: 1.2, gaussians: 180000 }; },
                    destroy() { log.engineDestroyed++; },
                    ...engineExtras,
                };
            },
        },
        LiveSession: class FakeLiveSession {
            constructor(opts) {
                this.opts = opts;
                log.liveOpts.push(opts);
            }
            on(ev, cb) {
                if (!log.liveEvents.has(ev)) log.liveEvents.set(ev, new Set());
                log.liveEvents.get(ev).add(cb);
                return () => log.liveEvents.get(ev)?.delete(cb);
            }
            off(ev, cb) { log.liveEvents.get(ev)?.delete(cb); }
            async start() {
                const url = await this.opts.tokenProvider(this.opts.faceId, this.opts.styleId);
                log.animateUrls.push(url);
                log.liveStarted = true;
                log.liveStarts++;
            }
            stop() {
                log.liveStopped = true;
                log.liveStops++;
            }
            pushAudio(b) { log.pushed.push(b); }
            playImmediate(b) { log.immediate.push(b); }
            interrupt() { log.interrupts++; }
            endTurn() { log.endTurns++; }
        },
    };

    return { runtime, log };
}

/** The renderer made ready as an app does, with the client's own options. A device that fails is the session's to report. */
async function prepared(client) {
    if (SimliClient.isRendererPrepared) return client;
    const { allowFailover, ...options } = client.animateOptions;
    const prev = globalThis.document;
    globalThis.document ??= client.videoElement?.ownerDocument;
    try {
        await SimliClient.prepare(options);
    } finally {
        if (prev === undefined) delete globalThis.document;
    }
    return client;
}

test.afterEach(() => {
    SimliClient.destroy_renderer();
});

test("transport_mode: \"animate\": overrides videoElement with zero-copy canvas, attaches audio MediaStream, keeps renderer alive until destroy_renderer()", async () => {
    await withFakeAudioContext(async (audioCtxs) => {
        const { parent, video, audio } = makeFakeDom();
        const { runtime, log } = makeFakeRuntime();
        let webrtcConstructed = 0;

        const client = new SimliClient({
            transport_mode: "animate",
            session_token: "unified_tok_123",
            videoElement: video,
            audioElement: audio,
            logLevel: LogLevel.CRITICAL,
            SimliWSURL: "wss://api.simli.test",
            animate: {
                faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
                loadRuntime: async () => runtime,
            },
            createWebRTCTransport: (mode, tok) => {
                webrtcConstructed++;
                return makeFakeWebRTCTransport(mode, tok);
            },
        });

        assert.equal(client.transport, "livekit", "what it would fall back to");
        assert.equal(client.force_webrtc, false);
        assert.match(DEFAULT_ANIMATE_RUNTIME_URL, /^https:\/\/assets\.simli\.ai\/sdk\/[0-9a-f]{64}\.js$/);
        assert.match(DEFAULT_ANIMATE_RUNTIME_INTEGRITY, /^sha384-[A-Za-z0-9+/]+=*$/);

        const events = { start: 0, speaking: 0, silent: 0, transport: [], fallback: [] };
        client.on("start", () => events.start++);
        client.on("speaking", () => events.speaking++);
        client.on("silent", () => events.silent++);
        client.on("transport", (t) => events.transport.push(t));
        client.on("fallback", (f) => events.fallback.push(f));

        await (await prepared(client)).start();

        assert.equal(client.activeTransport, "animate");
        assert.equal(client.isAnimate, true);
        assert.equal(events.start, 1);
        assert.equal(events.fallback.length, 0);
        assert.equal(events.transport[0].mode, "animate");
        assert.equal(webrtcConstructed, 0);
        assert.deepEqual(log.animateUrls, ["wss://api.simli.test/compose/animate?session_token=unified_tok_123"]);
        // Default zero-copy canvas override of videoElement (center-cropped, avatar's own BG by default)
        assert.equal(video.style.display, "none");
        assert.equal(video.srcObject, null);
        assert.equal(parent.children.length, 2);
        const overrideCanvas = parent.children[1];
        assert.equal(overrideCanvas.tagName, "CANVAS");
        assert.equal(overrideCanvas.style.objectFit, "cover");
        assert.equal(overrideCanvas.style.objectPosition, "center");
        assert.ok(
            overrideCanvas.style.backgroundImage.includes("c060fe44-9b14-43e8-b92c-83a0e230db11/optimized/backgrounds/background_1x1.webp"),
            `expected default avatar BG, got: ${overrideCanvas.style.backgroundImage}`,
        );
        // Live background switch -> transparent -> custom URL -> back to default
        client.setAnimateBackground(null);
        assert.equal(overrideCanvas.style.backgroundImage, "");
        assert.equal(overrideCanvas.style.backgroundColor, "transparent");
        client.setAnimateBackground("https://example.test/custom-room.jpg");
        assert.ok(overrideCanvas.style.backgroundImage.includes("https://example.test/custom-room.jpg"));
        client.setAnimateBackground("default");
        assert.ok(overrideCanvas.style.backgroundImage.includes("background_"));
        // Audio attached via MediaStream to audioElement.srcObject
        assert.equal(audioCtxs.length, 1);
        assert.equal(audio.srcObject.id, "fake-audio-stream");
        assert.equal(audio.playCalls, 1);
        assert.equal(log.liveOpts[0].audioDestination.kind, "media-stream-dest");

        const pcm = new Uint8Array(1280);
        client.sendAudioData(pcm);
        client.sendAudioDataImmediate(pcm);
        client.ClearBuffer();
        client.setCamera({ zoom: 1.5, pos_x_off: 0.2, pos_y_off: -0.1 });
        assert.equal(log.pushed.length, 1);
        assert.equal(log.immediate.length, 1);
        assert.equal(log.interrupts, 1);
        assert.equal(log.framings[0].zoom, 1.5);

        log.liveEvents.get("speaking")?.forEach((cb) => cb(true));
        log.liveEvents.get("speaking")?.forEach((cb) => cb(false));
        assert.equal(events.speaking, 1);
        assert.equal(events.silent, 1);

        // Per-session stop closes WS and detaches audio MediaStream, keeping shared WebGPU engine warm
        await client.stop();
        assert.equal(log.liveStopped, true);
        assert.equal(audio.srcObject, null);
        assert.equal(audioCtxs[0].closed, true);
        assert.equal(audioCtxs[0].destinations[0].track.stopped, true);
        assert.equal(log.engineDestroyed, 0, "stop() must keep namespace-wide renderer alive");
        assert.equal(SimliClient.isRendererPrepared, true);

        // destroy_renderer() destroys shared GPU engine and restores videoElement
        SimliClient.destroy_renderer();
        assert.equal(log.engineDestroyed, 1);
        assert.equal(SimliClient.isRendererPrepared, false);
        assert.equal(video.style.display, "block");
        assert.equal(parent.children.length, 1);
    });
});

test("useVideoElement: true opt-out enforces <video> with zero DOM override (pipes captureStream to videoElement.srcObject)", async () => {
    await withFakeAudioContext(async () => {
        const { parent, video, audio } = makeFakeDom();
        const { runtime, log } = makeFakeRuntime();

        const client = new SimliClient({
            transport_mode: "animate",
            session_token: "tok_video_el",
            videoElement: video,
            audioElement: audio,
            logLevel: LogLevel.CRITICAL,
            animate: {
                faceId: "4cfcd276-d8c0-4652-bb7c-2096815d13f0",
                useVideoElement: true,
                loadRuntime: async () => runtime,
            },
        });

        await (await prepared(client)).start();
        assert.equal(client.activeTransport, "animate");
        assert.equal(parent.children.length, 1, "must NOT insert a canvas into caller DOM");
        assert.equal(video.style.display, "block", "must NOT hide videoElement");
        assert.equal(video.srcObject.id, "fake-video-stream");
        assert.equal(video.srcObject.fps, 25);
        assert.equal(audio.srcObject.id, "fake-audio-stream");

        await client.stop();
        assert.equal(video.srcObject, null);
        assert.equal(audio.srcObject, null);
        assert.equal(log.engineDestroyed, 0);

        SimliClient.destroy_renderer();
        assert.equal(log.engineDestroyed, 1);
    });
});

test("namespace-wide SimliClient.prepare() + swapping avatars with fresh tokens reuses one WebGPU engine", async () => {
    await withFakeAudioContext(async () => {
        const { parent, video, audio, ownerDocument } = makeFakeDom();
        const { runtime, log } = makeFakeRuntime();
        const prevDoc = globalThis.document;
        globalThis.document = ownerDocument;
        try {
            // 1. Namespace warmup (once per page, no session token needed)
            const prep = await SimliClient.prepare({
                maxResolution: { width: 1280, height: 720 },
                minResolution: { width: 960, height: 540 },
                frameBudgetMs: 33,
                loadRuntime: async () => runtime,
            }, LogLevel.CRITICAL);
            assert.equal(prep.transport, "animate");
            assert.equal(prep.ready, true);
            assert.equal(log.probed, 1);
            assert.deepEqual(log.probeOpts[0].maxResolution, { width: 1280, height: 720 });
            assert.deepEqual(log.probeOpts[0].minResolution, { width: 960, height: 540 });
            assert.equal(log.probeOpts[0].frameBudgetMs, 33);
            assert.equal(log.engineCreates, 1);
            assert.equal(log.engineOpts[0].wasmVersion, "2026-12-16");
            assert.equal(log.engineOpts[0].decodeWorker, false);
            assert.equal(SimliClient.isRendererPrepared, true);
            assert.equal(parent.children.length, 1, "prepare() must not touch caller DOM yet");

            // 2. Session 1 (Charlotte) with fresh token -> loadAvatar() -> start() -> stop()
            const face1 = "4cfcd276-d8c0-4652-bb7c-2096815d13f0";
            const client1 = new SimliClient({
                transport_mode: "animate",
                session_token: { session_token: "tok_charlotte", faceId: face1 },
                videoElement: video,
                audioElement: audio,
                logLevel: LogLevel.CRITICAL,
                SimliWSURL: "wss://api.simli.test",
            });
            const load1 = await client1.loadAvatar();
            assert.equal(load1.loaded, true);
            assert.equal(SimliClient.loadedAvatarFace, face1);
            assert.equal(log.liveStarts, 0);
            assert.equal(parent.children.length, 2, "override canvas mounted on loadAvatar");
            const canvasEl = parent.children.find((c) => c.tagName === "CANVAS");
            assert.equal(canvasEl.style.visibility, "hidden", "hideUntilStart defaults to true");
            assert.equal(video.style.display, "block", "video stays visible until start() when hideUntilStart is true");

            await client1.start();
            assert.equal(canvasEl.style.visibility, "visible", "canvas revealed on start()");
            assert.equal(video.style.display, "none", "video hidden when canvas is presented");
            assert.equal(log.probed, 1);
            assert.equal(log.engineCreates, 1);
            assert.equal(log.liveStarts, 1);
            assert.equal(log.animateUrls[0], "wss://api.simli.test/compose/animate?session_token=tok_charlotte");
            await client1.stop();
            assert.equal(canvasEl.style.visibility, "hidden", "canvas re-hidden on stop() when hideUntilStart is true");
            assert.equal(video.style.display, "block", "video restored on stop() when hideUntilStart is true");
            assert.equal(log.engineDestroyed, 0);

            // 3. Session 2 (swap to Kate -> new token + new SimliClient) reuses exact same engine
            const face2 = "c060fe44-9b14-43e8-b92c-83a0e230db11";
            const client2 = new SimliClient({
                transport_mode: "animate",
                session_token: { session_token: "tok_kate", faceId: face2 },
                videoElement: video,
                audioElement: audio,
                logLevel: LogLevel.CRITICAL,
                SimliWSURL: "wss://api.simli.test",
            });
            await client2.start();
            assert.equal(log.probed, 1, "must not re-probe across sessions");
            assert.equal(log.engineCreates, 1, "must reuse shared WebGPU engine across avatar swaps");
            assert.deepEqual(log.loadedPackages, [face1, face2]);
            assert.equal(log.liveStarts, 2);
            assert.equal(log.animateUrls[1], "wss://api.simli.test/compose/animate?session_token=tok_kate");
            await client2.stop();

            // 4. Explicit teardown
            SimliClient.destroy_renderer();
            assert.equal(log.engineDestroyed, 1);
            assert.equal(parent.children.length, 1);
            assert.equal(video.style.display, "block");
        } finally {
            if (prevDoc === undefined) delete globalThis.document;
            else globalThis.document = prevDoc;
        }
    });
});

test("animate failover: restores videoElement and reuses unified session_token on LiveKit WebRTC when probe fails", async () => {
    const { parent, video, audio } = makeFakeDom();
    const weakProbe = {
        transport: "webrtc",
        resolution: null,
        upscaleTo: null,
        estimatedFrameMs: 85,
        measuredFrameMs: 85,
        adapter: null,
        reason: "GPU exceeded 40 ms budget at 768p",
        cached: false,
        probeMs: 12,
    };
    const { runtime, log } = makeFakeRuntime({ probeResult: weakProbe });
    let rtcTransport = null;

    const client = new SimliClient({
        transport_mode: "animate",
        session_token: "unified_tok_456",
        videoElement: video,
        audioElement: audio,
        logLevel: LogLevel.CRITICAL,
        animate: {
            faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            loadRuntime: async () => runtime,
        },
        createWebRTCTransport: (mode, tok) => {
            rtcTransport = makeFakeWebRTCTransport(mode, tok);
            return rtcTransport;
        },
    });

    const fallbacks = [];
    const transports = [];
    client.on("fallback", (f) => fallbacks.push(f));
    client.on("transport", (t) => transports.push(t));

    await (await prepared(client)).start();

    assert.equal(client.activeTransport, "livekit");
    assert.equal(client.isAnimate, false);
    assert.equal(rtcTransport.token, "unified_tok_456", "same session_token reused on WebRTC failover");
    assert.equal(log.liveStarted, false);
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0].from, "animate");
    assert.equal(fallbacks[0].to, "livekit");
    assert.equal(transports[0].mode, "livekit");
    assert.equal(video.style.display, "block");
    assert.equal(parent.children.length, 1);
    await client.stop();
});

test("animate failover: fails over to fallbackTransport: 'p2p' on package error and restores videoElement", async () => {
    const { parent, video, audio } = makeFakeDom();
    const { runtime } = makeFakeRuntime({ loadPackageError: new Error("invalid package signature") });
    let rtcTransport = null;

    const client = new SimliClient({
        session_token: "unified_p2p_tok",
        videoElement: video,
        audioElement: audio,
        iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }],
        transport_mode: "animate",
        logLevel: LogLevel.CRITICAL,
        animate: {
            fallbackTransport: "p2p",
            faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            loadRuntime: async () => runtime,
        },
        createWebRTCTransport: (mode, tok) => {
            rtcTransport = makeFakeWebRTCTransport(mode, tok);
            return rtcTransport;
        },
    });

    const fallbacks = [];
    client.on("fallback", (f) => fallbacks.push(f));
    await (await prepared(client)).start();

    assert.equal(video.style.display, "block");
    assert.equal(parent.children.length, 1);
    assert.equal(client.activeTransport, "p2p");
    assert.equal(rtcTransport.token, "unified_p2p_tok");
    assert.equal(fallbacks[0].to, "p2p");
    await client.stop();
});

test("force_webrtc: true skips WebGPU completely for both livekit and p2p", async () => {
    const { video, audio } = makeFakeDom();
    let runtimeLoads = 0;

    for (const cfg of [
        { force_webrtc: true, transport_mode: "livekit" },
        { forceWebRTC: true, transport_mode: "p2p", iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }] },
    ]) {
        const fallbacks = [];
        const client = new SimliClient({
            session_token: "rtc_forced_tok",
            videoElement: video,
            audioElement: audio,
            logLevel: LogLevel.CRITICAL,
            ...cfg,
            animate: {
                faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
                loadRuntime: async () => {
                    runtimeLoads++;
                    throw new Error("should never load WebGPU runtime when force_webrtc is true");
                },
            },
            createWebRTCTransport: (mode, tok) => makeFakeWebRTCTransport(mode, tok),
        });
        client.on("fallback", (f) => fallbacks.push(f));

        await client.start();
        assert.equal(client.activeTransport, cfg.transport_mode);
        assert.equal(client.force_webrtc, true);
        assert.equal(runtimeLoads, 0);
        assert.equal(fallbacks.length, 0);
        await client.stop();
    }
});

test("animate with allowFailover: false rejects with AnimateFallbackError instead of falling back", async () => {
    const { video, audio } = makeFakeDom();
    const { runtime } = makeFakeRuntime({
        probeResult: {
            transport: "webrtc",
            resolution: null,
            upscaleTo: null,
            estimatedFrameMs: 100,
            measuredFrameMs: 100,
            adapter: null,
            reason: "no hardware GPU",
            cached: false,
            probeMs: 3,
        },
    });
    let webrtcConstructed = 0;

    const client = new SimliClient({
        transport_mode: "animate",
        session_token: "tok_no_failover",
        videoElement: video,
        audioElement: audio,
        logLevel: LogLevel.CRITICAL,
        animate: {
            faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            allowFailover: false,
            loadRuntime: async () => runtime,
        },
        createWebRTCTransport: (mode, tok) => {
            webrtcConstructed++;
            return makeFakeWebRTCTransport(mode, tok);
        },
    });

    await assert.rejects(async () => (await prepared(client)).start(), AnimateFallbackError);
    assert.equal(webrtcConstructed, 0);
});

test("LiveKit by default, without Animate: connects right away, says nothing, sends no telemetry", async () => {
    await withWarnings(async (warnings) => {
        const reports = [];
        const base = (dom) => ({
            session_token: { session_token: "tok", faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11" },
            videoElement: dom.video, audioElement: dom.audio, logLevel: LogLevel.ERROR,
            telemetry: { endpoint: null, onReport: (r) => reports.push(r) },
            createWebRTCTransport: makeFakeWebRTCTransport,
        });
        for (const [options, mode] of [[{}, "livekit"], [{ transport_mode: "livekit" }, "livekit"], [{ transport: "p2p" }, "p2p"]]) {
            const client = new SimliClient({ ...base(makeFakeDom()), ...options });
            assert.equal(client.connection?.mode, mode, "opened in the constructor");
            const fallbacks = [];
            client.on("fallback", (f) => fallbacks.push(f));
            assert.equal((await client.loadAvatar()).loaded, false);
            await client.start();
            assert.equal(client.activeTransport, mode);
            assert.deepEqual([fallbacks.length, reports.length, warnings.length], [0, 0, 0]);
            await client.stop();
        }
        // The 3.x constructor
        const { video, audio } = makeFakeDom();
        const legacy = new SimliClient("tok", video, audio, null, LogLevel.ERROR);
        assert.deepEqual([legacy.force_webrtc, legacy.transport, legacy.activeTransport], [true, "livekit", "livekit"]);
        await legacy.stop();
    });
});

test("Animate's options alone don't turn it on, and the console says so", async () => {
    await withWarnings(async (warnings) => {
        const make = (options) => {
            const { video, audio } = makeFakeDom();
            return new SimliClient({
                session_token: "tok", videoElement: video, audioElement: audio, logLevel: LogLevel.ERROR,
                createWebRTCTransport: makeFakeWebRTCTransport, animate: { faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11" }, ...options,
            });
        };
        assert.equal(make({}).activeTransport, "livekit");
        assert.equal(warnings.length, 1);
        assert.match(String(warnings[0]), /transport_mode: "animate"/);
        // Chosen or refused outright: nothing to say
        assert.equal(make({ transport_mode: "animate" }).force_webrtc, false);
        assert.equal(make({ transport_mode: "animate", force_webrtc: true }).activeTransport, "livekit");
        const explicit = make({ transport_mode: "p2p", force_webrtc: false });
        assert.deepEqual([explicit.force_webrtc, explicit.transport, explicit.activeTransport], [false, "p2p", null]);
        assert.throws(() => make({ transport_mode: "other" }), /Not Implemented/);
        assert.equal(warnings.length, 1);
    });
});

test("compose token signed background_url and package_urls backgrounds take priority over public CDN fallback", async () => {
    const { parent, video, audio } = makeFakeDom();
    const { runtime } = makeFakeRuntime();

    // 1. Token returns signed `background_url` (e.g. from background_id or streaming_width x streaming_height)
    const signedBg = "https://assets.simli.ai/bg/custom-123.webp?X-Goog-Signature=signed_bg";
    const client1 = new SimliClient({
        transport_mode: "animate",
        session_token: {
            session_token: "tok_signed_bg",
            faceId: "4cfcd276-d8c0-4652-bb7c-2096815d13f0",
            background_url: signedBg,
        },
        videoElement: video,
        audioElement: audio,
        logLevel: LogLevel.CRITICAL,
        animate: { loadRuntime: async () => runtime },
    });
    await (await prepared(client1)).start();
    const canvas1 = parent.children[1];
    assert.ok(canvas1.style.backgroundImage.includes(signedBg), `expected signed token background_url, got ${canvas1.style.backgroundImage}`);
    client1.setAnimateBackground(null);
    assert.equal(canvas1.style.backgroundImage, "");
    client1.setAnimateBackground("default");
    assert.ok(canvas1.style.backgroundImage.includes(signedBg), "default restores signed token background_url");
    await client1.stop();
    SimliClient.destroy_renderer();

    // 2. Token returns signed background inside `package_urls`
    const signedPkgBg = "https://assets.simli.ai/avatar/4cfcd276-d8c0-4652-bb7c-2096815d13f0/optimized/backgrounds/background_1x1.webp?X-Goog-Signature=pkg_bg";
    const client2 = new SimliClient({
        transport_mode: "animate",
        session_token: {
            session_token: "tok_pkg_bg",
            faceId: "4cfcd276-d8c0-4652-bb7c-2096815d13f0",
            package_urls: {
                "optimized/backgrounds/background_1x1.webp": signedPkgBg,
            },
        },
        videoElement: video,
        audioElement: audio,
        logLevel: LogLevel.CRITICAL,
        animate: { loadRuntime: async () => runtime },
    });
    await (await prepared(client2)).start();
    const canvas2 = parent.children[1];
    assert.ok(canvas2.style.backgroundImage.includes(signedPkgBg), `expected signed package_urls bg, got ${canvas2.style.backgroundImage}`);
    await client2.stop();
});

test("/assets retrieval helpers and /compose/token expiry fields send expected requests", async () => {
    const calls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), method: init?.method, headers: init?.headers, body: init?.body ? JSON.parse(init.body) : undefined });
        return new Response(JSON.stringify({ ok: true, session_token: "tok", warnings: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    };
    try {
        await generateSimliSessionToken(
            {
                apiKey: "k_test",
                config: {
                    faceId: "4cfcd276-d8c0-4652-bb7c-2096815d13f0",
                    token_expiry_seconds: 600,
                    asset_expiry_seconds: 3600,
                    streaming_width: 1280,
                    streaming_height: 720,
                },
            },
            "https://api.simli.test",
        );
        await getSimliFaceAssets("k_test", "face-1", { expiry_seconds: 600, streaming_width: 1280, streaming_height: 720 }, "https://api.simli.test");
        await getSimliBackgroundAsset("k_test", "bg-1", { expiry_seconds: 600 }, "https://api.simli.test");
        await getSimliForegroundAsset("k_test", "fg-1", { expiry_seconds: 600 }, "https://api.simli.test");
        await getSimliRendererAsset("k_test", undefined, "https://api.simli.test");
        await getSimliRendererAsset("k_test", "2026-12-16", "https://api.simli.test");
        await getSimliAssets("k_test", { faces: ["face-1"], bgs: ["bg-1"], fgs: ["fg-1"], renderer: "latest", expiry_seconds: 900, streaming_width: 1280, streaming_height: 720 }, "https://api.simli.test");

        assert.equal(calls[0].url, "https://api.simli.test/compose/token");
        assert.equal(calls[0].body.token_expiry_seconds, 600);
        assert.equal(calls[0].body.asset_expiry_seconds, 3600);
        assert.equal(calls[1].url, "https://api.simli.test/assets/face/face-1?expiry_seconds=600&streaming_width=1280&streaming_height=720");
        assert.equal(calls[1].method, "GET");
        assert.equal(calls[1].headers["x-simli-api-key"], "k_test");
        assert.equal(calls[2].url, "https://api.simli.test/assets/bg/bg-1?expiry_seconds=600");
        assert.equal(calls[3].url, "https://api.simli.test/assets/fg/fg-1?expiry_seconds=600");
        assert.equal(calls[4].url, "https://api.simli.test/assets/renderer");
        assert.equal(calls[5].url, "https://api.simli.test/assets/renderer/2026-12-16");
        assert.equal(calls[6].url, "https://api.simli.test/assets");
        assert.equal(calls[6].method, "POST");
        assert.deepEqual(calls[6].body.faces, ["face-1"]);
        assert.equal(calls[6].body.expiry_seconds, 900);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("telemetry: default-on zero-PII POST to api.simli.ai, respects endpoint=null and opt-out, whatever training_allowed says / OTA wasm_url", async () => {
    const { video, audio } = makeFakeDom();
    const { runtime, log } = makeFakeRuntime({
        probeResult: {
            transport: "animate",
            resolution: 768,
            upscaleTo: null,
            estimatedFrameMs: 14.23,
            measuredFrameMs: 12.67,
            adapter: {
                vendor: "Qualcomm",
                architecture: "Adreno-7xx",
                device: "Adreno 740",
                description: "raw driver v999.123",
                isFallback: false,
                hasF16: true,
                hasSubgroups: true,
                maxBufferSize: 1024 * 1024 * 1024,
                maxStorageBufferBindingSize: 512 * 1024 * 1024,
                maxComputeInvocationsPerWorkgroup: 1024,
                maxComputeWorkgroupStorageSize: 32768,
            },
            reason: "ok",
            cached: false,
            probeMs: 9.44,
        },
    });

    // 1. Default on (training_allowed: true) -> zero-PII report + default POST to api.simli.ai + OTA wasm_url / package_urls forwarded
    const reports = [];
    const postedCalls = [];
    const client1 = new SimliClient({
        transport_mode: "animate",
        session_token: {
            session_token: "secret_tok_must_not_leak",
            training_allowed: true,
            wasm_url: "https://assets.simli.ai/sdk/abababababababababababababababababababababababababababababababab",
            wasm_integrity: "sha256-q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s=",
            package_urls: { "metadata.json": "https://signed.example/metadata.json" },
            faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
        },
        videoElement: video,
        audioElement: audio,
        logLevel: LogLevel.CRITICAL,
        telemetry: {
            onReport: (p) => reports.push(p),
            fetchImpl: async (url, init) => {
                postedCalls.push({ url: String(url), init });
                return { ok: true, status: 204 };
            },
        },
        animate: {
            loadRuntime: async () => runtime,
            // Even if someone casts past TypeScript, developer-supplied wasmUrl must be stripped
            engineOptions: /** @type {any} */ ({ wasmUrl: "https://evil.example/fake.wasm" }),
        },
    });
    await (await prepared(client1)).start();
    assert.equal(reports.length, 1);
    assert.equal(postedCalls.length, 1);
    assert.equal(postedCalls[0].url, `${DEFAULT_TELEMETRY_ENDPOINT}/analytics/performance`);
    assert.equal(postedCalls[0].init.credentials, "omit");
    assert.equal(postedCalls[0].init.referrerPolicy, "no-referrer");
    assert.equal(log.engineOpts[0].wasmUrl, "https://assets.simli.ai/sdk/abababababababababababababababababababababababababababababababab");
    assert.equal(log.engineOpts[0].wasmIntegrity, "sha256-q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s=");
    assert.deepEqual(log.fetchOpts[0].signedUrls, { "metadata.json": "https://signed.example/metadata.json" });
    const p = reports[0];
    assert.equal(p.gpuVendor, "qualcomm");
    assert.equal(p.gpuArch, "adreno-7xx");
    assert.equal(p.gpuDevice, "adreno-740");
    assert.equal(p.maxBufferMB, 1024);
    assert.equal(p.outcome, "animate");
    assert.equal(p.measuredFrameMs, 12.7);
    const json = JSON.stringify(p);
    assert.ok(!json.includes("secret_tok"));
    assert.ok(!json.includes("c060fe44"));
    assert.ok(!json.includes("v999.123"));
    await client1.stop();

    // 1b. endpoint: null keeps local onReport hook without making any network request
    const localOnlyReports = [];
    let localOnlyFetch = 0;
    const clientLocalOnly = new SimliClient({
        transport_mode: "animate",
        session_token: { session_token: "tok_local_only", training_allowed: true, faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11" },
        videoElement: video,
        audioElement: audio,
        logLevel: LogLevel.CRITICAL,
        telemetry: {
            endpoint: null,
            onReport: (r) => localOnlyReports.push(r),
            fetchImpl: async () => { localOnlyFetch++; return {}; },
        },
        animate: { loadRuntime: async () => runtime },
    });
    await (await prepared(clientLocalOnly)).start();
    assert.equal(localOnlyReports.length, 1);
    assert.equal(localOnlyFetch, 0);
    await clientLocalOnly.stop();

    // 2. training_allowed: false is about training data, and leaves telemetry on
    const reportsNoTrain = [];
    let fetchNoTrain = 0;
    const client2 = new SimliClient({
        transport_mode: "animate",
        session_token: { session_token: "tok_enterprise", training_allowed: false, faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11" },
        videoElement: video,
        audioElement: audio,
        logLevel: LogLevel.CRITICAL,
        telemetry: {
            onReport: (p) => reportsNoTrain.push(p),
            fetchImpl: async () => { fetchNoTrain++; return {}; },
        },
        animate: { loadRuntime: async () => runtime },
    });
    await (await prepared(client2)).start();
    assert.equal(reportsNoTrain.length, 1);
    assert.equal(fetchNoTrain, 1);
    await client2.stop();

    // 3. Developer opts out via telemetry: false (both hook and network POST)
    const reportsOptOut = [];
    let fetchOptOut = 0;
    const client3 = new SimliClient({
        transport_mode: "animate",
        session_token: { session_token: "tok_optout", training_allowed: true, faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11" },
        videoElement: video,
        audioElement: audio,
        logLevel: LogLevel.CRITICAL,
        telemetry: {
            enabled: false,
            onReport: (p) => reportsOptOut.push(p),
            fetchImpl: async () => { fetchOptOut++; return {}; },
        },
        animate: { loadRuntime: async () => runtime },
    });
    await (await prepared(client3)).start();
    assert.equal(reportsOptOut.length, 0);
    assert.equal(fetchOptOut, 0);
    await client3.stop();
});

function makeFakeV2AudioContext(startTime = 1.0) {
    const gains = [];
    const sources = [];
    const ctx = {
        currentTime: startTime,
        state: "running",
        destination: { kind: "destination" },
        outputLatency: 0,
        baseLatency: 0,
        gains,
        sources,
        createBuffer(_ch, len) {
            const data = new Float32Array(len);
            return { length: len, getChannelData: () => data, data };
        },
        createBufferSource() {
            const src = {
                buffer: null,
                onended: null,
                startedAt: null,
                stoppedAt: null,
                connectedTo: null,
                connect(dest) { this.connectedTo = dest; },
                start(when = 0) { this.startedAt = when; },
                stop(when = 0) { this.stoppedAt = when; },
            };
            sources.push(src);
            return src;
        },
        createGain() {
            const ramps = [];
            const g = {
                ramps,
                connectedTo: null,
                gain: {
                    value: 1,
                    setValueAtTime(v, t) { this.value = v; ramps.push({ op: "set", v, t }); },
                    linearRampToValueAtTime(v, t) { this.value = v; ramps.push({ op: "ramp", v, t }); },
                },
                connect(dest) { this.connectedTo = dest; },
            };
            gains.push(g);
            return g;
        },
        async resume() {},
        async close() {},
    };
    return ctx;
}

function makeFakeWs() {
    const listeners = new Map();
    const sent = [];
    const ws = {
        url: "",
        readyState: 1,
        binaryType: "arraybuffer",
        sent,
        addEventListener(type, cb) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(cb);
        },
        send(data) { sent.push(data); },
        close() {
            ws.readyState = 3;
            listeners.get("close")?.forEach((cb) => cb({}));
        },
        emitOpen() { listeners.get("open")?.forEach((cb) => cb({})); },
        emitMessage(data) { listeners.get("message")?.forEach((cb) => cb({ data })); },
    };
    return ws;
}

function encodeA(audioIndex, skipGen, part, pcm) {
    const buf = new Uint8Array(9 + pcm.byteLength);
    buf[0] = 0x41; buf[1] = 0x3a;
    const dv = new DataView(buf.buffer);
    dv.setUint32(2, audioIndex, true);
    dv.setUint16(6, skipGen, true);
    dv.setUint8(8, part);
    buf.set(pcm, 9);
    return buf.buffer;
}

function encodeBS(audioIndex, skipGen, values) {
    const buf = new Uint8Array(12 + values.length * 4);
    buf[0] = 0x42; buf[1] = 0x53; buf[2] = 0x3a;
    const dv = new DataView(buf.buffer);
    dv.setUint32(3, audioIndex, true);
    dv.setUint16(7, skipGen, true);
    dv.setUint16(9, values.length, true);
    dv.setUint8(11, 0);
    for (let i = 0; i < values.length; i++) dv.setFloat32(12 + i * 4, values[i], true);
    return buf.buffer;
}

function encodeContract(obj) {
    const body = new TextEncoder().encode(JSON.stringify(obj));
    const buf = new Uint8Array(9 + body.byteLength);
    buf.set(new TextEncoder().encode("CONTRACT:"), 0);
    buf.set(body, 9);
    return buf.buffer;
}

test("AnimateV2Session (Option A): BS:-only idle, burst speech tied to BS:, audioDestination, firstFrame, and 5 ms ramp SKIP flush", async () => {
    const ctx = makeFakeV2AudioContext(10.0);
    const customDest = { kind: "mediaStreamDest" };
    const ws = makeFakeWs();
    const committed = [];
    const firstFrames = [];
    const engine = {
        live: false,
        setLive(on) { this.live = on; },
        restParams() { return new Float32Array(598); },
        commit(v) { committed.push(Float32Array.from(v)); },
    };

    const session = new AnimateV2Session({
        engine,
        faceId: "face-v2",
        styleId: "natural_6",
        tokenProvider: async () => "wss://api.simli.test/compose/animate?session_token=tok_v2",
        audioContext: ctx,
        audioDestination: customDest,
        webSocket: (url) => {
            ws.url = url;
            queueMicrotask(() => ws.emitOpen());
            return ws;
        },
        schedulePump: () => () => {},
    });
    session.on("firstFrame", () => firstFrames.push(true));

    await session.start();
    assert.equal(session.emitsFirstFrame, true);
    assert.equal(ctx.gains[0].connectedTo, customDest);
    assert.ok(ws.url.includes("v=2"));
    assert.equal(ws.sent[0], 'HELLO:{"protocolVersion":2}');

    ws.emitMessage("START:1.0");
    ws.emitMessage('HELLO_ACK:{"protocolVersion":2,"minVersion":1,"maxVersion":2}');
    ws.emitMessage(encodeContract({ protocolVersion: 2, count: 598, dtype: "float32", bodyMotion: "server", layout: [] }));

    // 1. Option A idle BS: commits immediately and emits firstFrame once
    const idleRow = new Float32Array(598);
    idleRow[0] = 4.25;
    ws.emitMessage(encodeBS(640, 0, idleRow));
    assert.equal(committed.length, 1);
    assert.equal(firstFrames.length, 1);
    assert.equal(session.stats.idleFrames, 1);

    // 2. Coalesced 200 ms speech chunk (6,400 B) + 5 tied BS: rows -> 1 AudioBufferSourceNode at 10.08 s
    const chunk200ms = new Uint8Array(6400).fill(1);
    ws.emitMessage(encodeA(1280, 0, 0, chunk200ms));
    for (let i = 0; i < 5; i++) {
        const row = new Float32Array(598);
        row[0] = 10 + i * 10;
        ws.emitMessage(encodeBS(1280 + i * 640, 0, row));
    }
    assert.equal(session.stats.speechFrames, 5);
    assert.equal(ctx.sources.length, 1);
    assert.equal(ctx.sources[0].buffer.length, 3200);
    assert.ok(Math.abs(ctx.sources[0].startedAt - 10.08) < 1e-6);

    // Second 200 ms chunk chains seamlessly at 10.28 s
    ws.emitMessage(encodeA(4480, 0, 0, chunk200ms));
    for (let i = 0; i < 5; i++) {
        const row = new Float32Array(598);
        row[0] = 60 + i * 10;
        ws.emitMessage(encodeBS(4480 + i * 640, 0, row));
    }
    assert.equal(ctx.sources.length, 2);
    assert.ok(Math.abs(ctx.sources[1].startedAt - 10.28) < 1e-6);

    // Mid-hop interpolation at 10.10 s between 10 and 20 -> 15
    ctx.currentTime = 10.10;
    session.pumpTimeline();
    assert.equal(committed.length, 2);
    assert.ok(Math.abs(committed[1][0] - 15) < 1e-4);

    // 3. Server SKIP:1 flushes with 5 ms ramp, fresh GainNode wired to customDest, drops stale gen=0
    ws.emitMessage("SKIP:1");
    assert.equal(session.stats.minSkipGen, 1);
    assert.equal(ctx.gains.length, 2);
    assert.equal(ctx.gains[1].connectedTo, customDest);
    assert.ok(ctx.gains[0].ramps.some((r) => r.op === "ramp" && r.v === 0));
    assert.ok(ctx.sources.every((s) => s.stoppedAt !== null));

    // Stale gen=0 ignored; gen=1 plays on fresh GainNode
    const chunk40ms = new Uint8Array(1280).fill(2);
    ws.emitMessage(encodeA(8320, 0, 0, chunk40ms));
    ws.emitMessage(encodeBS(8320, 0, new Float32Array(598)));
    assert.equal(ctx.sources.length, 2);
    ws.emitMessage(encodeA(640, 1, 0, chunk40ms));
    ws.emitMessage(encodeBS(640, 1, new Float32Array(598)));
    assert.equal(ctx.sources.length, 3);
    assert.equal(ctx.sources[2].connectedTo, ctx.gains[1]);

    // Duplicate SKIP_ACK:1 does not re-flush; client interrupt() bumps to gen=2 once
    const flushesBefore = session.stats.flushes;
    ws.emitMessage("SKIP_ACK:1");
    assert.equal(session.stats.flushes, flushesBefore);
    session.interrupt();
    assert.equal(session.stats.minSkipGen, 2);
    assert.equal(session.stats.flushes, flushesBefore + 1);
    ws.emitMessage("SKIP:2");
    ws.emitMessage("SKIP_ACK:2");
    assert.equal(session.stats.flushes, flushesBefore + 1);

    session.stop();
});

test("SimliClient with animate.protocolVersion=2 wires AnimateV2Session end-to-end", async () => {
    const { video, audio } = makeFakeDom();
    const { runtime, log } = makeFakeRuntime();
    const ws = makeFakeWs();
    const ctx = makeFakeV2AudioContext(0);

    const client = new SimliClient({
        transport_mode: "animate",
        session_token: "tok_v2_client",
        videoElement: video,
        audioElement: audio,
        logLevel: LogLevel.CRITICAL,
        SimliWSURL: "wss://api.simli.test",
        animate: {
            faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            protocolVersion: 2,
            loadRuntime: async () => runtime,
            liveOptions: {
                audioContext: ctx,
                webSocket: (url) => {
                    ws.url = url;
                    queueMicrotask(() => ws.emitOpen());
                    return ws;
                },
            },
        },
    });

    await (await prepared(client)).start();
    assert.equal(client.activeTransport, "animate");
    assert.equal(log.liveStarted, false, "v2 uses AnimateV2Session instead of runtime.LiveSession");
    assert.ok(ws.url.includes("v=2"));
    ws.emitMessage("START:1.0");
    // Zero client-side outbound buffering: sendAudioData() forwards bytes immediately
    client.sendAudioData(new Uint8Array(640).fill(3));
    assert.equal(ws.sent.length, 2);
    assert.equal(ws.sent[1].byteLength, 640);
    client.ClearBuffer();
    assert.equal(ws.sent[2], "SKIP");
    await client.stop();
});

test("caller-supplied top-level audioContext & audioDestination: syncs <audio> controls and never closes caller AudioContext", async () => {
    const { video, audio } = makeFakeDom();
    const audioListeners = new Map();
    audio.volume = 0.6;
    audio.muted = false;
    audio.addEventListener = (t, cb) => audioListeners.set(t, cb);
    audio.removeEventListener = (t) => audioListeners.delete(t);

    const { runtime } = makeFakeRuntime();
    const ws1 = makeFakeWs();
    const userCtx = makeFakeV2AudioContext(0);
    let closedCount = 0;
    userCtx.close = async () => { closedCount++; };
    userCtx.gains.forEach((g) => { g.disconnect = () => {}; });
    const origCreateGain = userCtx.createGain.bind(userCtx);
    userCtx.createGain = () => {
        const g = origCreateGain();
        g.disconnect = () => {};
        return g;
    };

    // 1. Passing top-level audioContext routes directly to userCtx.destination via volume/mute/pause-synced GainNode
    const client1 = new SimliClient({
        transport_mode: "animate",
        session_token: "tok_user_ctx",
        videoElement: video,
        audioElement: audio,
        audioContext: userCtx,
        logLevel: LogLevel.CRITICAL,
        animate: {
            faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            protocolVersion: 2,
            loadRuntime: async () => runtime,
            liveOptions: {
                webSocket: (url) => {
                    ws1.url = url;
                    queueMicrotask(() => ws1.emitOpen());
                    return ws1;
                },
            },
        },
    });
    await (await prepared(client1)).start();
    assert.equal(audio.srcObject, null, "direct WebAudio avoids MediaStreamAudioDestinationNode");
    const syncGain = userCtx.gains[0];
    assert.equal(syncGain.connectedTo, userCtx.destination);
    assert.equal(syncGain.gain.value, 0.6);

    audio.muted = true;
    audioListeners.get("volumechange")?.();
    assert.equal(syncGain.gain.value, 0);

    audio.muted = false;
    audio.volume = 0.85;
    audioListeners.get("volumechange")?.();
    assert.equal(syncGain.gain.value, 0.85);

    audioListeners.get("pause")?.();
    assert.equal(syncGain.gain.value, 0);
    audioListeners.get("play")?.();
    assert.equal(syncGain.gain.value, 0.85);

    await client1.stop();
    assert.equal(closedCount, 0, "SimliClient must never close a caller-owned AudioContext");
    assert.equal(audioListeners.size, 0, "audio element control listeners cleaned up on stop()");

    // 2. Passing top-level audioContext + audioDestination routes directly into caller's custom AudioNode
    const customBus = { kind: "caller-mixer-bus" };
    const ws2 = makeFakeWs();
    const client2 = new SimliClient({
        transport_mode: "animate",
        session_token: "tok_user_dest",
        videoElement: video,
        audioElement: audio,
        audioContext: userCtx,
        audioDestination: customBus,
        logLevel: LogLevel.CRITICAL,
        animate: {
            faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            protocolVersion: 2,
            loadRuntime: async () => runtime,
            liveOptions: {
                webSocket: (url) => {
                    ws2.url = url;
                    queueMicrotask(() => ws2.emitOpen());
                    return ws2;
                },
            },
        },
    });
    await (await prepared(client2)).start();
    // Trigger session audio init by emitting a speech frame
    ws2.emitMessage("START:1.0");
    ws2.emitMessage(encodeContract({ protocolVersion: 2, count: 598, dtype: "float32", bodyMotion: "server", layout: [] }));
    ws2.emitMessage(encodeA(640, 0, 0, new Uint8Array(1280).fill(1)));
    ws2.emitMessage(encodeBS(640, 0, new Float32Array(598)));
    assert.equal(userCtx.gains[userCtx.gains.length - 1].connectedTo, customBus);
    await client2.stop();
    assert.equal(closedCount, 0, "SimliClient must never close caller AudioContext with audioDestination");
});

test("AnimateV2Session: SKIP smoothly cubic-crossfades from last committed pose instead of jumping", async () => {
    const commits = [];
    const engine = {
        setLive() {},
        restParams: () => new Float32Array(598),
        commit(vec) {
            commits.push(vec[0]);
        },
    };
    const ws = makeFakeWs();
    const ctx = makeFakeV2AudioContext(0);
    const session = new AnimateV2Session({
        engine,
        faceId: "face",
        tokenProvider: async () => "wss://api.simli.ai/compose/animate?session_token=t&v=2",
        audioContext: ctx,
        webSocket: () => {
            queueMicrotask(() => ws.emitOpen());
            return ws;
        },
        crossfadeFrames: 4,
        schedulePump: () => () => {},
    });

    session.start();
    await new Promise((r) => setTimeout(r, 10));
    ws.emitMessage("START:1.0");
    ws.emitMessage(encodeContract({ protocolVersion: 2, count: 598, dtype: "float32", bodyMotion: "server", layout: [] }));

    // Commit gen-0 pose at 0.0
    ws.emitMessage(encodeBS(0, 0, new Float32Array(598).fill(0)));
    assert.equal(commits[commits.length - 1], 0);

    // Trigger SKIP (gen -> 1), then send gen-1 idle poses at 1.0
    session.interrupt();
    const postSkip = [];
    const before = commits.length;
    for (let i = 0; i < 6; i++) {
        ws.emitMessage(encodeBS((i + 1) * 640, 1, new Float32Array(598).fill(1)));
        postSkip.push(commits[commits.length - 1]);
    }
    assert.equal(commits.length - before, 6);
    // First post-SKIP commit must NOT jump immediately to 1.0
    assert.ok(postSkip[0] < 0.05, `expected smooth start near 0, got ${postSkip[0]}`);
    // Intermediate commits monotonically glide toward 1.0
    assert.ok(postSkip[1] > postSkip[0] && postSkip[1] < 0.5, `expected mid-early blend, got ${postSkip[1]}`);
    assert.ok(postSkip[2] > postSkip[1] && postSkip[2] <= 0.6, `expected midpoint ~0.5, got ${postSkip[2]}`);
    assert.ok(postSkip[3] > postSkip[2] && postSkip[3] < 1.0, `expected late blend, got ${postSkip[3]}`);
    // Converges cleanly to 1.0 by frame 5
    assert.equal(postSkip[4], 1);
    assert.equal(postSkip[5], 1);
    session.stop();
});

test("sustained runtime benchmarks: emits periodic zero-PII snapshots, posts to /analytics/performance/sustained, and stops cleanly", async () => {
    assert.equal(DEFAULT_SUSTAINED_INTERVAL_MS, 10_000);
    assert.equal(
        resolveSustainedAnalyticsEndpoint("https://api.simli.ai"),
        "https://api.simli.ai/analytics/performance/sustained",
    );
    assert.equal(
        resolveSustainedAnalyticsEndpoint("https://api.simli.ai/analytics/performance"),
        "https://api.simli.ai/analytics/performance/sustained",
    );

    const { video, audio } = makeFakeDom();
    let readings = 0;
    const { runtime, log } = makeFakeRuntime({
        // A new reading every time, as the renderer gives in a second
        engineExtras: { stats: () => ({ fps: 25 + (readings++ % 2) / 1000, lastFrameMs: 8.5, prepMs: 1.2, gaussians: 180000 }) },
        probeResult: {
            transport: "animate",
            resolution: 720,
            upscaleTo: null,
            estimatedFrameMs: 11.2,
            measuredFrameMs: 9.8,
            adapter: {
                vendor: "Apple",
                architecture: "apple-m3",
                device: "Apple M3 Pro",
                description: "raw driver v999.secret",
                isFallback: false,
                hasF16: true,
                hasSubgroups: true,
                maxBufferSize: 1024 * 1024 * 1024,
                maxStorageBufferBindingSize: 512 * 1024 * 1024,
                maxComputeInvocationsPerWorkgroup: 1024,
                maxComputeWorkgroupStorageSize: 32768,
            },
            reason: "ok",
            cached: false,
            probeMs: 6.1,
        },
    });

    const snapshots = [];
    const posted = [];
    try {
        const client = new SimliClient({
            transport_mode: "animate",
            session_token: {
                session_token: "secret_tok_sustained_no_leak",
                training_allowed: true,
                faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            },
            videoElement: video,
            audioElement: audio,
            logLevel: LogLevel.CRITICAL,
            telemetry: {
                endpoint: "https://api.simli.ai",
                sustainedIntervalMs: 45,
                onSustainedReport: (s) => snapshots.push(s),
                fetchImpl: async (url, init) => {
                    posted.push({ url: String(url), init });
                    return { ok: true, status: 204 };
                },
            },
            animate: { loadRuntime: async () => runtime },
        });

        await (await prepared(client)).start();
        // Emit live stats deltas during the first window
        log.liveEvents.get("stats")?.forEach((cb) => cb({
            rowsPerSec: 25,
            queue: 2,
            primeTarget: 3,
            served: 25,
            starved: 2,
            droppedOpening: 0,
            caughtUp: 1,
            capped: 1,
            onsetMs: 80,
        }));

        await new Promise((r) => setTimeout(r, 115));
        await client.stop();
        const countAtStop = snapshots.length;
        assert.ok(countAtStop >= 2, `expected >= 2 sustained snapshots, got ${countAtStop}`);

        // Confirm zero further snapshots after stop()
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(snapshots.length, countAtStop, "stop() must clear sustained benchmark timers");

        const s1 = snapshots[0];
        assert.equal(s1.v, 1);
        assert.equal(s1.gpuVendor, "apple");
        assert.equal(s1.gpuArch, "apple-m3");
        assert.equal(s1.gpuDevice, "apple-m3-pro");
        assert.equal(s1.width, 768);
        assert.equal(s1.height, 768);
        assert.equal(s1.elapsedMin, 1);
        assert.equal(snapshots[1].elapsedMin, 1, "minutes of the session, not a count of snapshots");
        assert.deepEqual([s1.fpsAvg, s1.fpsMin], [null, null], "the first reading counts the wait before the call");
        assert.deepEqual([snapshots[1].fpsAvg, snapshots[1].fpsMin], [25, 25]);
        assert.equal(s1.frameMsAvg, 8.5);
        assert.equal(s1.frameMsP95, 8.5);
        assert.equal(s1.prepMsAvg, 1.2);
        assert.equal(s1.starvedFrames, 2);
        assert.equal(s1.droppedFrames, 2);
        assert.equal(s1.deviceLost, false);

        // Strict zero-PII / zero-identifier guarantee
        const rawJson = JSON.stringify(s1);
        assert.ok(!rawJson.includes("secret_tok"), "must never leak session_token");
        assert.ok(!rawJson.includes("c060fe44"), "must never leak faceId");
        assert.ok(!rawJson.includes("v999.secret"), "must never leak raw driver string");
        assert.ok(!rawJson.includes("sessionId") && !rawJson.includes("deviceId"), "must never include session/device IDs");
        assert.ok(!rawJson.includes("gaussians"), "must never include exact avatar gaussian count");

        const sustainedPosts = posted.filter((p) => p.url === "https://api.simli.ai/analytics/performance/sustained");
        assert.equal(sustainedPosts.length, countAtStop);
        assert.equal(sustainedPosts[0].init.credentials, "omit");
        assert.equal(sustainedPosts[0].init.referrerPolicy, "no-referrer");

        // training_allowed: false leaves the sustained snapshots on, telemetry: false doesn't
        const noTrain = [];
        const clientNoTrain = new SimliClient({
            transport_mode: "animate",
            session_token: {
                session_token: "tok_no_train_sustained",
                training_allowed: false,
                faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            },
            videoElement: video,
            audioElement: audio,
            logLevel: LogLevel.CRITICAL,
            telemetry: {
                sustainedIntervalMs: 30,
                onSustainedReport: (s) => noTrain.push(s),
                fetchImpl: async () => ({ ok: true, status: 204 }),
            },
            animate: { loadRuntime: async () => runtime },
        });
        await (await prepared(clientNoTrain)).start();
        await new Promise((r) => setTimeout(r, 80));
        await clientNoTrain.stop();
        assert.ok(noTrain.length >= 1, "training_allowed=false must not suppress sustained snapshots");

        const blocked = [];
        const clientOptedOut = new SimliClient({
            transport_mode: "animate",
            session_token: {
                session_token: "tok_opted_out_sustained",
                training_allowed: true,
                faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            },
            videoElement: video,
            audioElement: audio,
            logLevel: LogLevel.CRITICAL,
            telemetry: {
                enabled: false,
                sustainedIntervalMs: 30,
                onSustainedReport: (s) => blocked.push(s),
                fetchImpl: async () => ({ ok: true, status: 204 }),
            },
            animate: { loadRuntime: async () => runtime },
        });
        await (await prepared(clientOptedOut)).start();
        await new Promise((r) => setTimeout(r, 80));
        await clientOptedOut.stop();
        assert.equal(blocked.length, 0, "opting out must suppress sustained snapshots");

        // Fire-and-forget: synchronous fetch throws and async rejections never break session start/runtime
        const clientBrokenAnalytics = new SimliClient({
            transport_mode: "animate",
            session_token: {
                session_token: "tok_fire_and_forget",
                training_allowed: true,
                faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            },
            videoElement: video,
            audioElement: audio,
            logLevel: LogLevel.CRITICAL,
            telemetry: {
                endpoint: "https://api.simli.ai",
                sustainedIntervalMs: 30,
                fetchImpl: () => { throw new Error("network unavailable"); },
            },
            animate: { loadRuntime: async () => runtime },
        });
        await (await prepared(clientBrokenAnalytics)).start();
        await new Promise((r) => setTimeout(r, 60));
        await clientBrokenAnalytics.stop();
    } finally {
        SimliClient.destroy_renderer();
    }
});

const HD = { width: 1280, height: 720 };
// As the published runtime reports it (2026-12-22)
const hdProbe = (over = {}) => ({
    transport: "animate", width: 1280, height: 720, resolution: 720, upscaleWidth: null, upscaleHeight: null, upscaleTo: null,
    framing: { zoom: 1, cx: 0.5, cy: 0.5 }, tierMsBySize: { "1280x720": 10, "960x540": 9 }, adapter: null, reason: "ok", cached: false, probeMs: 5, ...over,
});

test("viewport: a size keeps the element's shape, and stays within it and the benchmarked budget", () => {
    const fast = viewportBudget(hdProbe());
    const slow = viewportBudget(hdProbe({ tierMsBySize: { "1280x720": 32 } }));
    assert.deepEqual(fast.base, HD);
    assert.equal(fast.upscale, null);

    // The benchmarked size itself, and anything smaller, as they are
    assert.deepEqual(fitViewport(HD, slow), { ...HD, upscale: null });
    assert.deepEqual(fitViewport({ width: 600, height: 400 }, slow), { width: 600, height: 400, upscale: null });

    for (const box of [{ width: 780, height: 1688 }, { width: 3440, height: 1440 }, { width: 2000, height: 2000 }]) {
        for (const budget of [fast, slow]) {
            const fit = fitViewport(box, budget);
            assert.ok(Math.abs(fit.width / fit.height / (box.width / box.height) - 1) < 0.01, "keeps the shape");
            assert.ok(fit.width * fit.height <= 1280 * 720 * 1.01, "no more pixels than benchmarked");
        }
    }
    // The avatar fills a tall frame, so a slow device gets a smaller one than a fast one
    const tall = { width: 1080, height: 1920 };
    assert.ok(Math.abs(fitViewport(tall, fast).height - 1280) < 10);
    assert.ok(fitViewport(tall, slow).height < 900);
    // A thumbnail is still drawn large enough for its face
    assert.equal(fitViewport({ width: 96, height: 96 }, slow).width, 256);
});

test("viewport: a device that upscales keeps doing so, never past the element", () => {
    const budget = viewportBudget(hdProbe({ width: 960, height: 540, resolution: 540, upscaleWidth: 1280, upscaleHeight: 720, upscaleTo: 1280, tierMsBySize: { "1280x720": 50, "960x540": 32 } }));
    assert.deepEqual(fitViewport({ width: 1920, height: 1080 }, budget), { width: 960, height: 540, upscale: HD });
    assert.deepEqual(fitViewport({ width: 1056, height: 594 }, budget).upscale, { width: 1056, height: 594 });
    assert.equal(fitViewport({ width: 800, height: 450 }, budget).upscale, null);
});

test("viewport: small changes are left to CSS", () => {
    const at = (width, height) => ({ width, height, upscale: null });
    assert.equal(viewportDiffers(at(1000, 600), at(1010, 602)), false);
    assert.equal(viewportDiffers(at(1000, 600), at(1200, 720)), true);
    assert.equal(viewportDiffers(at(1000, 600), at(900, 600)), true);
});

async function withFakeResizeObserver(fn) {
    const prev = globalThis.ResizeObserver;
    const live = new Set();
    globalThis.ResizeObserver = class {
        constructor(cb) { this.cb = cb; }
        observe(el) { this.el = el; live.add(this); }
        disconnect() { live.delete(this); }
    };
    try {
        await fn({ fire: () => [...live].forEach((o) => o.cb([])) });
    } finally {
        if (prev === undefined) delete globalThis.ResizeObserver;
        else globalThis.ResizeObserver = prev;
    }
}
const settle = () => new Promise((r) => setTimeout(r, 200));

function viewportClient(dom, runtime, animate = {}) {
    return new SimliClient({
        transport_mode: "animate",
        session_token: "t", videoElement: dom.video, audioElement: dom.audio,
        logLevel: LogLevel.CRITICAL,
        animate: { faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11", loadRuntime: async () => runtime, ...animate },
    });
}

test("viewport: fixed by default, and the renderer is never resized", async () => {
    await withFakeAudioContext(() => withFakeResizeObserver(async ({ fire }) => {
        const dom = makeFakeDom();
        Object.assign(dom.video, { clientWidth: 400, clientHeight: 800 });
        const { runtime, log } = makeFakeRuntime({ probeResult: hdProbe() });
        const client = viewportClient(dom, runtime);
        await (await prepared(client)).start();
        fire();
        await settle();
        assert.deepEqual(log.sizes, []);
        await client.stop();
    }));
});

test("viewport: a camera set by the app survives a resize", async () => {
    await withFakeAudioContext(async () => {
        const dom = makeFakeDom();
        const { runtime, log } = makeFakeRuntime({ probeResult: hdProbe() });
        const client = viewportClient(dom, runtime);
        await (await prepared(client)).start();
        client.setCamera({ zoom: 2 });
        client.setAnimateViewport({ width: 400, height: 800 });
        assert.deepEqual(log.sizes.map((s) => s.slice(0, 2)), [[400, 800]]);
        assert.deepEqual(log.framings.map((f) => f.zoom), [2]);
        await client.stop();
    });
});

test("viewport: auto is one picture for any shape, never drawn again, with one background", async () => {
    await withFakeAudioContext(() => withFakeResizeObserver(async ({ fire }) => {
        const dom = makeFakeDom();
        Object.assign(dom.video, { clientWidth: 400, clientHeight: 800 });
        const { runtime, log } = makeFakeRuntime({ probeResult: hdProbe() });
        const client = viewportClient(dom, runtime, { viewport: "auto" });
        await (await prepared(client)).start();
        const canvas = dom.parent.children[1];
        const wide = /background_16x9\.webp/;
        assert.match(canvas.style.backgroundImage, wide, "in a tall element too");
        const at = (clientWidth, clientHeight) => { Object.assign(canvas, { clientWidth, clientHeight }); fire(); return canvas.style.objectFit; };
        for (const [w, h] of [[400, 800], [600, 800], [800, 800], [1000, 800], [1280, 720]]) {
            assert.equal(at(w, h), "cover", `${w}x${h}`);
            assert.match(canvas.style.backgroundImage, wide);
        }
        // Wider than the picture: all of it, by its height
        assert.equal(at(1600, 500), "contain");
        assert.equal(at(500, 900), "cover");
        assert.deepEqual(log.sizes, []);

        // A background of the app's own is left as it is
        client.setAnimateBackground("https://example.test/room.jpg");
        at(900, 500);
        assert.match(canvas.style.backgroundImage, /room\.jpg/);
        client.setAnimateBackground("default");
        assert.match(canvas.style.backgroundImage, wide);

        // Back to the usual: by the element's shape, covering it
        at(1600, 500);
        at(1600, 500);
        client.setAnimateViewport("fixed");
        assert.equal(canvas.style.objectFit, "cover");
        at(400, 800);
        assert.match(canvas.style.backgroundImage, /background_9x16\.webp/);
        client.setAnimateViewport("auto");
        assert.match(canvas.style.backgroundImage, wide);
        at(1600, 500);
        await client.stop();
        assert.equal(canvas.style.objectFit === "contain", false, "not left behind");
        assert.equal(log.engineCreates, 1);
    }));
});

test("viewport: auto is wide where the renderer isn't, before the avatar loads, and leaves a fit of the app's own alone", async () => {
    await withFakeAudioContext(() => withFakeResizeObserver(async ({ fire }) => {
        const dom = makeFakeDom();
        dom.video.style.objectFit = "fill";
        const { runtime, log } = makeFakeRuntime({ probeResult: { ...hdProbe(), width: 720, height: 1280, resolution: 1280 } });
        const client = viewportClient(dom, runtime, { viewport: "auto" });
        await (await prepared(client)).start();
        // Third: the avatars loaded by then
        assert.deepEqual(log.sizes, [[1280, 720, 0]]);
        const canvas = dom.parent.children[1];
        Object.assign(canvas, { clientWidth: 1600, clientHeight: 500 });
        fire();
        assert.equal(canvas.style.objectFit, "fill");
        client.setAnimateViewport({ width: 500, height: 500 });
        assert.deepEqual(log.sizes[1], [500, 500, 1]);
        await client.stop();

        const next = viewportClient(dom, runtime);
        await (await prepared(next)).start();
        assert.deepEqual(log.sizes[2].slice(0, 2), [720, 1280]);
        await next.stop();
    }));
});

test("telemetry: reports the benchmark's frame time as the published runtime gives it", async () => {
    await withFakeAudioContext(async () => {
        const dom = makeFakeDom();
        const { runtime } = makeFakeRuntime({ probeResult: hdProbe({ tierMsBySize: { "1280x720": 10.13, "960x540": 9.73 } }) });
        const reports = [];
        const client = new SimliClient({
            transport_mode: "animate",
            session_token: "t", videoElement: dom.video, audioElement: dom.audio, logLevel: LogLevel.CRITICAL,
            telemetry: { endpoint: null, onReport: (p) => reports.push(p) },
            animate: { faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11", loadRuntime: async () => runtime },
        });
        await (await prepared(client)).start();
        assert.equal(reports[0].estimatedFrameMs, 10.1);
        await client.stop();
    });
});

const FACE = "c060fe44-9b14-43e8-b92c-83a0e230db11";
// The adapter as the published runtime sums it up (2026-12-22)
const runtimeAdapter = () => ({ vendor: "apple", architecture: "metal-3", device: "", isFallback: false });
const slowProbe = () => hdProbe({ transport: "webrtc", resolution: null, adapter: runtimeAdapter(), reason: "GPU frame time over budget" });

function telemetryClient(runtime, { animate = {}, telemetry = {}, ...options } = {}) {
    const dom = makeFakeDom();
    const reports = [];
    const snapshots = [];
    const client = new SimliClient({
        transport_mode: "animate",
        session_token: "t", videoElement: dom.video, audioElement: dom.audio, logLevel: LogLevel.CRITICAL,
        telemetry: { endpoint: null, onReport: (p) => reports.push(p), onSustainedReport: (s) => snapshots.push(s), ...telemetry },
        animate: { faceId: FACE, loadRuntime: async () => runtime, ...animate },
        createWebRTCTransport: makeFakeWebRTCTransport,
        ...options,
    });
    return { client, reports, snapshots };
}

async function withGpu(adapter, fn) {
    const prev = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "", platform: "", gpu: { requestAdapter: adapter } } });
    try {
        await withFakeAudioContext(fn);
    } finally {
        if (prev) Object.defineProperty(globalThis, "navigator", prev); else delete globalThis.navigator;
    }
}

test("telemetry: allowFailover: false reports a device that fails the benchmark, once, from start() or loadAvatar()", async () => {
    for (const steps of [["start"], ["loadAvatar"], ["loadAvatar", "start"]]) {
        const { runtime } = makeFakeRuntime({ probeResult: slowProbe() });
        const { client, reports } = telemetryClient(runtime, { animate: { allowFailover: false, fallbackTransport: "p2p" } });
        for (const step of steps) await assert.rejects(async () => (await prepared(client))[step](), AnimateFallbackError);
        assert.equal(reports.length, 1, steps.join());
        assert.equal(reports[0].outcome, "fallback_probe");
        assert.equal(reports[0].fallbackCode, "budget_exceeded");
        assert.equal(reports[0].activeTransport, "p2p");
        assert.equal(reports[0].gpuArch, "metal-3");
        SimliClient.destroy_renderer();
    }
});

test("telemetry: allowFailover: false reports an avatar that fails to load, and nothing when the app stopped it or opted out", () => withFakeAudioContext(async () => {
    const options = { animate: { allowFailover: false } };
    const failing = () => makeFakeRuntime({ loadPackageError: new Error("package signature mismatch") }).runtime;

    const failed = telemetryClient(failing(), options);
    await assert.rejects(async () => (await prepared(failed.client)).start());
    assert.equal(failed.reports[0].outcome, "fallback_init");
    assert.equal(failed.reports[0].fallbackCode, "init_failed");
    SimliClient.destroy_renderer();

    const stopped = telemetryClient(failing(), options);
    const loading = (await prepared(stopped.client)).loadAvatar();
    await stopped.client.stop();
    await assert.rejects(() => loading);
    assert.equal(stopped.reports.length, 0);
    SimliClient.destroy_renderer();

    const optedOut = telemetryClient(failing(), { ...options, telemetry: { enabled: false } });
    await assert.rejects(async () => (await prepared(optedOut.client)).start());
    assert.equal(optedOut.reports.length, 0);
}));

test("telemetry: with failover, a failure is still reported once, with the GPU that prepare() found too slow", () => withFakeAudioContext(async () => {
    const { runtime } = makeFakeRuntime({ probeResult: slowProbe() });
    await SimliClient.prepare({ loadRuntime: async () => runtime });
    const { client, reports } = telemetryClient(runtime);
    await client.start();
    assert.equal(reports.length, 1);
    assert.equal(reports[0].outcome, "fallback_probe");
    assert.equal(reports[0].activeTransport, "livekit");
    assert.equal(reports[0].gpuVendor, "apple");
    await client.stop();
}));

test("telemetry: reportAnimateFailure() reports a call made without a SimliClient, unless opted out", async () => {
    const { runtime } = makeFakeRuntime({ probeResult: slowProbe() });
    const { ready, fallbackReason } = await SimliClient.prepare({ loadRuntime: async () => runtime });
    assert.equal(ready, false);
    const posted = [];
    const telemetry = { fetchImpl: async (url, init) => { posted.push([String(url), JSON.parse(init.body)]); return { ok: true }; } };
    SimliClient.reportAnimateFailure({ reason: fallbackReason, transport: "p2p", telemetry });
    assert.equal(posted.length, 1);
    assert.equal(posted[0][0], `${DEFAULT_TELEMETRY_ENDPOINT}/analytics/performance`);
    assert.equal(posted[0][1].outcome, "fallback_probe");
    assert.equal(posted[0][1].activeTransport, "p2p");
    assert.equal(posted[0][1].gpuVendor, "apple");
    assert.ok(!JSON.stringify(posted[0][1]).includes(fallbackReason));
    assert.equal(SimliClient.reportAnimateFailure({ reason: fallbackReason, transport: "p2p", telemetry: false }), null);
});

test("telemetry: reports the GPU's features, which the published runtime leaves out", async () => {
    const adapter = { features: new Set(["shader-f16"]), limits: { maxBufferSize: 4 * 1024 ** 3 } };
    for (const [requestAdapter, expected] of [
        [async () => adapter, [true, false, 4096]],
        [async () => null, [null, null, null]],
        [async () => { throw new Error("gone"); }, [null, null, null]],
        // Never answers: the avatar doesn't wait for it
        [() => new Promise(() => {}), [null, null, null]],
    ]) {
        await withGpu(requestAdapter, async () => {
            const { runtime } = makeFakeRuntime({ probeResult: hdProbe({ adapter: runtimeAdapter() }) });
            const { client, reports } = telemetryClient(runtime);
            await (await prepared(client)).start();
            assert.deepEqual([reports[0].hasF16, reports[0].hasSubgroups, reports[0].maxBufferMB], expected);
            await client.stop();
            SimliClient.destroy_renderer();
        });
    }
    // In a failure's report too
    await withGpu(async () => adapter, async () => {
        const { runtime } = makeFakeRuntime({ probeResult: slowProbe() });
        const { client, reports } = telemetryClient(runtime, { animate: { allowFailover: false } });
        await assert.rejects(async () => (await prepared(client)).start());
        assert.equal(reports[0].hasF16, true);
    });
});

test("telemetry: a snapshot every 10 s, and a call's last, partial window when it stops or the page goes, not a few seconds of it", (t) => withFakeAudioContext(async () => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.UTC(2026, 0) });
    const page = new EventTarget();
    const prevWindow = globalThis.window;
    globalThis.window = page;
    try {
        const session = async (seconds, end) => {
            const { client, snapshots } = telemetryClient(makeFakeRuntime().runtime);
            await (await prepared(client)).start();
            for (let s = 0; s < seconds; s++) t.mock.timers.tick(1000);
            await end(client);
            const count = snapshots.length;
            await client.stop();
            page.dispatchEvent(new Event("pagehide"));
            t.mock.timers.tick(120_000);
            assert.equal(snapshots.length, count, "nothing after the end");
            SimliClient.destroy_renderer();
            return snapshots.map((s) => [s.elapsedMin, s.windowSec, s.sampleCount]);
        };
        const stop = (client) => client.stop();
        const hide = async () => page.dispatchEvent(new Event("pagehide"));
        const windows = (minute, count) => Array(count).fill([minute, 10, 10]);
        assert.deepEqual(await session(27, stop), [...windows(1, 2), [1, 7, 7]]);
        assert.deepEqual(await session(24, stop), windows(1, 2));
        assert.deepEqual(await session(60, stop), windows(1, 6));
        assert.deepEqual(await session(98, stop), [...windows(1, 6), ...windows(2, 3), [2, 8, 8]]);
        assert.deepEqual(await session(4, stop), []);
        assert.deepEqual(await session(27, hide), [...windows(1, 2), [1, 7, 7]]);
        // The server takes minutes up to 60
        assert.deepEqual((await session(3700, stop)).slice(-11), windows(60, 11));
    } finally {
        if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    }
}));

const RENDERER = "https://assets.simli.ai/sdk/f0045b39c084ba408021cc1aafb4478d21baeac0d3fa810bc84dae7e74497f71";

const sri = async (algo, body) => `${algo.toLowerCase().replace("-", "")}-${Buffer.from(await crypto.subtle.digest(algo, body)).toString("base64")}`;

// A release of our own, its URL named by its hash, on a fake assets.simli.ai
async function withRenderer(fn) {
    const prev = { fetch: globalThis.fetch, document: globalThis.document };
    const body = new TextEncoder().encode("renderer");
    const hex = Buffer.from(await crypto.subtle.digest("SHA-256", body)).toString("hex");
    const served = { url: `https://assets.simli.ai/sdk/${hex}`, body, sha256: await sri("SHA-256", body), sha384: await sri("SHA-384", body) };
    globalThis.document = makeFakeDom().ownerDocument;
    globalThis.fetch = async (u, init) => (String(u).startsWith("https://assets.simli.ai/sdk/") ? new Response(served.body) : prev.fetch(u, init));
    try {
        await withFakeAudioContext(() => fn(served));
    } finally {
        globalThis.fetch = prev.fetch;
        if (prev.document === undefined) delete globalThis.document; else globalThis.document = prev.document;
    }
}

async function tokenSession(loadRuntime, token) {
    const dom = makeFakeDom();
    const client = new SimliClient({
        transport_mode: "animate",
        session_token: { session_token: "t", ...token }, videoElement: dom.video, audioElement: dom.audio, logLevel: LogLevel.CRITICAL,
        animate: { faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11", loadRuntime, allowFailover: false },
    });
    if (!SimliClient.isRendererPrepared) await SimliClient.prepare({ loadRuntime });
    await client.start();
    await client.stop();
}

test("prepare({ wasmUrl }): loads that renderer, and a token naming the same one loads nothing more", () => withRenderer(async (served) => {
    const { runtime, log } = makeFakeRuntime({ probeResult: hdProbe() });
    const loadRuntime = async () => runtime;
    assert.equal((await SimliClient.prepare({ loadRuntime, wasmUrl: served.url })).ready, true);
    assert.equal(log.engineOpts[0].wasmUrl, served.url);
    assert.equal(log.engineOpts[0].wasmIntegrity, served.sha256, "held to the hash that names it");

    await tokenSession(loadRuntime, { wasm_url: served.url, wasm_integrity: served.sha384 });
    await tokenSession(loadRuntime, {});
    assert.equal(log.engineCreates, 1);

    // Another one in the token still wins
    await tokenSession(loadRuntime, { wasm_url: DEFAULT_ANIMATE_RUNTIME_URL, wasm_integrity: DEFAULT_ANIMATE_RUNTIME_INTEGRITY });
    assert.equal(log.engineCreates, 2);
    assert.equal(log.engineOpts[1].wasmUrl, DEFAULT_ANIMATE_RUNTIME_URL);
    assert.equal(log.engineOpts[1].wasmIntegrity, DEFAULT_ANIMATE_RUNTIME_INTEGRITY);
}));

test("prepare({ wasmUrl }): a file that isn't the one named, or not the one its integrity names, never runs", () => withRenderer(async (served) => {
    const { runtime, log } = makeFakeRuntime({ probeResult: hdProbe() });
    const loadRuntime = async () => runtime;
    const other = new TextEncoder().encode("counterfeit");
    const otherSha384 = await sri("SHA-384", other);

    // An integrity that belongs to another file than the URL
    let res = await SimliClient.prepare({ loadRuntime, wasmUrl: served.url, wasmIntegrity: otherSha384 });
    assert.match(res.fallbackReason, /integrity mismatch/);
    SimliClient.destroy_renderer();
    // Another file at the URL, with an integrity to match it
    served.body = other;
    res = await SimliClient.prepare({ loadRuntime, wasmUrl: served.url, wasmIntegrity: otherSha384 });
    assert.match(res.fallbackReason, /integrity mismatch/);
    SimliClient.destroy_renderer();
    await assert.rejects(tokenSession(loadRuntime, { wasm_url: served.url, wasm_integrity: otherSha384 }), /integrity mismatch/);
    SimliClient.destroy_renderer();
    // The same for one that is a script, which the SDK runs itself
    res = await SimliClient.prepare({ wasmUrl: `${served.url}.js` });
    assert.equal(res.ready, false);
    assert.equal(log.engineCreates, 1, "the one prepared for the session, without a URL");
}));

test("prepare({ wasmUrl }): rejects anything but a renderer on assets.simli.ai, and Animate still works after", () => withRenderer(async (served) => {
    const { runtime, log } = makeFakeRuntime({ probeResult: hdProbe() });
    const loadRuntime = async () => runtime;
    const hash = served.url.slice(-64);
    const bad = [
        `https://assets.simli.ai.evil.test/sdk/${hash}`,
        `https://evil.test/sdk/${hash}`,
        `http://assets.simli.ai/sdk/${hash}`,
        `https://assets.simli.ai@evil.test/sdk/${hash}`,
        `https://assets.simli.ai/avatar/${hash}`,
        `https://assets.simli.ai/sdk/../avatar/${hash}`,
        "https://assets.simli.ai/sdk/latest.js",
        `${served.url}?x=1`,
        `${served.url}\n.js`,
        "javascript:alert(1)",
    ];
    for (const wasmUrl of bad) await assert.rejects(SimliClient.prepare({ loadRuntime, wasmUrl }), TypeError, wasmUrl);
    for (const wasmIntegrity of ["md5-abc", "sha384-", "nonsense", `${served.sha256} ${served.sha384}`]) {
        await assert.rejects(SimliClient.prepare({ loadRuntime, wasmUrl: served.url, wasmIntegrity }), TypeError, wasmIntegrity);
    }
    assert.equal(log.engineCreates, 0);
    // In a token, it's as if none was named
    await tokenSession(loadRuntime, { wasm_url: bad[0] });
    assert.equal(log.engineOpts[0].wasmUrl, undefined);
}));

test("shared bundle: downloaded once, again only when it changed, and never lost to a failing check", async () => {
    const url = "https://assets.simli.ai/avatar/_web/shared_combined_v4.t2b";
    const prev = { fetch: globalThis.fetch, caches: globalThis.caches };
    const store = new Map();
    const net = { etag: '"a"', body: "one", online: true, calls: [] };
    globalThis.caches = { open: async () => ({
        match: async (u) => store.get(u)?.clone(),
        put: async (u, res) => { store.set(u, new Response(await res.arrayBuffer(), { headers: res.headers })); },
        keys: async () => [...store.keys()].map((u) => ({ url: u })),
        delete: async (r) => store.delete(r.url ?? r),
    }) };
    globalThis.fetch = async (u, init) => {
        net.calls.push(init?.method ?? "GET");
        if (!net.online) throw new TypeError("offline");
        return new Response(init?.method === "HEAD" ? null : net.body, { headers: { etag: net.etag } });
    };
    const take = async () => { net.calls = []; const { tables, downloaded } = await sharedBundle(url); const got = await tables.text(); await downloaded; return [got, net.calls.join()]; };
    try {
        assert.deepEqual(await take(), ["one", "GET"]);
        assert.deepEqual(await take(), ["one", "HEAD"]);
        net.etag = 'W/"a"';
        assert.deepEqual(await take(), ["one", "HEAD"], "the same file, compressed");
        net.online = false;
        assert.deepEqual(await take(), ["one", "HEAD"]);
        Object.assign(net, { online: true, etag: '"b"', body: "two" });
        assert.deepEqual(await take(), ["two", "HEAD,GET"]);
        assert.deepEqual(await take(), ["two", "HEAD"]);

        for (const v of ["v5", "v6"]) await (await sharedBundle(url.replace("v4", v))).downloaded;
        assert.deepEqual([...store.keys()].map((u) => u.slice(-6, -4)), ["v5", "v6"], "old versions are let go");

        await forgetBundle(url.replace("v4", "v6"));
        assert.equal([...store.keys()].length, 1);

        globalThis.caches = { open: async () => { throw new Error("SecurityError"); } };
        assert.deepEqual(await sharedBundle(url), { tables: url, downloaded: null }, "nowhere to keep it: fetched as before");
    } finally {
        globalThis.fetch = prev.fetch;
        if (prev.caches === undefined) delete globalThis.caches; else globalThis.caches = prev.caches;
    }
});

/** An engine whose frames take what `frameMs(n)` says, on a clock that only its animation frames move. */
async function withTimedEngine(frameMs, fn, { firstFrameMs = 0, waits = 1 } = {}) {
    const real = { raf: globalThis.requestAnimationFrame, now: performance.now };
    const state = { clock: 0, done: 0, last: 0, readyAt: null, dirty: false, caps: [], live: [], commits: 0, hidden: false };
    performance.now = () => state.clock;
    globalThis.requestAnimationFrame = (cb) => {
        queueMicrotask(() => {
            state.readyAt ??= state.clock + firstFrameMs;
            state.clock += 1000 / 60;
            if (state.dirty && state.clock >= state.readyAt) {
                const ms = frameMs(state.done);
                state.clock += Math.max(0, ms - 1000 / 60);
                state.last = ms * waits;
                state.done++;
                state.dirty = false;
            }
            state.onFrame?.();
            cb(state.clock);
        });
        return 1;
    };
    const engineExtras = {
        framesDone: () => state.done,
        restParams: () => new Float32Array(598),
        commit() { state.dirty = true; state.commits++; },
        setMaxFps(fps) { state.caps.push(fps); },
        setLive(on) { state.live.push(on); },
        stats: () => ({ fps: 25, lastFrameMs: state.last, prepMs: 1, gaussians: 1 }),
    };
    try {
        await fn({ state, ...makeFakeRuntime({ engineExtras }) });
    } finally {
        performance.now = real.now;
        if (real.raf === undefined) delete globalThis.requestAnimationFrame;
        else globalThis.requestAnimationFrame = real.raf;
        SimliClient.destroy_renderer();
    }
}

test("frame timing: a GPU that draws the avatar too slowly goes without Animate, whatever the benchmark said", () => withTimedEngine(() => 79, async ({ runtime, log }) => {
    const { client, reports } = telemetryClient(runtime, { animate: { allowFailover: false } });
    await assert.rejects((await prepared(client)).loadAvatar(), (err) => err instanceof AnimateFallbackError && /79 ms/.test(err.message));
    assert.equal(log.engineDestroyed, 1);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].outcome, "fallback_probe");
    assert.equal(reports[0].fallbackCode, "budget_exceeded");
    // Both, to compare the benchmark with
    assert.equal(reports[0].estimatedFrameMs, 12);
    assert.equal(reports[0].measuredFrameMs, 79);
    // For the page's next calls, without loading anything
    const again = await SimliClient.prepare({ loadRuntime: async () => runtime });
    assert.equal(again.ready, false);
    assert.equal(log.engineCreates, 1);
}));

test("frame timing: a fast enough GPU is timed once, past its first frames, and left as it was", () => withTimedEngine((n) => (n < 5 ? 90 : 24), async ({ runtime, state, log }) => {
    const { client } = telemetryClient(runtime, { animate: { allowFailover: false } });
    assert.equal((await (await prepared(client)).loadAvatar()).loaded, true);
    assert.equal(SimliClient.rendererProbeResult.measuredFrameMs, 24);
    assert.deepEqual(state.caps, [0, 25]);
    assert.deepEqual(state.live, [false]);
    const { commits } = state;
    await client.loadAvatar("22222222-2222-2222-2222-222222222222");
    assert.equal(log.loadedPackages.length, 2);
    assert.equal(state.commits, commits);
}));

test("frame timing: the wait behind another frame in flight doesn't count, and there always is one", () => withTimedEngine(() => 38, async ({ runtime, log }) => {
    const { client } = telemetryClient(runtime, { animate: { allowFailover: false } });
    assert.equal((await (await prepared(client)).loadAvatar()).loaded, true);
    assert.ok(Math.abs(SimliClient.rendererProbeResult.measuredFrameMs - 38) < 0.01);
    assert.equal(log.engineOpts[0].inflight, 2);
    SimliClient.destroy_renderer();
    await SimliClient.prepare({ loadRuntime: async () => runtime, canvas: { style: {} }, engineOptions: { inflight: 1 } });
    assert.equal(log.engineOpts[1].inflight, 1);
}, { waits: 2 }));

test("frame timing: a GPU too slow to draw them all is judged by those it did", () => withTimedEngine(() => 700, async ({ runtime, state }) => {
    const { client } = telemetryClient(runtime, { animate: { allowFailover: false } });
    await assert.rejects((await prepared(client)).loadAvatar(), /700 ms/);
    assert.ok(state.clock < 3000, `${state.clock} ms`);
}));

test("frame timing: a device isn't judged while its shaders compile, its page is hidden, or when told not to", async () => {
    await withTimedEngine(() => 79, async ({ runtime, state }) => {
        const { client } = telemetryClient(runtime, { animate: { allowFailover: false } });
        assert.equal((await (await prepared(client)).loadAvatar()).loaded, true);
        assert.ok(state.clock < 1100, `${state.clock} ms`);
    }, { firstFrameMs: 5000 });

    await withTimedEngine(() => 79, async ({ runtime, state }) => {
        const { client } = telemetryClient(runtime, { animate: { allowFailover: false, maxMeasuredFrameMs: 0 } });
        assert.equal((await (await prepared(client)).loadAvatar()).loaded, true);
        assert.equal(state.commits, 0);
    });

    const realDocument = globalThis.document;
    await withTimedEngine(() => 79, async ({ runtime, state }) => {
        const { client } = telemetryClient(runtime, { animate: { allowFailover: false } });
        await prepared(client);
        globalThis.document = { hidden: false };
        state.onFrame = () => { if (state.done === 3) globalThis.document.hidden = true; };
        try {
            assert.equal((await (await prepared(client)).loadAvatar()).loaded, true);
        } finally {
            if (realDocument === undefined) delete globalThis.document;
            else globalThis.document = realDocument;
        }
        assert.deepEqual(state.caps, [0, 25]);
    });
});

test("shared bundle: v5 for the renderers that name v4, otherwise what the renderer or the caller names", async () => {
    const at = (v) => `https://assets.simli.ai/avatar/_web/shared_combined_v${v}.t2b`;
    for (const [named, options, expected] of [
        [at(4), {}, at(5)],
        [at(6), {}, at(6)],
        [at(4), { sharedBundleUrl: at(4) }, at(4)],
    ]) {
        const { runtime, log } = makeFakeRuntime();
        runtime.SHARED_BUNDLE_URL = named;
        try {
            await SimliClient.prepare({ loadRuntime: async () => runtime, canvas: { style: {} }, ...options });
            assert.deepEqual(log.sharedUrls, [expected]);
        } finally {
            SimliClient.destroy_renderer();
        }
    }
});

test("telemetry: every report has the hash of the renderer in use, whose benchmark it is", () => withRenderer(async (served) => {
    const hash = served.url.split("/").pop();
    for (const [wasm_url, expected] of [[served.url, hash], [undefined, null]]) {
        const { runtime } = makeFakeRuntime({ probeResult: hdProbe() });
        const { client, reports } = telemetryClient(runtime, {
            session_token: { session_token: "t", ...(wasm_url ? { wasm_url } : {}) },
            animate: { allowFailover: false },
        });
        await (await prepared(client)).start();
        const minute = client.telemetry;
        minute.sustainedSamples.push({ fps: 25, frameMs: 20 });
        const snapshot = minute.flushSustained();
        await client.stop();
        SimliClient.destroy_renderer();
        assert.equal(reports[0].rendererHash, expected);
        assert.equal(snapshot.rendererHash, expected);
    }
}));

async function withWarnings(fn) {
    const real = console.warn;
    const warnings = [];
    console.warn = (line) => warnings.push(String(line));
    try {
        await fn(warnings);
    } finally {
        console.warn = real;
    }
}

const canvas = () => ({ style: {}, setAttribute() {} });

test("a session before prepare(): a warning, and server-rendered video; the next one after it gets Animate", () => withFakeAudioContext(() => withWarnings(async (warnings) => {
    const { runtime, log } = makeFakeRuntime();
    for (const step of ["start", "loadAvatar"]) {
        // Shown at the level apps that want errors only set
        const { client, reports } = telemetryClient(runtime, { logLevel: LogLevel.ERROR });
        if (step === "loadAvatar") {
            const result = await client.loadAvatar();
            assert.deepEqual([result.loaded, result.transport], [false, "livekit"]);
            assert.match(result.fallbackReason, /was not called/);
        }
        await client.start();
        assert.equal(client.connection.mode, "livekit");
        assert.equal(warnings.length, 1, step);
        assert.match(warnings[0], /WARN.*SimliClient\.prepare\(\) was not called before this session/);
        assert.deepEqual([reports.length, reports[0].outcome, reports[0].fallbackCode], [1, "fallback_init", "not_prepared"]);
        await client.stop();
        warnings.length = 0;
    }
    assert.equal(log.probed + log.engineCreates, 0, "nothing is loaded for a call to wait on");

    // Called, but not done yet
    let warmedUp;
    const warmUp = () => new Promise((resolve) => { warmedUp = () => resolve({ frameMs: 10, compileMs: 1, buildMs: 1 }); });
    const slow = makeFakeRuntime({ engineExtras: { warmUp } });
    const preparing = SimliClient.prepare({ loadRuntime: async () => slow.runtime, canvas: canvas() });
    const early = telemetryClient(slow.runtime, { logLevel: LogLevel.ERROR });
    await early.client.start();
    assert.equal(early.client.connection.mode, "livekit");
    assert.match(warnings[0], /has not finished before this session/);
    await early.client.stop();
    while (!warmedUp) await new Promise((r) => setTimeout(r, 1));
    warmedUp();
    assert.equal((await preparing).ready, true);

    const { client, reports } = telemetryClient(slow.runtime);
    await client.start();
    assert.equal(reports[0].outcome, "animate");
    assert.equal(slow.log.engineCreates, 1);
    await client.stop();
    assert.equal(warnings.length, 1);
})));

test("an avatar refused for want of package_urls is reported as that; any other refusal isn't", () => withFakeAudioContext(async () => {
    const urls = { "optimized/minified/manifest.json": "https://x/m" };
    for (const [message, package_urls, code] of [
        ["manifest: HTTP 403 (https://assets.simli.ai/avatar/f/manifest.json)", undefined, "links_missing"],
        ["manifest: HTTP 403 (https://x/m)", urls, "other"],
        ["manifest: HTTP 500 (https://assets.simli.ai/avatar/f/manifest.json)", undefined, "other"],
    ]) {
        const { runtime } = makeFakeRuntime();
        runtime.fetchPackage = async () => { throw new Error(message); };
        const { client, reports } = telemetryClient(runtime, {
            session_token: { session_token: "t", faceId: "face-1", package_urls },
            animate: { allowFailover: false },
        });
        await prepared(client);
        await assert.rejects(client.loadAvatar(), AnimateFallbackError);
        assert.deepEqual(reports.map((r) => r.fallbackCode), [code], message);
        SimliClient.destroy_renderer();
    }
    // What an app that sees them missing itself says
    const { fallbackCode } = SimliClient.reportAnimateFailure({ reason: "package_urls missing", transport: "p2p", telemetry: { endpoint: null } });
    assert.equal(fallbackCode, "links_missing");
}));

test("an avatar an app gave up on: its download and its loading are told apart", () => {
    const code = (reason) => SimliClient.reportAnimateFailure({ reason, transport: "p2p", telemetry: { endpoint: null } }).fallbackCode;
    assert.equal(code("the avatar took too long to download"), "download_timeout");
    assert.equal(code("the avatar took too long to load"), "load_timeout");
});

test("FpsReader: leaves out what the renderer gave before a pause, and the first reading that counts it", () => {
    const reader = new FpsReader();
    const read = (...all) => all.map((fps) => reader.read(fps));
    reader.paused(24.8);
    assert.deepEqual(read(24.8, 0.1, 25.1, 24.9), [null, null, 25.1, 24.9]);
    // The first frame came before the first sample; a real drop later on is kept
    reader.paused(24.9);
    assert.deepEqual(read(0.1, 25, 3, 25), [null, 25, 3, 25]);
    // The same reading twice, as the samples and the renderer's seconds aren't in step
    reader.paused(24.9);
    assert.deepEqual(read(0.1, 0.1, 25), [null, null, 25]);
    // One that never changes is taken in the end
    reader.paused(25);
    assert.deepEqual(read(25, 25, 25, 25, 25, 25), [null, null, null, null, null, 25]);
});

test("sustained snapshots: a call's frame rate doesn't count the wait before it, nor the time hidden", () => withFakeAudioContext(async () => {
    let fps = 24.8;
    const { runtime } = makeFakeRuntime({ engineExtras: { stats: () => ({ fps, lastFrameMs: 8.5, prepMs: 1.2, gaussians: 1 }) } });
    const { client } = telemetryClient(runtime, { telemetry: { sustainedIntervalMs: 60_000 } });
    await (await prepared(client)).start();
    const sample = (now) => { fps = now; return client.animateTransport.consumeSustainedSample(); };
    assert.deepEqual([24.8, 0.1, 25.1].map((x) => sample(x).fps), [null, null, 25.1]);
    assert.equal(sample(25).frameMs, 8.5);
    const { document } = globalThis;
    globalThis.document = { ...document, hidden: true };
    try {
        assert.deepEqual([sample(25).fps, sample(25).pageHidden], [null, true]);
    } finally {
        globalThis.document = document;
    }
    assert.deepEqual([0.2, 24.7].map((x) => sample(x).fps), [null, 24.7]);
    await client.stop();
}));

test("a session before prepare(), without failover: rejects and reports it once; no warning without an avatar, or when Animate is off", () => withFakeAudioContext(() => withWarnings(async (warnings) => {
    const { runtime } = makeFakeRuntime();
    for (const steps of [["start"], ["loadAvatar", "start"]]) {
        const { client, reports } = telemetryClient(runtime, { logLevel: LogLevel.ERROR, animate: { allowFailover: false } });
        for (const step of steps) await assert.rejects(client[step](), AnimateFallbackError);
        assert.deepEqual(reports.map((r) => r.fallbackCode), ["not_prepared"]);
        assert.equal(warnings.length, 1);
        warnings.length = 0;
    }
    for (const options of [{ animate: { faceId: undefined } }, { force_webrtc: true }]) {
        const { client } = telemetryClient(runtime, { logLevel: LogLevel.ERROR, ...options });
        await client.start();
        await client.stop();
    }
    assert.deepEqual(warnings, []);
})));

test("prepare(): a GPU that draws the made-up avatar too slowly never starts a session on Animate", () => withFakeAudioContext(() => withWarnings(async (warnings) => {
    const limits = [];
    const warmUp = async ({ limitMs }) => { limits.push(limitMs); return { frameMs: 41, compileMs: 900, buildMs: 300 }; };
    const { runtime, log } = makeFakeRuntime({ engineExtras: { warmUp } });
    const loadRuntime = async () => runtime;
    const result = await SimliClient.prepare({ loadRuntime, canvas: canvas() });
    assert.deepEqual([result.ready, result.probe.measuredFrameMs, limits[0]], [false, 41, 40]);
    assert.match(result.fallbackReason, /performance gate/);
    assert.equal(log.engineDestroyed, 1);

    const { client, reports } = telemetryClient(runtime, { logLevel: LogLevel.ERROR });
    await client.start();
    assert.equal(client.connection.mode, "livekit");
    assert.deepEqual([reports[0].outcome, reports[0].fallbackCode, reports[0].measuredFrameMs], ["fallback_probe", "budget_exceeded", 41]);
    assert.deepEqual([log.loadedPackages.length, warnings.length], [0, 0]);
    await client.stop();
    SimliClient.destroy_renderer();

    // Another limit, or none
    assert.equal((await SimliClient.prepare({ loadRuntime, canvas: canvas(), maxMeasuredFrameMs: 45 })).ready, true);
    SimliClient.destroy_renderer();
    assert.equal((await SimliClient.prepare({ loadRuntime, canvas: canvas(), maxMeasuredFrameMs: 0 })).ready, true);
    assert.deepEqual(limits, [40, 45, Infinity]);
})));

test("prepare(): a frame time far above the benchmark's is taken again later, to the same limit", async () => {
    const realTimeout = globalThis.setTimeout;
    const waits = [];
    let onWait = () => undefined;
    globalThis.setTimeout = (fn, delay, ...args) => {
        if (delay !== 5000) return realTimeout(fn, delay, ...args);
        waits.push(delay);
        onWait();
        return realTimeout(fn, 0, ...args);
    };
    try {
        // The benchmark says 12 ms
        for (const [times, ready, measured] of [
            [[74.8, 14], true, 14],
            [[74.8, 40], true, 40],
            [[74.8, 41], false, 41],
            [[74.8, null], false, 74.8], // nothing came of the second one
            [[48], false, 48], // slow, but no more than the benchmark is wrong by
            [[39], true, 39],
        ]) {
            waits.length = 0;
            const limits = [];
            const left = [...times];
            const warmUp = async ({ limitMs }) => {
                limits.push(limitMs);
                const frameMs = left.shift();
                return frameMs === null ? null : { frameMs, compileMs: 1, buildMs: 1 };
            };
            const { runtime, log } = makeFakeRuntime({ engineExtras: { warmUp } });
            const result = await SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas() });
            assert.deepEqual([result.ready, result.probe.measuredFrameMs], [ready, measured], String(times));
            assert.deepEqual(limits, times.map(() => 40));
            assert.equal(waits.length, times.length - 1);
            assert.equal(log.engineDestroyed, ready ? 0 : 1);
            SimliClient.destroy_renderer();
        }

        // Given up during the wait: it isn't timed again, and the next prepare() starts afresh
        let timed = 0;
        const { runtime } = makeFakeRuntime({ engineExtras: { warmUp: async () => ({ frameMs: timed++ ? 14 : 75, compileMs: 1, buildMs: 1 }) } });
        const options = { loadRuntime: async () => runtime, canvas: canvas() };
        onWait = () => SimliClient.destroy_renderer();
        assert.equal((await SimliClient.prepare(options)).ready, false);
        assert.equal(timed, 1);
        assert.equal((await SimliClient.prepare(options)).ready, true);
        assert.equal(timed, 2);

        // No limit, nothing to take again
        SimliClient.destroy_renderer();
        waits.length = timed = 0;
        assert.equal((await SimliClient.prepare({ ...options, maxMeasuredFrameMs: 0 })).ready, true);
        assert.deepEqual([waits.length, timed], [0, 1]);
    } finally {
        globalThis.setTimeout = realTimeout;
        SimliClient.destroy_renderer();
    }
});

test("frame timing: the avatar of a device timed in prepare() may take up to 50 ms, and start() times it too", async () => {
    for (const [frameMs, warm, ok] of [[45, true, true], [55, true, false], [45, false, false]]) {
        await withFakeAudioContext(() => withTimedEngine(() => frameMs, async ({ runtime }) => {
            const { create } = runtime.TrinityEngine;
            runtime.TrinityEngine.create = async (o) => Object.assign(await create(o), warm ? { warmUp: async () => ({ frameMs: 38, compileMs: 1, buildMs: 1 }) } : {});
            const { client, reports } = telemetryClient(runtime);
            await (await prepared(client)).start();
            assert.equal(reports[0].outcome, ok ? "animate" : "fallback_probe", `${frameMs} ms, ${warm}`);
            assert.ok(Math.abs(reports[0].measuredFrameMs - frameMs) < 0.1);
            await client.stop();
        }));
    }
});

test("frame timing: a device timed in prepare() draws about half the frames while a call waits", async () => {
    for (const [warm, frames] of [[true, 7], [false, 13]]) {
        await withTimedEngine((n) => (n < 3 ? 90 : 24), async ({ runtime, state }) => {
            const { create } = runtime.TrinityEngine;
            runtime.TrinityEngine.create = async (o) => Object.assign(await create(o), warm ? { warmUp: async () => ({ frameMs: 24, compileMs: 1, buildMs: 1 }) } : {});
            const { client } = telemetryClient(runtime);
            assert.equal((await (await prepared(client)).loadAvatar()).loaded, true);
            assert.equal(state.done, frames);
            assert.ok(Math.abs(SimliClient.rendererProbeResult.measuredFrameMs - 24) < 0.1);
        });
    }
});

test("frame timing: an avatar that couldn't be timed as it loaded is when it's used next", async () => {
    await withTimedEngine(() => 79, async ({ runtime, state, log }) => {
        const { client } = telemetryClient(runtime, { animate: { allowFailover: false } });
        assert.equal((await (await prepared(client)).loadAvatar()).loaded, true);
        state.readyAt = 0;
        await assert.rejects(client.loadAvatar(), /79 ms/);
        assert.equal(log.loadedPackages.length, 1);
    }, { firstFrameMs: 5000 });
});

test("prepare(): a renderer destroyed while it warms up leaves nothing behind", async () => {
    let fail;
    const stuck = makeFakeRuntime({ engineExtras: { warmUp: () => new Promise((_, reject) => { fail = reject; }), destroy() { fail?.(new Error("engine destroyed")); } } });
    const first = SimliClient.prepare({ loadRuntime: async () => stuck.runtime, canvas: canvas() });
    while (!fail) await new Promise((r) => setTimeout(r, 1));
    SimliClient.destroy_renderer();
    const { runtime } = makeFakeRuntime();
    const second = SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas() });
    assert.equal((await first).ready, false);
    assert.equal((await second).ready, true);
    assert.equal(SimliClient.isRendererPrepared, true);
});

test("prepare({ wasmUrl }): a session that changes to its token's renderer doesn't wait for another warm-up", () => withRenderer(async (served) => {
    let warmUps = 0;
    const warmUp = async () => { warmUps++; return { frameMs: 10, compileMs: 1, buildMs: 1 }; };
    const { runtime, log } = makeFakeRuntime({ probeResult: hdProbe(), engineExtras: { warmUp } });
    const loadRuntime = async () => runtime;
    await SimliClient.prepare({ loadRuntime });
    await tokenSession(loadRuntime, { wasm_url: served.url, wasm_integrity: served.sha384 });
    assert.deepEqual([log.engineCreates, warmUps], [2, 1]);
}));

test("telemetry: what a hidden page shows isn't counted", (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.UTC(2026, 0) });
    const { runtime } = makeFakeRuntime();
    const { client, snapshots } = telemetryClient(runtime);
    const pass = (seconds) => { for (let n = 0; n < seconds; n++) t.mock.timers.tick(1000); };
    let sample = { fps: 25, frameMs: 20, pageHidden: false };
    client.telemetry.startSustained({ sample: () => sample });
    pass(5);
    sample = { fps: 3, frameMs: 90, pageHidden: true };
    pass(5);
    assert.deepEqual([snapshots.length, snapshots[0].fpsMin, snapshots[0].pageHidden, snapshots[0].sampleCount], [1, 25, true, 5]);
    pass(20);
    assert.equal(snapshots.length, 1, "nothing of windows spent hidden");
    // Back: the first number is still the old one
    sample = { fps: 3, frameMs: 90, pageHidden: false };
    pass(1);
    sample = { fps: 25, frameMs: 20, pageHidden: false };
    pass(19);
    assert.deepEqual(snapshots.slice(1).map((x) => [x.fpsMin, x.windowSec, x.pageHidden]), [[25, 10, true], [25, 10, false]]);
    client.telemetry.stopSustained();
});

test("prepare(): the benchmark may estimate up to 33 ms, or the budget the app set", async () => {
    for (const [options, expected] of [
        [{}, 33],
        [{ frameBudgetMs: 25 }, 25],
        [{ probe: { frameBudgetMs: 28 } }, 28],
        [{ frameBudgetMs: 25, probe: { maxFrameMs: 45, cache: false } }, 45],
    ]) {
        const { runtime, log } = makeFakeRuntime();
        await SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas(), ...options });
        assert.equal(log.probeOpts[0].maxFrameMs, expected);
        SimliClient.destroy_renderer();
    }
});

test("slow call: under 20 fps for 10 s counts, only while the GPU is what's slow", () => {
    // What a call shows second by second: the second it's found too slow, or null
    const found = (at, seconds = 60) => {
        const watch = new SlowCallWatch(0);
        let rows = 0;
        for (let s = 1; s <= seconds; s++) {
            const { fps, frameMs, rate = 25, hidden = false, asleep = false } = at(s);
            rows += rate;
            if (asleep) continue;
            const result = watch.add({ fps, frameMs, rows, hidden }, s * 1000);
            if (result !== null) return [s, Math.round(result)];
        }
        return null;
    };
    // From telemetry: an Intel gen-9 PC, and devices that keep up, with a slow first second
    assert.deepEqual(found(() => ({ fps: 11.3, frameMs: 165 })), [13, 11]);
    assert.equal(found((s) => (s < 3 ? { fps: 0.5, frameMs: 69 } : { fps: 25, frameMs: 37 })), null);
    assert.equal(found(() => ({ fps: 20.5, frameMs: 98 })), null);
    // Slows down later, and for good
    assert.deepEqual(found((s) => (s < 30 ? { fps: 24, frameMs: 60 } : { fps: 14, frameMs: 130 }))?.[0], 34);
    // A few bad seconds
    assert.equal(found((s) => (s > 20 && s < 24 ? { fps: 5, frameMs: 300 } : { fps: 25, frameMs: 35 })), null);
    // The connection's fault: no poses, whatever the GPU's clock makes of the few frames there are
    assert.equal(found(() => ({ fps: 6, frameMs: 20, rate: 6 })), null);
    assert.equal(found(() => ({ fps: 6, frameMs: 70, rate: 6 })), null);
    // Hidden, or asleep, and never 10 s in one go otherwise
    assert.equal(found((s) => ({ fps: 11, frameMs: 165, hidden: s % 8 === 0 })), null);
    assert.equal(found((s) => ({ fps: 11, frameMs: 165, asleep: s % 10 < 4 })), null);
});

test("slow call: it goes on to its end, and the page's next ones use server-rendered video", (t) => withFakeAudioContext(async () => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const realNow = performance.now;
    let now = 0;
    performance.now = () => now;
    const pass = (seconds) => { for (let n = 0; n < seconds; n++) { now += 1000; t.mock.timers.tick(1000); } };
    try {
        for (const [animate, slow] of [[{}, true], [{ maxMeasuredFrameMs: 0 }, false]]) {
            const { runtime, log } = makeFakeRuntime({ engineExtras: { stats: () => ({ fps: 11, lastFrameMs: 165, prepMs: 1, gaussians: 1 }) } });
            // Whoever opted out of telemetry is spared the next slow call as well
            const { client } = telemetryClient(runtime, { animate, telemetry: { enabled: false } });
            await (await prepared(client)).start();
            pass(20);
            assert.equal(client.connection.mode ?? "animate", "animate");
            assert.equal(log.engineDestroyed, 0, "the call isn't touched");
            await client.stop();
            assert.equal(log.engineDestroyed, slow ? 1 : 0);

            const again = await SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas() });
            assert.equal(again.ready, !slow);
            if (slow) {
                assert.match(again.fallbackReason, /11 fps .*performance gate/);
                assert.equal(SimliClient.rendererProbeResult.transport, "webrtc");
                const next = telemetryClient(runtime);
                await next.client.start();
                assert.equal(next.client.connection.mode, "livekit");
                assert.deepEqual([next.reports[0].outcome, next.reports[0].fallbackCode], ["fallback_probe", "budget_exceeded"]);
                await next.client.stop();
            }
            SimliClient.destroy_renderer();
        }
    } finally {
        performance.now = realNow;
    }
}));

const FACE_A = "c060fe44-9b14-43e8-b92c-83a0e230db11", FACE_B = "14c60d62-6ebf-424d-b626-1f4f91c33b04";

/** A renderer whose downloads and warm-up end when told to. */
function steppedRuntime() {
    const steps = { fetched: [], warm: null, tables: null };
    const { runtime, log } = makeFakeRuntime({
        probeResult: hdProbe(),
        engineExtras: { warmUp: () => new Promise((resolve) => { steps.warm = () => resolve({ frameMs: 14, compileMs: 1, buildMs: 1 }); }) },
    });
    runtime.fetchPackage = (face, opts) => new Promise((resolve, reject) => {
        const entry = { face, opts, aborted: false, finish: () => resolve({ face }), fail: () => reject(new Error("HTTP 500")) };
        opts.signal?.addEventListener("abort", () => { entry.aborted = true; reject(new Error("aborted")); });
        steps.fetched.push(entry);
    });
    return { runtime, log, steps };
}
const until = async (what) => { for (let i = 0; i < 500 && !what(); i++) await new Promise((r) => setTimeout(r, 1)); assert.ok(what()); };

test("preloadAvatar(): downloads while the renderer still warms up, and is on the GPU once it's ready", () => withFakeAudioContext(async () => {
    const { runtime, log, steps } = steppedRuntime();
    const early = SimliClient.preloadAvatar(FACE_A);
    await assert.rejects(early.downloaded, /prepare\(\) was not called/);

    const ready = SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas() });
    const progress = [];
    const links = { "manifest.json": "https://assets.simli.ai/x" };
    const ahead = SimliClient.preloadAvatar(FACE_A, { signedUrls: links, onProgress: (done) => progress.push(done) });
    await until(() => steps.fetched.length && steps.warm);
    assert.equal(steps.fetched[0].opts.signedUrls, links);
    steps.fetched[0].opts.onProgress(5, 10, 5);
    assert.deepEqual(progress, [5]);
    steps.fetched[0].finish();
    await ahead.downloaded;
    assert.equal(log.loadedPackages.length, 0, "not before the renderer is ready");
    steps.warm();
    assert.equal((await ready).ready, true);
    assert.equal(await ahead.loaded, true);
    assert.equal(SimliClient.loadedAvatarFace, FACE_A);

    // The session finds it there, whatever links it brings
    const { client } = telemetryClient(runtime, { animate: { faceId: FACE_A, signedUrls: { "manifest.json": "https://assets.simli.ai/y" } } });
    assert.equal((await client.loadAvatar()).loaded, true);
    assert.deepEqual([steps.fetched.length, log.loadedPackages.length], [1, 1]);

    // While a session has the renderer, another avatar is only downloaded
    const next = SimliClient.preloadAvatar(FACE_B);
    await until(() => steps.fetched.length === 2);
    steps.fetched[1].finish();
    assert.equal(await next.loaded, false);
    assert.equal(SimliClient.loadedAvatarFace, FACE_A);
    await client.stop();
}));

test("preloadAvatar(): a session takes over a download on its way, and tries its own links if that fails", () => withFakeAudioContext(async () => {
    const { runtime, log, steps } = steppedRuntime();
    const ready = SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas() });
    await until(() => steps.warm);
    steps.warm();
    await ready;
    SimliClient.preloadAvatar(FACE_A);
    await until(() => steps.fetched.length === 1);
    const links = { "manifest.json": "https://assets.simli.ai/y" };
    const { client } = telemetryClient(runtime, { animate: { faceId: FACE_A, signedUrls: links } });
    const loading = client.loadAvatar();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(steps.fetched.length, 1);
    steps.fetched[0].fail();
    await until(() => steps.fetched.length === 2);
    assert.equal(steps.fetched[1].opts.signedUrls, links);
    steps.fetched[1].finish();
    assert.equal((await loading).loaded, true);
    assert.equal(log.loadedPackages.length, 1);
    await client.stop();
}));

test("preloadAvatar(): the avatar asked for last wins, and a session for another stops the download", () => withFakeAudioContext(async () => {
    const { runtime, log, steps } = steppedRuntime();
    const ready = SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas() });
    const a = SimliClient.preloadAvatar(FACE_A);
    await until(() => steps.fetched.length === 1 && steps.warm);
    const b = SimliClient.preloadAvatar(FACE_B);
    await until(() => steps.fetched.length === 2);
    assert.equal(steps.fetched[0].aborted, true);
    await assert.rejects(a.downloaded);
    steps.warm();
    await ready;

    const { client } = telemetryClient(runtime, { animate: { faceId: FACE_A } });
    const loading = client.loadAvatar();
    await until(() => steps.fetched[1].aborted);
    await assert.rejects(b.loaded);
    await until(() => steps.fetched.length === 3);
    steps.fetched[2].finish();
    await loading;
    assert.equal(SimliClient.loadedAvatarFace, FACE_A);
    assert.equal(log.loadedPackages.length, 1);
    await client.stop();
}));

test("preloadAvatar(): fails with the device, and leaves nothing behind a destroyed renderer", async () => {
    const slow = makeFakeRuntime({ engineExtras: { warmUp: async () => ({ frameMs: 45, compileMs: 1, buildMs: 1 }) } });
    const result = SimliClient.prepare({ loadRuntime: async () => slow.runtime, canvas: canvas() });
    const ahead = SimliClient.preloadAvatar(FACE_A);
    assert.equal((await result).ready, false);
    await assert.rejects(ahead.loaded, /performance gate/);
    await assert.rejects(SimliClient.preloadAvatar(FACE_A).downloaded, /performance gate/);
    SimliClient.destroy_renderer();

    const { runtime, steps } = steppedRuntime();
    SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas() });
    const second = SimliClient.preloadAvatar(FACE_A);
    await until(() => steps.fetched.length === 1);
    SimliClient.destroy_renderer();
    assert.equal(steps.fetched[0].aborted, true);
    await assert.rejects(second.downloaded);
});

test("prepare(): the engine gets the shared tables while they arrive, where it can; an avatar's files wait for the rest", async () => {
    for (const streams of [true, false]) {
        const prev = { fetch: globalThis.fetch, caches: globalThis.caches };
        let last;
        const deleted = [];
        globalThis.caches = { open: async () => ({ match: async () => undefined, put: async (u, r) => { await r.arrayBuffer(); }, keys: async () => [], delete: async (u) => deleted.push(u) }) };
        globalThis.fetch = async () => new Response(new ReadableStream({ start(c) {
            c.enqueue(new Uint8Array([1, 2]));
            last = () => { c.enqueue(new Uint8Array([3])); c.close(); };
        } }));
        try {
            const { runtime, log } = makeFakeRuntime();
            runtime.SHARED_BUNDLE_URL = "https://assets.simli.ai/avatar/_web/shared_combined_v6.t2p";
            runtime.TrinityEngine.streamsShared = streams;
            const create = runtime.TrinityEngine.create;
            let given = null, avatars = 0;
            runtime.TrinityEngine.create = async (o) => Object.assign(await create(o), { loadShared: async (src) => { given = src; if (src instanceof Response) given = new Uint8Array(await src.arrayBuffer()); } });
            const fetchPackage = runtime.fetchPackage;
            runtime.fetchPackage = (...a) => { avatars++; return fetchPackage(...a); };
            const done = SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas() });
            SimliClient.preloadAvatar(FACE).loaded.catch(() => undefined);
            await until(() => log.engineCreates && last);
            await new Promise((r) => setTimeout(r, 20));
            assert.deepEqual([given instanceof Response, given !== null, avatars], [streams, streams, 0], "before the last bytes");
            last();
            assert.equal((await done).ready, true);
            assert.deepEqual([...new Uint8Array(given.buffer ?? given)], [1, 2, 3]);
            assert.equal(deleted.length, 0);
            await until(() => avatars);
        } finally {
            globalThis.fetch = prev.fetch;
            if (prev.caches === undefined) delete globalThis.caches; else globalThis.caches = prev.caches;
            SimliClient.destroy_renderer();
        }
    }
});

test("prepare(): the shared tables download during the benchmark, and stop if the device fails it", async () => {
    const prev = { fetch: globalThis.fetch, caches: globalThis.caches };
    const seen = [];
    globalThis.caches = { open: async () => ({ match: async () => undefined, put: async () => undefined, keys: async () => [], delete: async () => true }) };
    globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
        seen.push({ url, init });
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
    try {
        const { runtime } = makeFakeRuntime();
        runtime.SHARED_BUNDLE_URL = "https://assets.simli.ai/avatar/_web/shared_combined_v6.t2p";
        let verdict;
        runtime.probeDevice = () => new Promise((resolve) => { verdict = resolve; });
        const result = SimliClient.prepare({ loadRuntime: async () => runtime, canvas: canvas() });
        await until(() => seen.length && verdict);
        assert.equal(seen[0].init.signal.aborted, false);
        verdict({ transport: "webrtc", resolution: null, reason: "too slow" });
        assert.equal((await result).ready, false);
        assert.equal(seen[0].init.signal.aborted, true);
    } finally {
        globalThis.fetch = prev.fetch;
        if (prev.caches === undefined) delete globalThis.caches; else globalThis.caches = prev.caches;
        SimliClient.destroy_renderer();
    }
});
