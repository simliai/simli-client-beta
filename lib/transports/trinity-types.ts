// Structural TypeScript interfaces for the Trinity-2 WebGPU npm runtime
// (`@simli/trinity-webgpu`). All rendering code and WGSL shaders live inside the
// compiled `.wasm` binary fetched at runtime from `https://assets.simli.ai/sdk/<sha256>`
// with Subresource Integrity (SRI) verification. Public simli-client carries zero WASM binaries.

import type { AnimateViewport } from "./viewport";

/** The server-rendered transports. */
export type WebRTCTransportMode = "livekit" | "p2p";
/** What `transport_mode` takes: server-rendered video, or `"animate"` to draw the avatar on the visitor's GPU. */
export type TransportMode = WebRTCTransportMode | "animate";
/** The transport actively running for a session (`"animate"` when WebGPU is active, else WebRTC). */
export type ActiveTransport = TransportMode;

export interface WebGPUAdapterSummary {
    vendor: string;
    architecture: string;
    device: string;
    description: string;
    isFallback: boolean;
    // The runtimes published so far leave these three out: the renderer adds them (addGpuFeatures)
    hasF16?: boolean;
    hasSubgroups?: boolean;
    maxBufferSize?: number;
    maxStorageBufferBindingSize: number;
    maxComputeInvocationsPerWorkgroup: number;
    maxComputeWorkgroupStorageSize: number;
}

export interface ResolutionSize {
    width: number;
    height: number;
}

export interface WebGPUProbeSummary {
    transport: "animate" | "webrtc";
    width?: number | null;
    height?: number | null;
    resolution: number | null;
    upscaleWidth?: number | null;
    upscaleHeight?: number | null;
    upscaleTo: number | null;
    framing?: { zoom: number; cx?: number; cy?: number } | null;
    estimatedFrameMs?: number | null;
    measuredFrameMs?: number | null;
    tierMsBySize?: Record<string, number>;
    adapter: WebGPUAdapterSummary | null;
    reason: string;
    cached: boolean;
    probeMs: number;
    /** The SHA-256 that names the renderer in use, whose benchmark this normally is. */
    rendererHash?: string;
}

export interface WebGPUProbeOptions {
    /**
     * Maximum internal/display render resolution `{ width, height }` (16:9, 9:16, or 1:1).
     * Must share the same aspect ratio as `minResolution`. Default: `{ width: 1280, height: 720 }`.
     */
    maxResolution?: ResolutionSize;
    /**
     * Minimum acceptable internal render resolution before deferring to WebRTC.
     * Must share the same aspect ratio as `maxResolution`. Default: `{ width: 960, height: 540 }`.
     */
    minResolution?: ResolutionSize | 384 | 512 | 768;
    /** @deprecated Prefer `maxResolution: { width, height }`. */
    targetResolution?: 512 | 768 | 1080;
    /** Frame-time ceiling in ms (default 33 ms). */
    frameBudgetMs?: number;
    /** Estimated frame time at `minResolution` over which the device is ruled out. Default: `frameBudgetMs`. */
    maxFrameMs?: number;
    useCache?: boolean;
    cache?: boolean;
    cacheTtlMs?: number;
    force?: boolean;
}

export interface WebGPUDeviceProfile {
    id: string;
    label: string;
    family: string;
    generation: string;
    priority?: number;
    match: Record<string, unknown>;
    features: Record<string, unknown>;
}

export interface WebGPUEngineStats {
    fps: number;
    lastFrameMs: number;
    prepMs: number;
    gaussians: number;
    width?: number;
    height?: number;
    profileId?: string | null;
    signatureEnforced?: boolean;
}

export interface WebGPUEngineOptions {
    canvas: HTMLCanvasElement;
    /** @internal Server-provided OTA WASM URL (strictly validated to `https://assets.simli.ai`). */
    wasmUrl?: string | URL;
    /** @internal Server-provided SRI hash paired with OTA `wasmUrl`. */
    wasmIntegrity?: string;
    /** @internal Pinned release version resolved on `https://assets.simli.ai/sdk/<hash>`. */
    wasmVersion?: string;
    telemetryUrl?: string;
    size?: number;
    height?: number;
    maxResolution?: ResolutionSize;
    minResolution?: ResolutionSize | 384 | 512 | 768;
    upscaleTo?: number;
    upscaleHeight?: number;
    upscaleSharpen?: number;
    framing?: { zoom: number; cx?: number; cy?: number };
    autoFrame?: boolean;
    probe?: WebGPUProbeSummary | boolean;
    probeOptions?: WebGPUProbeOptions;
    tile?: 8 | 16;
    layer?: boolean;
    fast?: boolean;
    maxFps?: number;
    useDeviceProfile?: boolean;
    deviceProfiles?: readonly WebGPUDeviceProfile[] | string;
    features?: Record<string, unknown>;
    gpuMesh?: boolean;
    cameraCull?: boolean;
    cameraCullMargin?: number;
    feather?: number;
    inflight?: 0 | 1 | 2;
    binningCheck?: boolean;
    decodeWorker?: boolean;
    keepAvatars?: number;
    keepGraphs?: boolean;
    onLog?: (level: "info" | "warn" | "error", line: string) => void;
    onDeviceLost?: (reason: string) => void;
}

export interface WebGPULiveOptions {
    styleId?: string;
    audioContext?: AudioContext;
    /** Optional AudioNode output (e.g. MediaStreamAudioDestinationNode attached to audioElement). */
    audioDestination?: AudioNode;
    chunkMs?: number;
    dropOpening?: boolean;
    catchUp?: boolean;
    maxBacklogMs?: number;
    extremeBufferingMs?: number;
    avOffsetMs?: number;
    reroutes?: number;
    crossfadeFrames?: number;
    /** Animate WebSocket wire protocol version (`1` or `2`). */
    protocolVersion?: number;
    /** Turn-onset scheduling lead in ms for Protocol v2 (default 80 ms). */
    startLeadMs?: number;
    rowLagMs?: number;
    interpolate?: boolean;
    /** Optional WebSocket constructor / factory override (used in tests or custom hosts). */
    webSocket?: (url: string) => WebSocket;
}

export interface AvatarLoadInfo {
    width: number;
    height: number;
    gaussians: number;
    loadMs: number;
    restMs: number;
}

/** What `TrinityEngine.warmUp()` found out about the device. */
export interface WarmUpInfo {
    /** What a frame takes, drawn back to back, ms. */
    frameMs: number;
    /** Waiting for the shaders to compile, ms. */
    compileMs: number;
    /** Building the stand-in and uploading the shared tables, ms. */
    buildMs: number;
}

export interface TrinityEngineLike {
    /** A `Response`, unpacked as it arrives, only where the runtime has `TrinityEngine.streamsShared`. */
    loadShared(src: string | URL | ArrayBuffer | Uint8Array | Response): Promise<void>;
    /**
     * Compiles the shaders and times frames on a made-up avatar, off-screen. Null if an
     * avatar was loaded meanwhile. Not in renderers before 2026-12-29.1.
     */
    warmUp?(opts?: { limitMs?: number }): Promise<WarmUpInfo | null>;
    loadPackage(pkg: unknown, opts?: { swap?: boolean }): Promise<AvatarLoadInfo>;
    preparePackage?(pkg: unknown): void;
    setFraming?(zoom: number, cx?: number, cy?: number): void;
    /** Render size; rebuilds between frames. */
    setSize?(width: number, height?: number): void;
    /** Display size upscaled to; 0 for none. */
    setUpscale?(width: number, height?: number): void;
    setLive(on: boolean): void;
    restParams?(): Float32Array;
    commit?(v: Float32Array, teeth: boolean): void;
    setRestRow?(row: Float32Array | null): void;
    setNeckBlend?(strength: number): void;
    setLidFade?(on: boolean): void;
    setWatermarkResidual?(data: Int8Array | Uint8Array, scale: number, strength?: number, maxDelta?: number): void;
    stats?(): { fps: number; lastFrameMs: number; prepMs: number; gaussians: number };
    /** Frames the GPU has finished since the engine was made. */
    framesDone?(): number;
    /** The most frames drawn a second; 0 for no limit. */
    setMaxFps?(fps: number): void;
    readonly activeFeatures?: { maxFps?: number };
    readonly size?: { width: number; height: number };
    readonly signatureEnforced?: boolean;
    destroy(): void;
    readonly probeResult?: WebGPUProbeSummary | null;
    readonly activeProfile?: WebGPUDeviceProfile | null;
}

export interface LiveSessionLike {
    start(): Promise<void>;
    stop(): void;
    pushAudio(pcm: Int16Array | Uint8Array): void;
    endTurn?(): void;
    interrupt(): void;
    playImmediate(pcm: Int16Array | Uint8Array): void;
    resumeAudio?(): Promise<void>;
    /** True on real LiveSession instances that emit `firstFrame` once the first server pose is committed. */
    readonly emitsFirstFrame?: boolean;
    on(event: string, cb: (...args: any[]) => void): () => void;
    off(event: string, cb: (...args: any[]) => void): void;
}

export interface PackageCacheLike {
    get(faceId: string, onProgress?: (done: number, total: number, bytes: number) => void): Promise<unknown>;
    prefetch?(faceId: string): void;
}

export interface TrinityWebGPURuntime {
    SHARED_BUNDLE_URL: string;
    LATEST_PINNED_WASM_VERSION?: string;
    resolvePinnedWasmRelease?: (version: string) => { url: string; integrity: string };
    probeDevice(opts?: WebGPUProbeOptions): Promise<WebGPUProbeSummary>;
    fetchPackage(
        faceId: string,
        opts?: {
            bucketBase?: string;
            signedUrls?: Record<string, string>;
            onProgress?: (done: number, total: number, bytes: number) => void;
            signal?: AbortSignal;
        },
    ): Promise<unknown>;
    PackageCache?: new (opts?: {
        fetch?: { bucketBase?: string; signedUrls?: Record<string, string> };
    }) => PackageCacheLike;
    TrinityEngine: {
        create(opts: WebGPUEngineOptions): Promise<TrinityEngineLike>;
        streamsShared?: boolean;
    };
    LiveSession: new (
        opts: WebGPULiveOptions & {
            engine: TrinityEngineLike;
            faceId: string;
            tokenProvider: (faceId: string, styleId: string | undefined) => Promise<string>;
            onLog?: (line: string) => void;
        },
    ) => LiveSessionLike;
    parseContract?(msg: Uint8Array): unknown;
    buildMapper?(count: number, contract: unknown, note?: (s: string) => void): {
        teeth: boolean;
        drive(row: Float32Array, dst: Float32Array, tick: number): void;
    } | null;
    decodeWatermarkResidual?(payload: unknown): Promise<{
        data: Int8Array;
        scale: number;
        strength: number;
        maxDelta: number;
    } | null>;
    StreamUpsampler?: new (outRate: number, inRate?: number) => {
        push(bytes: Uint8Array): Float32Array;
        reset(): void;
    };
}

/** Default atomic immutable WebGPU runtime bundle (JS + embedded WASM) hosted on `assets.simli.ai/sdk/`. */
export const DEFAULT_ANIMATE_RUNTIME_URL =
    "https://assets.simli.ai/sdk/84596050479fad0adaac39346f719960759e45561f36ccc67a099a7c88ce96a4.js";
/** SHA-384 Subresource Integrity digest for `DEFAULT_ANIMATE_RUNTIME_URL`. */
export const DEFAULT_ANIMATE_RUNTIME_INTEGRITY =
    "sha384-LSGkCHAZAFpb+gWTTrIK7vBpIwQlFVoU3dtjsGgZY1smGzlNMNLVaxYC2wgAuUse";

export interface LoadAvatarOptions {
    /** Pre-signed URL map for private avatar package buckets (overrides `animate.signedUrls`). */
    signedUrls?: Record<string, string>;
    /** Force reload even if `faceId` is already loaded in the shared renderer. */
    force?: boolean;
    /** Progress callback while fetching the avatar package. */
    onProgress?: (done: number, total: number, bytes: number) => void;
}

/** What `SimliClient.preloadAvatar()` is up to. Neither has to be awaited, or its failure caught. */
export interface AvatarPreload {
    /** Its files are here. Rejects if they couldn't be fetched, or another avatar was asked for since. */
    downloaded: Promise<void>;
    /**
     * True once it's on the GPU: a session with it starts at once. False if it was left at
     * its files, for a session or another avatar. Rejects if this device can't run it.
     */
    loaded: Promise<boolean>;
}

export interface PrepareResult {
    /** Transport selected by the benchmark (`"animate"` if WebGPU passed, else the fallback WebRTC transport). */
    transport: ActiveTransport;
    /** True when the namespace-wide WebGPU execution graph is prepped and ready. */
    ready: boolean;
    /** WebGPU probe summary, when probed. */
    probe: WebGPUProbeSummary | null;
    /** Reason WebGPU fell back to WebRTC, if any. */
    fallbackReason?: string;
}

export interface LoadAvatarResult {
    /** Transport that will be used on `start()`. */
    transport: ActiveTransport;
    /** True when the avatar files were loaded into the shared WebGPU renderer. */
    loaded: boolean;
    /** Face UUID requested. */
    faceId: string;
    /** Avatar build/rest metrics when loaded in WebGPU mode. */
    avatar?: AvatarLoadInfo;
    /** Reason WebGPU fell back to WebRTC, if any. */
    fallbackReason?: string;
}

export interface PrepareOptions {
    /** Optional explicit ESM URL for loading the WebGPU JS wrapper remotely. */
    runtimeUrl?: string;
    /** Optional custom loader returning the WebGPU JS wrapper (e.g. `() => import("@simli/trinity-webgpu")`). */
    loadRuntime?: () => Promise<TrinityWebGPURuntime>;
    /**
     * The renderer to load, as the API names it: `wasm_url` from `/compose/token`, or from
     * `GET /assets/renderer/default` (`getSimliRendererAsset`) before there is a token. A
     * session whose token names the same one then starts without loading another. Defaults
     * to the one this SDK was released with. Must be `https://assets.simli.ai/sdk/<sha256>`;
     * `prepare()` rejects any other.
     */
    wasmUrl?: string | null;
    /** `wasm_integrity`, returned along with it. The file has to match it and the SHA-256 in the URL. */
    wasmIntegrity?: string | null;
    /** Run the silent WebGPU performance bench before prepping the graph. Defaults to `true`. */
    probe?: boolean | WebGPUProbeOptions;
    /**
     * Maximum internal/display WebGPU render resolution `{ width, height }` (16:9, 9:16, or 1:1).
     * Independent of server `streaming_width`/`streaming_height`. Default: `{ width: 1280, height: 720 }`.
     */
    maxResolution?: ResolutionSize;
    /**
     * Minimum acceptable internal WebGPU render resolution before deferring to WebRTC.
     * Must share the same aspect ratio as `maxResolution`. Default: `{ width: 960, height: 540 }`.
     */
    minResolution?: ResolutionSize;
    /** Maximum GPU frame time (ms) the benchmark may estimate before stepping down or deferring to WebRTC. Default: 33 ms. */
    frameBudgetMs?: number;
    /**
     * Maximum GPU frame time (ms) before deferring to WebRTC, measured on a made-up avatar in
     * `SimliClient.prepare()`. The benchmark only estimates it, and is far off on some phones.
     * The first avatar loaded is timed too, and may take a quarter more. `0` to not measure.
     * Default: 40 ms.
     */
    maxMeasuredFrameMs?: number;
    /** Optional avatar package bucket / proxy base URL. */
    bucketBase?: string;
    /** Optional shared tables bundle URL (defaults to the runtime's `SHARED_BUNDLE_URL`, or its smaller v5 where that's v4). */
    sharedBundleUrl?: string;
    /** Optional caller-owned canvas for direct rendering instead of overriding `videoElement`. */
    canvas?: HTMLCanvasElement;
    /** The WebRTC transport `prepare()` names if the device can't run Animate (default `"livekit"`). */
    fallbackTransport?: WebRTCTransportMode;
    /** Automatically fall back instead of rejecting `prepare()` when WebGPU fails (default `true`). */
    allowFailover?: boolean;
    /** Additional options forwarded to `TrinityEngine.create(...)` (WASM source is always locked to `https://assets.simli.ai`). */
    engineOptions?: Partial<
        Omit<
            WebGPUEngineOptions,
            "canvas" | "probe" | "probeOptions" | "wasmUrl" | "wasmIntegrity" | "wasmVersion"
        >
    >;
}

export interface AnimateOptions extends Omit<PrepareOptions, "fallbackTransport" | "wasmUrl" | "wasmIntegrity"> {
    /** What a session with `transport_mode: "animate"` uses when Animate can't run (default `"livekit"`). */
    fallbackTransport?: WebRTCTransportMode;
    /**
     * Trinity-2 face UUID to fetch and render locally via WebGPU.
     * Optional when supplied inside the session token object or via `loadAvatar(faceId)`.
     */
    faceId?: string;
    /**
     * Opt-out of the zero-copy `<canvas>` override of `videoElement`.
     *
     * - `false` (default): On WebGPU, `SimliClient` overrides `videoElement` in place
     *   with a managed `<canvas>` (zero frame-copy overhead) and restores `videoElement`
     *   on failover or `SimliClient.destroy_renderer()`.
     * - `true`: Enforces keeping `videoElement` untouched in the DOM; renders WebGPU
     *   offscreen and attaches `canvas.captureStream(25)` to `videoElement.srcObject`.
     */
    useVideoElement?: boolean;
    /**
     * Route Animate audio through `MediaStreamAudioDestinationNode` -> `audioElement.srcObject`
     * (`true`, default) or directly to `AudioContext.destination` (`false`, synced to
     * `audioElement.muted` / `audioElement.volume`). Direct playback avoids Chrome's
     * MediaStream `<audio>` clock-drift resampler / pitch-warping when a mic is open.
     */
    useAudioMediaStream?: boolean;
    /** Simli Animate style id (default `"natural_6"`). */
    styleId?: string;
    /**
     * Optional token refresher called on Animate reconnects/reroutes.
     * Initial connection reuses the exact same `session_token` passed to `SimliClient`.
     */
    tokenProvider?: (faceId: string, styleId?: string) => Promise<string>;
    /** Optional pre-signed URL map for private package buckets (auto-populated from `/compose/token`). */
    signedUrls?: Record<string, string>;
    /**
     * Signed background URL returned by `/compose/token` (resolves `background_id`
     * when passed, or the avatar's own background matching `streaming_width` × `streaming_height`).
     * Automatically populated from the `SimliSessionToken` object.
     */
    tokenBackgroundUrl?: string;
    /**
     * Pure-CSS background composited behind the premultiplied WebGPU canvas:
     * - `undefined` / `"default"` (default): uses `token.background_url`, then signed
     *   `package_urls['optimized/backgrounds/background_{aspect}.webp']`, then public CDN
     *   `assets.simli.ai/avatar/<faceId>/optimized/backgrounds/background_{aspect}.webp`.
     * - `null` / `"transparent"`: leaves the canvas transparent so your own CSS,
     *   `<img>`, or `<video>` placed behind it shows through.
     * - Image URL (`https://...`, `/...`, `data:...`) or CSS value (`#000`, `linear-gradient(...)`).
     */
    background?: string | null;
    /**
     * What the avatar is rendered at. Change it live with `setAnimateViewport`.
     * - `"fixed"` (default): one size, 16:9 unless `maxResolution` says otherwise,
     *   center-cropped by CSS to the element.
     * - `"auto"`: for elements that change shape. One 16:9 picture, shown by its height:
     *   a narrower element crops its sides, and a wider one shows more background. A
     *   resize takes no rendering, and the avatar keeps its size relative to the
     *   element's height. The avatar's own background is its 16:9 one throughout,
     *   cropped along with it, where the others choose one of three by the element's
     *   shape.
     * - `{ width, height }`: this shape, at up to this many pixels.
     *
     * Never more pixels than the GPU benchmark allowed.
     */
    viewport?: AnimateViewport;
    /** @deprecated Alias for `background`. */
    backgroundUrl?: string;
    /** @internal Server OTA WASM URL from `/compose/token` (strictly validated to `https://assets.simli.ai`). */
    _tokenWasmUrl?: string;
    /** @internal Server OTA SRI digest paired with `_tokenWasmUrl`. */
    _tokenWasmIntegrity?: string;
    /** Animate WebSocket wire protocol version (`1` or `2`; overrides token `protocol_version`). */
    protocolVersion?: number;
    /** Additional options forwarded to `new LiveSession(...)` or `new AnimateV2Session(...)`. */
    liveOptions?: Partial<WebGPULiveOptions>;
}
