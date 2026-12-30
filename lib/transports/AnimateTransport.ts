import { SimliClientEvents } from "../events";
import { Logger } from "../Logger";
import { BaseSignaling, ClientSignals } from "../signaling/BaseSignaling";
import type { SustainedPerfSample } from "../telemetry";
import { AnimateV2Session } from "./AnimateV2Session";
import { BaseTransport, EventCallback, EventMap } from "./BaseTransport";
import {
    DEFAULT_ANIMATE_RUNTIME_INTEGRITY,
    DEFAULT_ANIMATE_RUNTIME_URL,
    type AnimateOptions,
    type AvatarLoadInfo,
    type AvatarPreload,
    type LiveSessionLike,
    type LoadAvatarOptions,
    type PackageCacheLike,
    type PrepareOptions,
    type ResolutionSize,
    type TrinityEngineLike,
    type TrinityWebGPURuntime,
    type WebGPUAdapterSummary,
    type WebGPUEngineOptions,
    type WebGPUEngineStats,
    type WebGPUProbeOptions,
    type WebGPUProbeSummary,
} from "./trinity-types";
import { AvatarDownloads } from "./avatarDownloads";
import { forgetBundle, preferredBundleUrl, sharedBundle } from "./bundleCache";
import { AVATAR_LEEWAY, DEFAULT_MAX_ESTIMATED_FRAME_MS, DEFAULT_MAX_MEASURED_FRAME_MS, FpsReader, RETIME_DELAY_MS, RETIME_RATIO, SlowCallWatch, timeAvatarFrames } from "./frameTiming";
import {
    benchmarkFrameMs,
    fitViewport,
    viewportBudget,
    viewportDiffers,
    wideViewport,
    WIDE_ASPECT,
    type AnimateViewport,
    type ViewportBudget,
    type ViewportSize,
} from "./viewport";

type GpuFeatures = Pick<WebGPUAdapterSummary, "hasF16" | "hasSubgroups" | "maxBufferSize">;

/** What the GPU supports, from the adapter the runtime's benchmark asks for too. Never throws. */
async function readGpuFeatures(): Promise<GpuFeatures | null> {
    try {
        const gpu = (navigator as unknown as {
            gpu?: {
                requestAdapter(opts: { powerPreference: string }): Promise<{
                    features: { has(name: string): boolean };
                    limits: { maxBufferSize: number };
                } | null>;
            };
        }).gpu;
        const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" });
        if (!adapter) return null;
        return {
            hasF16: adapter.features.has("shader-f16"),
            hasSubgroups: adapter.features.has("subgroups"),
            maxBufferSize: adapter.limits.maxBufferSize,
        };
    } catch {
        return null;
    }
}

/** Fills in what the runtime's summary of the adapter leaves out. */
function addGpuFeatures(adapter: WebGPUAdapterSummary, features: GpuFeatures): void {
    adapter.hasF16 ??= features.hasF16;
    adapter.hasSubgroups ??= features.hasSubgroups;
    adapter.maxBufferSize ??= features.maxBufferSize;
}

/**
 * Typed error thrown when WebGPU Animate cannot run on this device or session
 * and SimliClient should fail over cleanly to WebRTC.
 */
export class AnimateFallbackError extends Error {
    readonly probe: WebGPUProbeSummary | null;
    constructor(reason: string, probe: WebGPUProbeSummary | null = null) {
        super(reason);
        this.name = "AnimateFallbackError";
        this.probe = probe;
    }
}

// Keep CommonJS TypeScript from rewriting dynamic ESM imports to require()
// while allowing npm specifiers (`@simli/trinity-webgpu`) and explicit URLs.
const dynamicImportSpecifier = new Function("spec", "return import(/* webpackIgnore: true */ spec)") as (
    spec: string,
) => Promise<TrinityWebGPURuntime>;

function normalizeAnimateUrl(simliBaseWSURL: string, tokenOrUrl: string): string {
    if (tokenOrUrl.startsWith("ws://") || tokenOrUrl.startsWith("wss://")) {
        return tokenOrUrl;
    }
    const base = simliBaseWSURL.replace(/\/+$/, "");
    return `${base}/compose/animate?session_token=${encodeURIComponent(tokenOrUrl)}`;
}

export const DEFAULT_ASSETS_ORIGIN = "https://assets.simli.ai";
const ASSETS_ORIGIN = DEFAULT_ASSETS_ORIGIN;
const DEFAULT_AVATAR_BUCKET = `${ASSETS_ORIGIN}/avatar/`;

/** A renderer release, and every hash its file has to match. */
interface Renderer {
    url: string;
    integrity: string[];
}

// A release is named by its own SHA-256
const RENDERER_URL = /^https:\/\/assets\.simli\.ai\/sdk\/([0-9a-f]{64})(\.js)?$/;

/**
 * Checks a renderer's URL, and returns it with what its file is held to: the SHA-256 in
 * the URL, and the integrity given along with it, if any. Both, so that neither can be
 * swapped alone.
 */
export function assertRenderer(wasmUrl: string, wasmIntegrity?: string | null): Renderer {
    const url = String(wasmUrl).trim();
    const hex = RENDERER_URL.exec(url)?.[1];
    if (!hex) {
        throw new TypeError(`Invalid wasmUrl "${url}": expected ${ASSETS_ORIGIN}/sdk/<sha256>, as the API returns it`);
    }
    const bytes = hex.match(/../g)!.map((byte) => parseInt(byte, 16));
    const integrity = [`sha256-${btoa(String.fromCharCode(...bytes))}`];
    const given = wasmIntegrity?.trim();
    if (given) {
        if (!/^sha(256|384)-[A-Za-z0-9+/]+={0,2}$/.test(given)) {
            throw new TypeError(`Invalid wasmIntegrity "${given}": expected one sha256- or sha384- hash, as the API returns it`);
        }
        if (given !== integrity[0]) integrity.push(given);
    }
    return { url, integrity };
}

/** The renderer asked for: the session token's, else the one given to prepare(). None is the SDK's own. */
function requestedRenderer(opts: PrepareOptions): Renderer | null {
    const { _tokenWasmUrl, _tokenWasmIntegrity } = opts as AnimateOptions;
    if (_tokenWasmUrl) {
        try {
            return assertRenderer(_tokenWasmUrl, _tokenWasmIntegrity);
        } catch {
            // Not one of ours: as if the token named none
        }
    }
    return opts.wasmUrl ? assertRenderer(opts.wasmUrl, opts.wasmIntegrity) : null;
}

function isJsBundleUrl(url: string): boolean {
    const path = url.split(/[?#]/, 1)[0] ?? "";
    return /\.m?js$/i.test(path);
}

async function verifyBufferSri(buf: ArrayBuffer, integrity: string): Promise<void> {
    const tokens = integrity.trim().split(/\s+/).filter(Boolean);
    const checks: Array<{ algo: "SHA-384" | "SHA-256"; b64: string }> = [];
    for (const tok of tokens) {
        if (tok.startsWith("sha384-")) checks.push({ algo: "SHA-384", b64: tok.slice(7) });
        else if (tok.startsWith("sha256-")) checks.push({ algo: "SHA-256", b64: tok.slice(7) });
    }
    if (checks.length === 0) {
        throw new Error(`Invalid SRI integrity string: "${integrity}"`);
    }
    for (const { algo, b64 } of checks) {
        const digest = new Uint8Array(await crypto.subtle.digest(algo, buf));
        let bin = "";
        for (let i = 0; i < digest.length; i++) bin += String.fromCharCode(digest[i]!);
        if (btoa(bin) === b64) return;
    }
    throw new Error(`WebGPU runtime SRI integrity mismatch for "${integrity}"`);
}

/** The file, if it matches every hash it's held to. */
async function fetchVerified({ url, integrity }: Renderer): Promise<ArrayBuffer> {
    const res = await fetch(url, { mode: "cors", credentials: "omit" });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    const buf = await res.arrayBuffer();
    for (const hash of integrity) await verifyBufferSri(buf, hash);
    return buf;
}

async function importVerifiedRuntime(renderer: Renderer): Promise<TrinityWebGPURuntime> {
    const { url } = renderer;
    if (
        typeof fetch === "function" &&
        typeof crypto !== "undefined" &&
        crypto.subtle &&
        typeof Blob === "function" &&
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function"
    ) {
        const buf = await fetchVerified(renderer);
        const blobUrl = URL.createObjectURL(new Blob([buf], { type: "application/javascript" }));
        try {
            return await dynamicImportSpecifier(blobUrl);
        } catch {
            // Strict CSP may disallow blob: module imports even after SRI verified the
            // immutable assets.simli.ai payload; fall back to importing the verified URL.
            return await dynamicImportSpecifier(url);
        } finally {
            URL.revokeObjectURL(blobUrl);
        }
    }
    return await dynamicImportSpecifier(url);
}

function backgroundVariantForAspect(aspectRatio: number): string {
    return aspectRatio > 1.25
        ? "background_16x9.webp"
        : aspectRatio < 0.8
            ? "background_9x16.webp"
            : "background_1x1.webp";
}

const DEFAULT_AVATAR_BG_PATH_RE = /\/optimized\/backgrounds\/background_(?:16x9|9x16|1x1)\.webp$/i;

function isAvatarDefaultBackgroundUrl(rawUrl: string): boolean {
    try {
        return DEFAULT_AVATAR_BG_PATH_RE.test(new URL(rawUrl).pathname);
    } catch {
        return DEFAULT_AVATAR_BG_PATH_RE.test(rawUrl.split("?")[0] ?? "");
    }
}

function defaultAvatarBackgroundUrl(
    faceId: string,
    aspectRatio: number,
    bucketBase?: string,
    signedUrls?: Record<string, string>,
    tokenBackgroundUrl?: string,
): string {
    // 1. If `/compose/token` returned a custom uploaded background (`background_id`),
    //    always honor it directly.
    if (tokenBackgroundUrl && !isAvatarDefaultBackgroundUrl(tokenBackgroundUrl)) {
        return tokenBackgroundUrl;
    }
    // 2. For the avatar's own default background, pick the signed variant in `package_urls`
    //    matching the active render/display aspect ratio (`16x9` | `9x16` | `1x1`), falling
    //    back to `tokenBackgroundUrl` before trying other variants.
    const variant = backgroundVariantForAspect(aspectRatio);
    if (signedUrls) {
        const exact = signedUrls[`optimized/backgrounds/${variant}`] ?? signedUrls[`backgrounds/${variant}`];
        if (exact) return exact;
    }
    if (tokenBackgroundUrl) {
        return tokenBackgroundUrl;
    }
    if (signedUrls) {
        for (const fallbackVariant of ["background_16x9.webp", "background_1x1.webp", "background_9x16.webp"]) {
            const hit = signedUrls[`optimized/backgrounds/${fallbackVariant}`] ?? signedUrls[`backgrounds/${fallbackVariant}`];
            if (hit) return hit;
        }
    }
    // 3. Public CDN fallback
    const base = (bucketBase || DEFAULT_AVATAR_BUCKET).replace(/\/+$/, "");
    return `${base}/${encodeURIComponent(faceId)}/optimized/backgrounds/${variant}`;
}

function resolveBackgroundSpec(
    bg: string | null | undefined,
    faceId: string | null,
    aspectRatio: number,
    bucketBase?: string,
    signedUrls?: Record<string, string>,
    tokenBackgroundUrl?: string,
): string | null {
    if (bg === null || bg === "transparent") return null;
    if (bg === undefined || bg === "default") {
        if (faceId) {
            return defaultAvatarBackgroundUrl(faceId, aspectRatio, bucketBase, signedUrls, tokenBackgroundUrl);
        }
        return tokenBackgroundUrl ?? null;
    }
    return bg;
}

const ms = (duration: number): string => `${Math.round(duration)} ms`;

function waitNextAnimationFrame(): Promise<void> {
    if (typeof requestAnimationFrame !== "function") return Promise.resolve();
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function preloadImageUrl(url: string | null, timeoutMs = 2500): Promise<void> {
    if (!url || !isImageUrlLike(url) || typeof Image === "undefined") return Promise.resolve();
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        const img = new Image();
        img.onload = finish;
        img.onerror = finish;
        img.src = url;
        if (img.complete) finish();
    });
}

function isImageUrlLike(value: string): boolean {
    return (
        value.startsWith("http://") ||
        value.startsWith("https://") ||
        value.startsWith("/") ||
        value.startsWith("data:") ||
        value.startsWith("blob:")
    );
}

function applyCanvasBackground(
    canvas: HTMLCanvasElement,
    bg: string | null | undefined,
    faceId: string | null,
    aspectRatio: number,
    bucketBase?: string,
    signedUrls?: Record<string, string>,
    tokenBackgroundUrl?: string,
): void {
    const resolved = resolveBackgroundSpec(bg, faceId, aspectRatio, bucketBase, signedUrls, tokenBackgroundUrl);
    if (!resolved) {
        canvas.style.background = "";
        canvas.style.backgroundImage = "";
        canvas.style.backgroundColor = "transparent";
        return;
    }
    if (isImageUrlLike(resolved)) {
        canvas.style.background = "";
        canvas.style.backgroundColor = "transparent";
        canvas.style.backgroundImage = `url("${resolved.replace(/"/g, '\\"')}")`;
        canvas.style.backgroundSize = "cover";
        canvas.style.backgroundPosition = "center";
        canvas.style.backgroundRepeat = "no-repeat";
    } else {
        canvas.style.backgroundImage = "";
        canvas.style.background = resolved;
    }
}

function measureElementAspect(el: HTMLElement | null | undefined): number {
    if (!el) return 16 / 9;
    const w = (el as unknown as { clientWidth?: number }).clientWidth || 0;
    const h = (el as unknown as { clientHeight?: number }).clientHeight || 0;
    if (w > 0 && h > 0) return w / h;
    const sw = parseFloat(el.style?.width || "");
    const sh = parseFloat(el.style?.height || "");
    if (sw > 0 && sh > 0) return sw / sh;
    return 16 / 9;
}
/** The SHA-256 in the URL of the renderer that `opts` leads to; undefined for the app's own runtime. */
function rendererHash(opts: PrepareOptions): string | undefined {
    const url = requestedRenderer(opts)?.url ?? (opts.loadRuntime ? "" : DEFAULT_ANIMATE_RUNTIME_URL);
    return /\/sdk\/([0-9a-f]{64})(?:\.js)?$/.exec(url)?.[1];
}

function resolveWasmKey(opts: PrepareOptions): string {
    const requested = requestedRenderer(opts);
    return requested ? `url:${requested.url}` : "";
}

/** One `SimliClient.prepare()`, for what waits on parts of it. */
class AheadRun {
    /** The renderer and the shared tables are downloaded. */
    readonly tablesHere: Promise<TrinityWebGPURuntime>;
    /** All of it is done, and this device can run Animate. */
    readonly finished: Promise<void>;
    downloaded!: (runtime: TrinityWebGPURuntime) => void;
    finish!: () => void;
    fail!: (reason: unknown) => void;

    constructor(readonly opts: PrepareOptions) {
        let failTables!: (reason: unknown) => void;
        this.tablesHere = new Promise((resolve, reject) => {
            this.downloaded = resolve;
            failTables = reject;
        });
        this.finished = new Promise((resolve, reject) => {
            this.finish = resolve;
            this.fail = (reason) => {
                failTables(reason);
                reject(reason);
            };
        });
        this.tablesHere.catch(() => undefined);
        this.finished.catch(() => undefined);
    }
}

/**
 * Namespace-wide singleton holding the WebGPU benchmark verdict, compiled WASM
 * execution graph (`TrinityEngine`), shared tables, and package cache across
 * `SimliClient` sessions. Survives `client.stop()` and avatar swaps until
 * `SimliClient.destroy_renderer()` is explicitly called.
 */
export class SharedAnimateRenderer {
    private runtime: TrinityWebGPURuntime | null = null;
    private runtimeLoaderKey: string | null = null;
    private pkgCache: PackageCacheLike | null = null;
    private engine: TrinityEngineLike | null = null;
    private canvas: HTMLCanvasElement | null = null;
    private ownsCanvas = false;

    private mountedOverVideo: HTMLVideoElement | null = null;
    private previousVideoDisplay: string | null = null;
    private previousCanvasVisibility: string | null = null;

    private videoStream: MediaStream | null = null;
    private attachedStreamVideo: HTMLVideoElement | null = null;
    private compositeCanvas: HTMLCanvasElement | null = null;
    private compositeRafId: number | null = null;
    private compositeBgSpec: string | null = null;
    private compositeBgImage: HTMLImageElement | null = null;
    private compositeBgImageUrl: string | null = null;
    private viewport: AnimateViewport = "fixed";
    private viewportTarget: HTMLElement | null = null;
    private viewportBudget: ViewportBudget | null = null;
    private viewportSize: ViewportSize | null = null;
    private viewportFraming: { zoom: number; cx?: number; cy?: number } | null = null;
    private viewportObserver: ResizeObserver | null = null;
    private viewportContained = false;
    private bgResizeObserver: ResizeObserver | null = null;
    private bgLastVariant: string | null = null;
    private bgActiveContext: {
        bg: string | null | undefined;
        faceId: string | null;
        bucketBase?: string;
        signedUrls?: Record<string, string>;
        tokenBackgroundUrl?: string;
        useVideoElement?: boolean;
        targetEl: HTMLElement;
    } | null = null;

    private preparePromise: Promise<WebGPUProbeSummary | null> | null = null;
    private prepared = false;
    private loadedWasmKey = "";
    private probeSummary: WebGPUProbeSummary | null = null;
    private cachedFallbackReason: string | null = null;
    private loadedFaceId: string | null = null;
    private lastAvatarInfo: AvatarLoadInfo | null = null;
    private presented = false;
    /** The avatar's frames have been timed on this engine. */
    private framesTimed = false;
    /** prepare() timed this device's frames, within the limit. */
    private warmedUp = false;
    /** `prepareAhead()`: not called, at work, or done. */
    private ahead: "none" | "running" | "done" = "none";
    /** The `prepareAhead()` that `preloadAvatar()` goes by: its options, and how far it is. */
    private aheadRun: AheadRun | null = null;
    private readonly downloads = new AvatarDownloads();
    /** The avatar last asked for ahead of a session. */
    private wantedFace: string | null = null;
    /** That avatar on its way to the GPU. */
    private preloading: { faceId: string; work: Promise<AvatarLoadInfo> } | null = null;
    /** A session has the engine, from its avatar's load to its end. */
    private inUse = false;
    /** Changes with destroy(), for what was going on then to notice. */
    private generation = 0;

    private activeDeviceLostListener: ((reason: string) => void) | null = null;
    private activeLogHandler: ((level: "info" | "warn" | "error", line: string) => void) | null = null;

    get isPrepared(): boolean {
        return this.prepared && this.engine !== null;
    }

    /**
     * Why a session can't start on Animate yet, for want of `SimliClient.prepare()`; null if
     * it can. Loading the renderer takes seconds, which a call isn't to wait for.
     */
    get notPreparedReason(): string | null {
        if (this.ahead === "done") return null;
        return this.ahead === "running"
            ? "Animate is not prepared: SimliClient.prepare() has not finished"
            : "Animate is not prepared: SimliClient.prepare() was not called";
    }

    get loadedFace(): string | null {
        return this.loadedFaceId;
    }

    get probeResult(): WebGPUProbeSummary | null {
        return this.probeSummary;
    }

    get fallbackReason(): string | null {
        return this.cachedFallbackReason;
    }

    get activeProfileId(): string | null {
        return this.engine?.activeProfile?.id ?? null;
    }

    get isPresented(): boolean {
        return this.presented;
    }

    get currentEngine(): TrinityEngineLike | null {
        return this.engine;
    }

    get currentRuntime(): TrinityWebGPURuntime | null {
        return this.runtime;
    }

    setActiveSessionHooks(
        onDeviceLost: ((reason: string) => void) | null,
        onLog?: ((level: "info" | "warn" | "error", line: string) => void) | null,
    ): void {
        this.activeDeviceLostListener = onDeviceLost;
        this.activeLogHandler = onLog ?? null;
        this.inUse = onDeviceLost !== null;
    }

    getStats(): WebGPUEngineStats | null {
        if (!this.engine?.stats) return null;
        const st = this.engine.stats();
        const sz = this.engine.size;
        return {
            fps: st.fps,
            lastFrameMs: st.lastFrameMs,
            prepMs: st.prepMs,
            gaussians: st.gaussians,
            width: sz?.width,
            height: sz?.height,
            profileId: this.engine.activeProfile?.id ?? null,
            signatureEnforced: this.engine.signatureEnforced,
        };
    }

    private async loadRuntime(opts: PrepareOptions): Promise<TrinityWebGPURuntime> {
        const builtIn = assertRenderer(DEFAULT_ANIMATE_RUNTIME_URL, DEFAULT_ANIMATE_RUNTIME_INTEGRITY);
        const requested = requestedRenderer(opts);
        let renderer = requested && isJsBundleUrl(requested.url) ? requested : builtIn;
        if (opts.runtimeUrl && !opts.loadRuntime) {
            try {
                renderer = assertRenderer(opts.runtimeUrl);
            } catch {
                throw new AnimateFallbackError(
                    `Untrusted WebGPU runtime URL "${opts.runtimeUrl}": runtime must load exclusively from ${ASSETS_ORIGIN}/sdk/<sha256>`,
                );
            }
        }
        const key = opts.loadRuntime ? "custom" : renderer.url;
        if (this.runtime && this.runtimeLoaderKey === key) {
            return this.runtime;
        }
        try {
            const mod: TrinityWebGPURuntime = opts.loadRuntime
                ? await opts.loadRuntime()
                : await importVerifiedRuntime(renderer);
            this.runtime = mod;
            this.runtimeLoaderKey = key;
            return mod;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new AnimateFallbackError(`WebGPU runtime load failed: ${msg}`);
        }
    }

    private parkCanvasOffscreen(canvas: HTMLCanvasElement, doc: Document | null): void {
        canvas.setAttribute("data-simli-presented", "false");
        canvas.className = "";
        canvas.style.position = "fixed";
        canvas.style.left = "-9999px";
        canvas.style.top = "-9999px";
        canvas.style.width = "1px";
        canvas.style.height = "1px";
        canvas.style.opacity = "0";
        canvas.style.pointerEvents = "none";
        canvas.style.visibility = "";
        canvas.style.backgroundImage = "";
        const host = doc?.body ?? doc?.documentElement ?? null;
        if (host && typeof host.appendChild === "function") {
            host.appendChild(canvas);
        }
    }

    private clearParkedCanvasStyles(canvas: HTMLCanvasElement): void {
        canvas.style.position = "";
        canvas.style.left = "";
        canvas.style.top = "";
        canvas.style.opacity = "";
        canvas.style.pointerEvents = "";
    }

    private ensureCanvas(opts: PrepareOptions, ownerDoc?: Document | null): HTMLCanvasElement {
        if (this.canvas) return this.canvas;
        if (opts.canvas) {
            this.canvas = opts.canvas;
            this.ownsCanvas = false;
            this.previousCanvasVisibility = opts.canvas.style.visibility;
            return opts.canvas;
        }
        const doc = ownerDoc ?? (typeof document !== "undefined" ? document : null);
        if (!doc) {
            throw new AnimateFallbackError("No DOM document or canvas available for WebGPU rendering");
        }
        const canvas = doc.createElement("canvas");
        canvas.setAttribute("data-simli-animate", "true");
        // Park in document.body so Odin/WebGPU's `#canvas-id` selector and swapchain
        // always resolve during SimliClient.prepare() and useVideoElement: true mode.
        this.parkCanvasOffscreen(canvas, doc);
        this.canvas = canvas;
        this.ownsCanvas = true;
        return canvas;
    }

    /** `SimliClient.prepare()`: all that doesn't need the avatar, ahead of any session. */
    async prepareAhead(opts: PrepareOptions, logger?: Logger): Promise<WebGPUProbeSummary | null> {
        const generation = this.generation;
        if (this.ahead === "none") this.ahead = "running";
        const run = (this.aheadRun ??= new AheadRun(opts));
        let done = false;
        try {
            const probe = await this.prepare(opts, logger, null, true);
            done = true;
            run.finish();
            return probe;
        } catch (err) {
            run.fail(err);
            if (this.aheadRun === run) this.aheadRun = null;
            throw err;
        } finally {
            // One that succeeded before still counts
            if (this.generation === generation && (done || this.ahead === "running")) {
                this.ahead = done ? "done" : "none";
            }
        }
    }

    /**
     * Bench WebGPU and prepare the shared WebGPU execution graph + shared tables.
     * Reuses the already-prepped engine unless an explicit OTA `wasmUrl` differs.
     * `warmUp` also compiles the shaders and times frames. A session that changes to the
     * renderer its token names does without: its avatar's load compiles them as fast.
     */
    async prepare(
        opts: PrepareOptions = {},
        logger?: Logger,
        ownerDoc?: Document | null,
        warmUp = false,
    ): Promise<WebGPUProbeSummary | null> {
        if (this.cachedFallbackReason !== null) {
            throw new AnimateFallbackError(this.cachedFallbackReason, this.probeSummary);
        }

        const requestedWasmKey = resolveWasmKey(opts);
        if (this.prepared && this.engine) {
            // If a token specifies an explicit OTA wasmUrl that differs from what is
            // loaded, rebuild just the engine (keeping the cached probe verdict).
            if (requestedWasmKey && this.loadedWasmKey && requestedWasmKey !== this.loadedWasmKey) {
                logger?.info(`[animate/webgpu] Switching WASM (${this.loadedWasmKey} -> ${requestedWasmKey})`);
                this.teardownEngineOnly();
            } else {
                return this.probeSummary;
            }
        }

        if (this.preparePromise) {
            return this.preparePromise;
        }

        const generation = this.generation;
        const work = (async (): Promise<WebGPUProbeSummary | null> => {
            if (
                !opts.loadRuntime &&
                (typeof navigator === "undefined" || !("gpu" in navigator) || !(navigator as unknown as { gpu?: unknown }).gpu)
            ) {
                const err = new AnimateFallbackError("WebGPU is not supported in this browser");
                this.cachedFallbackReason = err.message;
                throw err;
            }

            const runtime = await this.loadRuntime(opts);

            // Alongside the benchmark: on most connections, this is what takes longest
            const sharedUrl = opts.sharedBundleUrl ?? preferredBundleUrl(runtime.SHARED_BUNDLE_URL);
            const stopTables = new AbortController();
            const tablesHere = sharedBundle(sharedUrl, stopTables.signal);
            tablesHere.catch(() => undefined);

            // 1. Bench (once per renderer lifetime unless explicitly disabled)
            let verdict = this.probeSummary;
            if (verdict === null && opts.probe !== false) {
                const baseProbe = typeof opts.probe === "object" ? opts.probe : {};
                const probeOpts: WebGPUProbeOptions = {
                    ...baseProbe,
                    ...(opts.maxResolution && !baseProbe.maxResolution ? { maxResolution: opts.maxResolution } : {}),
                    ...(opts.minResolution && baseProbe.minResolution === undefined ? { minResolution: opts.minResolution } : {}),
                    ...(opts.frameBudgetMs !== undefined && baseProbe.frameBudgetMs === undefined ? { frameBudgetMs: opts.frameBudgetMs } : {}),
                };
                // The renderer's own cutoff is higher, but its estimate runs low: some GPUs take
                // twice as long, so one that's over at the smallest size already is too slow.
                probeOpts.maxFrameMs ??= probeOpts.frameBudgetMs ?? DEFAULT_MAX_ESTIMATED_FRAME_MS;
                // Alongside the benchmark, and not waited for: only telemetry uses it
                const gpuFeatures = readGpuFeatures();
                try {
                    verdict = { ...await runtime.probeDevice(probeOpts), rendererHash: rendererHash(opts) };
                } catch (err) {
                    stopTables.abort();
                    throw err;
                }
                this.probeSummary = verdict;
                const adapter = verdict.adapter;
                if (adapter) void gpuFeatures.then((features) => features && addGpuFeatures(adapter, features));
                if (verdict.transport === "webrtc" || verdict.resolution === null) {
                    stopTables.abort();
                    const reason = verdict.reason || "Device fell below WebGPU performance gate";
                    this.cachedFallbackReason = reason;
                    throw new AnimateFallbackError(reason, verdict);
                }
            }

            // 2. Prepare WebGPU execution graph & shared tables
            const startedAt = performance.now();
            try {
                const canvas = this.ensureCanvas(opts, ownerDoc);
                // Strip any developer-supplied WASM override fields at runtime; WASM must
                // always load exclusively from `https://assets.simli.ai` (either server OTA
                // `token.wasm_url` validated to assets.simli.ai or the runtime's pinned release).
                const rawEng = (opts.engineOptions ?? {}) as Record<string, unknown>;
                const userEng = { ...rawEng } as Partial<WebGPUEngineOptions>;
                delete (userEng as Record<string, unknown>).wasmUrl;
                delete (userEng as Record<string, unknown>).wasmIntegrity;
                delete (userEng as Record<string, unknown>).wasmVersion;
                delete (userEng as Record<string, unknown>).assetsOrigin;
                delete (userEng as Record<string, unknown>).decodeWasmUrl;
                delete (userEng as Record<string, unknown>).cdnBase;
                delete (userEng as Record<string, unknown>).rendererVersion;

                const requested = requestedRenderer(opts);
                const useDefaultBundle = !requested && !opts.loadRuntime;
                const effectiveWasmUrl = requested?.url ?? (useDefaultBundle ? DEFAULT_ANIMATE_RUNTIME_URL : undefined);
                // The engine takes one hash. Where there are two, they're found here to be the same file's.
                const effectiveWasmIntegrity = requested?.integrity.at(-1) ?? (useDefaultBundle ? DEFAULT_ANIMATE_RUNTIME_INTEGRITY : undefined);
                if (requested && requested.integrity.length > 1 && !isJsBundleUrl(requested.url)) await fetchVerified(requested);
                const resolvedWasmVersion = effectiveWasmUrl ? undefined : runtime.LATEST_PINNED_WASM_VERSION;

                const engineOpts: WebGPUEngineOptions = {
                    canvas,
                    probe: verdict ?? undefined,
                    ...(effectiveWasmUrl ? { wasmUrl: effectiveWasmUrl } : {}),
                    ...(effectiveWasmIntegrity ? { wasmIntegrity: effectiveWasmIntegrity } : {}),
                    ...(resolvedWasmVersion ? { wasmVersion: resolvedWasmVersion } : {}),
                    ...(userEng.decodeWorker === undefined ? { decodeWorker: false } : {}),
                    // Always the next frame ready behind the one the GPU is drawing. The runtime
                    // decides on it once, as a call starts, and a phone that slows down later
                    // then misses every other refresh: 20 fps, at 33 ms a frame.
                    ...(userEng.inflight === undefined ? { inflight: 2 as const } : {}),
                    ...userEng,
                    onLog: (level, line) => {
                        if (level === "error") logger?.error(`[animate/webgpu] ${line}`);
                        else if (level === "warn") logger?.warn(`[animate/webgpu] ${line}`);
                        else logger?.debug(`[animate/webgpu] ${line}`);
                        userEng.onLog?.(level, line);
                        this.activeLogHandler?.(level, line);
                    },
                    onDeviceLost: (reason) => {
                        logger?.error(`[animate/webgpu] GPU device lost: ${reason}`);
                        userEng.onDeviceLost?.(reason);
                        this.activeDeviceLostListener?.(reason);
                    },
                };

                const engine = await runtime.TrinityEngine.create(engineOpts);
                if (this.generation !== generation) {
                    engine.destroy();
                    throw new AnimateFallbackError("Renderer destroyed while it was being prepared");
                }
                this.engine = engine;
                this.beginViewport(verdict, opts);
                const { tables, downloaded } = await tablesHere;
                let downloadedAt = 0;
                const onDownloaded = () => {
                    if (downloadedAt || this.generation !== generation) return;
                    downloadedAt = performance.now();
                    // The connection is free for an avatar
                    this.aheadRun?.downloaded(runtime);
                };
                void downloaded?.then(onDownloaded);
                // As it arrives, for a renderer that unpacks it meanwhile
                const asIs = typeof tables === "string" || runtime.TrinityEngine.streamsShared;
                try {
                    await engine.loadShared(asIs ? tables : await tables.arrayBuffer());
                } catch (err) {
                    if (this.generation === generation) await forgetBundle(sharedUrl);
                    throw err;
                }
                onDownloaded();
                logger?.info(
                    `[animate/webgpu] Renderer and shared tables here in ${ms(downloadedAt - startedAt)}, loaded in ${ms(performance.now() - downloadedAt)}`,
                );

                // 3. The shaders, and what a frame really takes
                if (warmUp) {
                    await this.warmUpEngine(engine, opts, logger);
                    verdict = this.probeSummary;
                }

                if (runtime.PackageCache) {
                    this.pkgCache = new runtime.PackageCache({
                        fetch: {
                            bucketBase: opts.bucketBase,
                        },
                    });
                }

                let effectiveWasmKey = requestedWasmKey;
                if (!effectiveWasmKey && effectiveWasmUrl) {
                    effectiveWasmKey = `url:${effectiveWasmUrl}`;
                } else if (!effectiveWasmKey && resolvedWasmVersion) {
                    const pinnedUrl = runtime.resolvePinnedWasmRelease?.(resolvedWasmVersion)?.url;
                    effectiveWasmKey = pinnedUrl ? `url:${pinnedUrl}` : `ver:${resolvedWasmVersion}`;
                }
                this.loadedWasmKey = effectiveWasmKey;
                // Another one than the benchmark's, if the call's token named a newer
                if (this.probeSummary) verdict = this.probeSummary = { ...this.probeSummary, rendererHash: rendererHash(opts) };
                this.prepared = true;
                return verdict;
            } catch (err) {
                stopTables.abort();
                const reason = err instanceof Error ? err.message : String(err);
                // Destroyed meanwhile: what comes next starts afresh
                if (this.generation !== generation) throw new AnimateFallbackError(reason);
                this.teardownEngineOnly();
                this.cachedFallbackReason = reason;
                if (err instanceof AnimateFallbackError) throw err;
                throw new AnimateFallbackError(reason, this.probeSummary);
            }
        })();

        this.preparePromise = work;
        try {
            return await work;
        } finally {
            if (this.preparePromise === work) this.preparePromise = null;
        }
    }

    /**
     * Has the engine draw a made-up avatar off-screen: that compiles the shaders, which takes
     * some GPUs seconds, and shows what frames take before any call depends on it. A time that
     * the benchmark makes hard to believe is taken again a little later, to the same limit.
     */
    private async warmUpEngine(engine: TrinityEngineLike, opts: PrepareOptions, logger?: Logger): Promise<void> {
        const limit = opts.maxMeasuredFrameMs ?? DEFAULT_MAX_MEASURED_FRAME_MS;
        const limitMs = limit > 0 ? limit : Infinity;
        let info = await engine.warmUp?.({ limitMs });
        if (!info) return;
        logger?.info(
            `[animate/webgpu] Shaders compiled in ${ms(info.compileMs)}, after ${ms(info.buildMs)} of setting up. A frame takes ${info.frameMs.toFixed(1)} ms`,
        );
        const estimate = benchmarkFrameMs(this.probeSummary);
        if (info.frameMs > limitMs && estimate !== null && info.frameMs > estimate * RETIME_RATIO) {
            logger?.info(`[animate/webgpu] The benchmark said ${estimate.toFixed(1)} ms: timing it again in ${ms(RETIME_DELAY_MS)}`);
            await new Promise((resolve) => setTimeout(resolve, RETIME_DELAY_MS));
            if (this.engine !== engine) throw new AnimateFallbackError("Renderer destroyed while it was being prepared");
            info = (await engine.warmUp?.({ limitMs })) ?? info;
            logger?.info(`[animate/webgpu] A frame now takes ${info.frameMs.toFixed(1)} ms`);
        }
        if (this.probeSummary) this.probeSummary = { ...this.probeSummary, measuredFrameMs: info.frameMs };
        this.warmedUp = limit > 0;
        if (limit > 0 && info.frameMs > limit) throw this.tooSlow(info.frameMs, limit);
    }

    /** After a call that this GPU couldn't keep up with: the page's next ones go without Animate. */
    ruleOutAfterCall(fps: number, logger?: Logger): void {
        const reason = `The last call ran at ${fps.toFixed(0)} fps on this GPU, under the 20 fps performance gate`;
        logger?.info(`[animate/webgpu] ${reason}. The next ones use server-rendered video`);
        this.ruleOut(reason);
        this.teardownEngineOnly();
    }

    /** Rules Animate out on this device. */
    private tooSlow(frameMs: number, limit: number): AnimateFallbackError {
        return this.ruleOut(`The avatar's frames take ${frameMs.toFixed(0)} ms on this GPU, over the ${limit} ms performance gate`);
    }

    private ruleOut(reason: string): AnimateFallbackError {
        if (this.probeSummary) this.probeSummary = { ...this.probeSummary, transport: "webrtc", reason };
        this.cachedFallbackReason = reason;
        return new AnimateFallbackError(reason, this.probeSummary);
    }

    /**
     * `SimliClient.preloadAvatar()`: gets an avatar ready ahead of a session, first its files
     * and then, once the renderer is ready, on the GPU, where its frames are timed. The last
     * one asked for is the one that counts, and a session that is running isn't disturbed.
     */
    preloadAvatar(faceId: string, loadOpts: LoadAvatarOptions = {}, logger?: Logger): AvatarPreload {
        const face = faceId.trim();
        const run = this.aheadRun;
        if (!face || !run || this.cachedFallbackReason !== null) {
            const refused = Promise.reject(new AnimateFallbackError(
                face ? this.cachedFallbackReason ?? this.notPreparedReason ?? "Animate is not prepared" : "preloadAvatar() requires a faceId",
                this.probeSummary,
            ));
            refused.catch(() => undefined);
            return { downloaded: refused, loaded: refused };
        }
        this.wantedFace = face;
        const wanted = () => this.wantedFace === face && this.aheadRun === run;
        const files = (async () => {
            const runtime = await run.tablesHere;
            if (!wanted()) throw new AnimateFallbackError("Another avatar was asked for");
            return this.downloads.start(face, runtime, { bucketBase: run.opts.bucketBase, ...loadOpts });
        })();
        const loaded = (async () => {
            await files;
            await run.finished;
            if (!wanted() || this.inUse) return false;
            if (this.loadedFaceId === face) return true;
            if (this.preloading?.faceId !== face) {
                const preloading = { faceId: face, work: this.loadAvatarFiles(face, run.opts, {}, logger, false, true) };
                this.preloading = preloading;
                const over = () => {
                    if (this.preloading === preloading) this.preloading = null;
                };
                preloading.work.then(over, over);
            }
            await this.preloading!.work;
            return true;
        })();
        const downloaded = files.then(() => undefined);
        downloaded.catch(() => undefined);
        loaded.catch(() => undefined);
        return { downloaded, loaded };
    }

    /**
     * Load avatar package files into the shared WebGPU renderer.
     * Reuses the already-loaded face unless `force` is true or `faceId` changed.
     */
    async loadAvatar(
        faceId: string,
        opts: AnimateOptions,
        loadOpts: LoadAvatarOptions = {},
        logger?: Logger,
        ownerDoc?: Document | null,
        starting = false,
    ): Promise<AvatarLoadInfo> {
        const targetFace = faceId.trim();
        if (!targetFace) {
            throw new AnimateFallbackError("Animate mode requires a faceId for local WebGPU rendering");
        }
        this.inUse = true;
        // The connection is this session's
        this.downloads.stopOthers(targetFace);
        // Already on its way to the GPU. If that fails, it's this session's to find out why
        if (this.preloading?.faceId === targetFace) await this.preloading.work.catch(() => undefined);

        await this.prepare(opts, logger, ownerDoc);
        return this.loadAvatarFiles(targetFace, opts, loadOpts, logger, starting);
    }

    private async loadAvatarFiles(
        targetFace: string,
        opts: AnimateOptions,
        loadOpts: LoadAvatarOptions = {},
        logger?: Logger,
        starting = false,
        preload = false,
    ): Promise<AvatarLoadInfo> {
        if (!this.engine || !this.runtime) {
            throw new AnimateFallbackError("Shared WebGPU renderer is not ready");
        }

        if (this.loadedFaceId === targetFace && this.lastAvatarInfo && !loadOpts.force) {
            const info = this.lastAvatarInfo;
            // If it couldn't be when it was loaded
            await this.checkFrameTime(opts, logger, starting, preload);
            return info;
        }

        const signedUrls = loadOpts.signedUrls ?? opts.signedUrls;
        try {
            const startedAt = performance.now();
            // Fetched ahead; if that fails, with this session's own links
            const ahead = loadOpts.force ? null : await this.downloads.get(targetFace, loadOpts.onProgress)?.catch(() => null);
            const pkg = ahead ?? (!signedUrls && this.pkgCache
                ? await this.pkgCache.get(targetFace, loadOpts.onProgress)
                : await this.runtime.fetchPackage(targetFace, {
                    bucketBase: opts.bucketBase,
                    signedUrls,
                    onProgress: loadOpts.onProgress,
                }));
            const downloadedAt = performance.now();
            const info = await this.engine.loadPackage(pkg);
            this.loadedFaceId = targetFace;
            this.lastAvatarInfo = info;
            const loadedAt = performance.now();
            await this.checkFrameTime(opts, logger, starting, preload);
            logger?.info(
                `[animate/webgpu] Avatar here in ${ms(downloadedAt - startedAt)}, loaded in ${ms(loadedAt - downloadedAt)}, timed in ${ms(performance.now() - loadedAt)}`,
            );
            return info;
        } catch (err) {
            if (err instanceof AnimateFallbackError) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            // Only a public avatar loads without links
            const refused = !signedUrls && /HTTP 40[13]\b/.test(msg);
            throw new AnimateFallbackError(refused ? `package_urls missing for this avatar (${msg})` : msg, this.probeSummary);
        }
    }

    /**
     * Times the avatar's own frames, once per engine, and gives up on Animate if they take
     * too long. A smaller picture would hardly help: on phones, a frame's cost doesn't follow
     * its size much. `starting` is for the session this avatar is for, before it runs.
     */
    private async checkFrameTime(opts: AnimateOptions, logger?: Logger, starting = false, preload = false): Promise<void> {
        const engine = this.engine;
        const limit = (opts.maxMeasuredFrameMs ?? DEFAULT_MAX_MEASURED_FRAME_MS) * (this.warmedUp ? AVATAR_LEEWAY : 1);
        // A running session's own frames aren't to be interfered with
        const session = starting ? this.activeDeviceLostListener : null;
        // Nor is a session to wait for what was started ahead of it: it does its own
        const inSession = () =>
            this.engine !== engine || this.activeDeviceLostListener !== session || (preload && this.inUse);
        if (!engine || this.framesTimed || !(limit > 0) || inSession()) return;
        this.framesTimed = true;
        const frameMs = await timeAvatarFrames(engine, inSession, opts.engineOptions?.maxFps, this.warmedUp);
        if (this.engine !== engine) return;
        if (frameMs === null) {
            this.framesTimed = false;
            return;
        }
        if (this.probeSummary) this.probeSummary = { ...this.probeSummary, measuredFrameMs: frameMs };
        logger?.debug(`[animate/webgpu] The avatar's frames take ${frameMs.toFixed(1)} ms`);
        if (frameMs <= limit || inSession()) return;

        this.teardownEngineOnly();
        throw this.tooSlow(frameMs, limit);
    }

    /** What a new engine renders at, and may. */
    private beginViewport(probe: WebGPUProbeSummary | null, opts: PrepareOptions): void {
        const engineOptions = opts.engineOptions ?? {};
        const budget = viewportBudget(probe, engineOptions, opts.frameBudgetMs);
        this.viewportBudget = budget;
        this.viewportSize = { ...budget.base, upscale: budget.upscale };
        this.viewportFraming = engineOptions.framing ?? probe?.framing ?? { zoom: 1 };
    }

    /** The camera's zoom and pan. False if the engine has none. */
    setFraming(zoom: number, cx: number, cy: number): boolean {
        if (!this.engine?.setFraming) return false;
        this.engine.setFraming(zoom, cx, cy);
        this.viewportFraming = null;
        return true;
    }

    /** Render for this viewport and element. Null is the element on screen. */
    trackViewport(viewport: AnimateViewport = "fixed", target: HTMLElement | null = null): void {
        const wasAuto = this.viewport === "auto";
        this.untrackViewport();
        this.viewport = viewport;
        this.viewportTarget = target ?? this.bgActiveContext?.targetEl ?? null;
        this.applyViewport();
        if (wasAuto !== (viewport === "auto")) this.refreshBackground();
        if (viewport !== "auto" || !this.viewportTarget || this.viewportTarget !== this.canvas) return;
        this.fitPicture();
        if (typeof ResizeObserver === "undefined") return;
        // Called before the new size is painted
        this.viewportObserver = new ResizeObserver(() => this.fitPicture());
        try {
            this.viewportObserver.observe(this.viewportTarget);
        } catch {
            // ignore in synthetic DOM environments
        }
    }

    private untrackViewport(): void {
        this.viewportObserver?.disconnect();
        this.viewportObserver = null;
        this.viewportTarget = null;
        this.fitPicture();
    }

    /**
     * Shows an "auto" picture by its height, whatever the element's shape: a narrower
     * element crops its sides (cover), and a wider one shows all of it (contain), where
     * covering it would zoom in. A fit the app chose itself is left alone.
     */
    private fitPicture(): void {
        const canvas = this.canvas;
        if (!canvas) return;
        const picture = this.viewportSize;
        const wider =
            this.viewportTarget === canvas &&
            this.viewport === "auto" &&
            picture !== null &&
            canvas.clientWidth * picture.height > canvas.clientHeight * picture.width * 1.01;
        if (wider && canvas.style.objectFit === "cover") {
            this.viewportContained = true;
            canvas.style.objectFit = "contain";
        } else if (!wider && this.viewportContained) {
            this.viewportContained = false;
            canvas.style.objectFit = "cover";
        }
    }

    private applyViewport(): void {
        const engine = this.engine;
        const budget = this.viewportBudget;
        if (!engine?.setSize || !budget || !this.viewportSize) return;
        const next =
            this.viewport === "fixed"
                ? { ...budget.base, upscale: budget.upscale }
                : this.viewport === "auto"
                    ? wideViewport(budget)
                    : this.viewport.width > 0 && this.viewport.height > 0
                        ? fitViewport(this.viewport, budget)
                        : null;
        if (!next || !viewportDiffers(this.viewportSize, next)) return;
        this.viewportSize = next;
        // Left to itself, the engine zooms onto the face at small widths, whatever the
        // height. A framing that has been set, the camera's included, it keeps.
        const framing = this.viewportFraming;
        if (framing) engine.setFraming?.(framing.zoom, framing.cx, framing.cy);
        this.viewportFraming = null;
        engine.setSize(next.width, next.height);
        if (budget.upscale) engine.setUpscale?.(next.upscale?.width ?? 0, next.upscale?.height ?? 0);
    }

    /**
     * The shape to choose the avatar's own background for. It has one for wide, square
     * and tall elements, each a different picture. An "auto" viewport keeps to the wide
     * one and crops it along with the avatar, as changing it would show.
     */
    backgroundAspect(el: HTMLElement | null | undefined): number {
        return this.viewport === "auto" ? WIDE_ASPECT : measureElementAspect(el);
    }

    private disconnectBgResizeObserver(): void {
        if (this.bgResizeObserver) {
            try {
                this.bgResizeObserver.disconnect();
            } catch {
                // ignore
            }
            this.bgResizeObserver = null;
        }
        this.bgLastVariant = null;
        this.bgActiveContext = null;
    }

    private observeBackgroundAspect(targetEl: HTMLElement): void {
        if (this.bgResizeObserver) {
            try {
                this.bgResizeObserver.disconnect();
            } catch {
                // ignore
            }
            this.bgResizeObserver = null;
        }
        if (typeof ResizeObserver === "undefined") return;
        const ro = new ResizeObserver(() => this.refreshBackground());
        try {
            ro.observe(targetEl);
            this.bgResizeObserver = ro;
        } catch {
            // ignore in synthetic DOM environments
        }
    }

    /** Changes the avatar's own background if another suits the element's shape better now. */
    private refreshBackground(): void {
        const ctx = this.bgActiveContext;
        if (!ctx || !this.canvas) return;
        const aspect = this.backgroundAspect(ctx.targetEl);
        const variant = backgroundVariantForAspect(aspect);
        if (variant === this.bgLastVariant) return;
        this.bgLastVariant = variant;
        this.updateCompositeBackground(
            ctx.bg,
            ctx.faceId,
            aspect,
            ctx.bucketBase,
            ctx.signedUrls,
            ctx.tokenBackgroundUrl,
        );
        if (!ctx.useVideoElement) {
            applyCanvasBackground(
                this.canvas,
                ctx.bg,
                ctx.faceId,
                aspect,
                ctx.bucketBase,
                ctx.signedUrls,
                ctx.tokenBackgroundUrl,
            );
        }
    }

    private updateCompositeBackground(
        bg: string | null | undefined,
        faceId: string | null,
        aspectRatio: number,
        bucketBase?: string,
        signedUrls?: Record<string, string>,
        tokenBackgroundUrl?: string,
    ): void {
        const resolved = resolveBackgroundSpec(bg, faceId, aspectRatio, bucketBase, signedUrls, tokenBackgroundUrl);
        this.compositeBgSpec = resolved;
        if (resolved && isImageUrlLike(resolved)) {
            if (this.compositeBgImageUrl !== resolved) {
                this.compositeBgImageUrl = resolved;
                this.compositeBgImage = null;
                if (typeof Image !== "undefined") {
                    const img = new Image();
                    img.crossOrigin = "anonymous";
                    img.onload = () => {
                        if (this.compositeBgImageUrl === resolved) {
                            this.compositeBgImage = img;
                        }
                    };
                    img.src = resolved;
                }
            }
        } else {
            this.compositeBgImageUrl = null;
            this.compositeBgImage = null;
        }
    }

    private drawCompositeFrame(wgpuCanvas: HTMLCanvasElement, comp: HTMLCanvasElement, ctx: CanvasRenderingContext2D): void {
        const srcW = wgpuCanvas.width || 1280;
        const srcH = wgpuCanvas.height || 720;
        const targetAspect = measureElementAspect(this.attachedStreamVideo ?? this.canvas);
        const srcAspect = srcW / srcH;
        // Center-crop the WebGPU render to match the <video> display aspect ratio
        let cropW = srcW;
        let cropH = srcH;
        if (targetAspect < srcAspect - 0.01) {
            cropW = Math.max(2, Math.round(srcH * targetAspect) & ~1);
        } else if (targetAspect > srcAspect + 0.01 && this.viewport === "auto") {
            // By its height, with the background alone at the sides
            cropW = Math.round(srcH * targetAspect) & ~1;
        } else if (targetAspect > srcAspect + 0.01) {
            cropH = Math.max(2, Math.round(srcW / targetAspect) & ~1);
        }
        const sx = (srcW - cropW) / 2;
        const sy = (srcH - cropH) / 2;
        if (comp.width !== cropW || comp.height !== cropH) {
            comp.width = cropW;
            comp.height = cropH;
        }
        ctx.clearRect(0, 0, cropW, cropH);
        const spec = this.compositeBgSpec;
        if (this.compositeBgImage && this.compositeBgImage.naturalWidth > 0 && this.compositeBgImage.naturalHeight > 0) {
            const img = this.compositeBgImage;
            const scale = Math.max(cropW / img.naturalWidth, cropH / img.naturalHeight);
            const dw = img.naturalWidth * scale;
            const dh = img.naturalHeight * scale;
            ctx.drawImage(img, (cropW - dw) / 2, (cropH - dh) / 2, dw, dh);
        } else if (spec && !isImageUrlLike(spec)) {
            ctx.fillStyle = spec;
            ctx.fillRect(0, 0, cropW, cropH);
        } else {
            ctx.fillStyle = "#121212";
            ctx.fillRect(0, 0, cropW, cropH);
        }
        try {
            if (sx < 0) ctx.drawImage(wgpuCanvas, 0, 0, srcW, srcH, -sx, 0, srcW, srcH);
            else ctx.drawImage(wgpuCanvas, sx, sy, cropW, cropH, 0, 0, cropW, cropH);
        } catch {
            // ignore transient frame read errors
        }
    }

    /**
     * Bind the shared WebGPU canvas to the caller's `videoElement`:
     * - Default (`useVideoElement: false`): inserts the managed `<canvas>` in place
     *   over `videoElement` (zero frame-copy overhead) and hides `videoElement`.
     * - Opt-out (`useVideoElement: true`): leaves `videoElement` untouched in the DOM
     *   and streams an opaque composited canvas into `videoElement.srcObject`.
     * - Explicit `opts.canvas`: leaves `videoElement` untouched and renders directly.
     */
    attachToVideo(videoElement: HTMLVideoElement, opts: AnimateOptions): void {
        const canvas = this.canvas;
        if (!canvas) return;
        const bgSpec = opts.background !== undefined ? opts.background : opts.backgroundUrl;
        const faceId = this.loadedFaceId ?? opts.faceId ?? null;

        // Power-user explicit canvas: apply background & center-crop without touching videoElement
        if (!this.ownsCanvas) {
            const displayAspect = this.backgroundAspect(canvas);
            canvas.style.objectFit = canvas.style.objectFit || "cover";
            canvas.style.objectPosition = canvas.style.objectPosition || "center";
            this.bgLastVariant = backgroundVariantForAspect(displayAspect);
            this.bgActiveContext = {
                bg: bgSpec,
                faceId,
                bucketBase: opts.bucketBase,
                signedUrls: opts.signedUrls,
                tokenBackgroundUrl: opts.tokenBackgroundUrl,
                useVideoElement: false,
                targetEl: canvas,
            };
            applyCanvasBackground(
                canvas,
                bgSpec,
                faceId,
                displayAspect,
                opts.bucketBase,
                opts.signedUrls,
                opts.tokenBackgroundUrl,
            );
            this.observeBackgroundAspect(canvas);
            if (!this.presented) {
                canvas.style.visibility = "hidden";
                canvas.setAttribute("data-simli-presented", "false");
            }
            return;
        }

        // Opt-out: enforce keeping <video> untouched and pipe composited WebGPU via captureStream()
        // once the Animate WebSocket connects (`present()`).
        if (opts.useVideoElement) {
            this.restoreOverriddenVideo();
            const displayAspect = this.backgroundAspect(videoElement);
            this.bgLastVariant = backgroundVariantForAspect(displayAspect);
            this.bgActiveContext = {
                bg: bgSpec,
                faceId,
                bucketBase: opts.bucketBase,
                signedUrls: opts.signedUrls,
                tokenBackgroundUrl: opts.tokenBackgroundUrl,
                useVideoElement: true,
                targetEl: videoElement,
            };
            this.updateCompositeBackground(
                bgSpec,
                faceId,
                displayAspect,
                opts.bucketBase,
                opts.signedUrls,
                opts.tokenBackgroundUrl,
            );
            this.observeBackgroundAspect(videoElement);
            const cap = (canvas as unknown as { captureStream?: (fps?: number) => MediaStream }).captureStream;
            if (typeof cap !== "function") {
                throw new AnimateFallbackError("canvas.captureStream() is not supported in this browser (required for useVideoElement: true)");
            }
            videoElement.style.objectFit = videoElement.style.objectFit || "cover";
            videoElement.style.objectPosition = videoElement.style.objectPosition || "center";
            return;
        }

        // Default: zero-copy <canvas> override of videoElement in place, center-cropped
        // to the shortest side (`object-fit: cover; object-position: center`) with pure-CSS
        // background compositing matched to the visible canvas aspect ratio.
        this.detachVideoStream();
        if (this.mountedOverVideo && this.mountedOverVideo !== videoElement) {
            this.restoreOverriddenVideo();
        }
        const displayAspect = this.backgroundAspect(videoElement);
        this.clearParkedCanvasStyles(canvas);
        if (videoElement.className) canvas.className = videoElement.className;
        canvas.style.width = videoElement.style.width || "100%";
        canvas.style.height = videoElement.style.height || "100%";
        canvas.style.objectFit = videoElement.style.objectFit || "cover";
        canvas.style.objectPosition = videoElement.style.objectPosition || "center";

        if (this.mountedOverVideo !== videoElement) {
            const parent = videoElement.parentElement;
            if (!parent) {
                throw new AnimateFallbackError(
                    "videoElement has no parentElement to mount WebGPU canvas; attach videoElement to the DOM or set animate.useVideoElement: true",
                );
            }
            parent.insertBefore(canvas, videoElement.nextSibling);
            this.mountedOverVideo = videoElement;
            this.previousVideoDisplay = videoElement.style.display;
        }

        const effectiveAspect = this.backgroundAspect(canvas) || displayAspect;
        this.bgLastVariant = backgroundVariantForAspect(effectiveAspect);
        this.bgActiveContext = {
            bg: bgSpec,
            faceId,
            bucketBase: opts.bucketBase,
            signedUrls: opts.signedUrls,
            tokenBackgroundUrl: opts.tokenBackgroundUrl,
            useVideoElement: false,
            targetEl: canvas,
        };
        applyCanvasBackground(
            canvas,
            bgSpec,
            faceId,
            effectiveAspect,
            opts.bucketBase,
            opts.signedUrls,
            opts.tokenBackgroundUrl,
        );
        this.observeBackgroundAspect(canvas);

        // Always keep the avatar canvas hidden until the Animate WebSocket connects (`present()`).
        if (!this.presented) {
            canvas.style.visibility = "hidden";
            canvas.setAttribute("data-simli-presented", "false");
        }
    }

    /** Update the pure-CSS background behind the premultiplied WebGPU canvas live. */
    setBackground(
        bg: string | null,
        opts?: { faceId?: string; bucketBase?: string; signedUrls?: Record<string, string>; tokenBackgroundUrl?: string },
    ): void {
        if (!this.canvas) return;
        const targetEl = this.bgActiveContext?.targetEl ?? this.attachedStreamVideo ?? this.canvas;
        const aspect = this.backgroundAspect(targetEl);
        const faceId = opts?.faceId ?? this.loadedFaceId;
        this.bgLastVariant = backgroundVariantForAspect(aspect);
        if (this.bgActiveContext) {
            this.bgActiveContext = {
                ...this.bgActiveContext,
                bg,
                faceId,
                bucketBase: opts?.bucketBase ?? this.bgActiveContext.bucketBase,
                signedUrls: opts?.signedUrls ?? this.bgActiveContext.signedUrls,
                tokenBackgroundUrl: opts?.tokenBackgroundUrl ?? this.bgActiveContext.tokenBackgroundUrl,
            };
        }
        this.updateCompositeBackground(
            bg,
            faceId,
            aspect,
            opts?.bucketBase,
            opts?.signedUrls,
            opts?.tokenBackgroundUrl,
        );
        applyCanvasBackground(
            this.canvas,
            bg,
            faceId,
            aspect,
            opts?.bucketBase,
            opts?.signedUrls,
            opts?.tokenBackgroundUrl,
        );
    }

    /** Reveal the WebGPU avatar once the Animate WebSocket is connected. */
    present(videoElement: HTMLVideoElement, opts: AnimateOptions): void {
        const canvas = this.canvas;
        if (opts.useVideoElement && this.ownsCanvas) {
            if (!canvas) return;
            this.restoreOverriddenVideo();
            const bgSpec = opts.background !== undefined ? opts.background : opts.backgroundUrl;
            this.updateCompositeBackground(
                bgSpec,
                this.loadedFaceId ?? opts.faceId ?? null,
                this.backgroundAspect(videoElement),
                opts.bucketBase,
                opts.signedUrls,
                opts.tokenBackgroundUrl,
            );
            if (this.attachedStreamVideo === videoElement && this.videoStream) {
                this.presented = true;
                return;
            }
            this.detachVideoStream();
            videoElement.style.objectFit = videoElement.style.objectFit || "cover";
            videoElement.style.objectPosition = videoElement.style.objectPosition || "center";

            // Composite background + premultiplied WebGPU canvas onto a 2D canvas so
            // captureStream() produces a clean opaque video stream without alpha corruption.
            const doc = videoElement.ownerDocument ?? (typeof document !== "undefined" ? document : null);
            const comp = doc ? doc.createElement("canvas") : null;
            const ctx = comp && typeof comp.getContext === "function" ? comp.getContext("2d") : null;
            let streamSource: HTMLCanvasElement = canvas;
            if (comp && ctx && typeof (comp as unknown as { captureStream?: unknown }).captureStream === "function") {
                this.compositeCanvas = comp;
                this.drawCompositeFrame(canvas, comp, ctx);
                const tick = () => {
                    if (this.compositeCanvas !== comp) return;
                    this.drawCompositeFrame(canvas, comp, ctx);
                    if (typeof requestAnimationFrame === "function") {
                        this.compositeRafId = requestAnimationFrame(tick);
                    }
                };
                if (typeof requestAnimationFrame === "function") {
                    this.compositeRafId = requestAnimationFrame(tick);
                }
                streamSource = comp;
            }

            const cap = (streamSource as unknown as { captureStream?: (fps?: number) => MediaStream }).captureStream;
            if (typeof cap !== "function") {
                throw new AnimateFallbackError("canvas.captureStream() is not supported in this browser (required for useVideoElement: true)");
            }
            const stream = cap.call(streamSource, 25);
            this.videoStream = stream;
            this.attachedStreamVideo = videoElement;
            (videoElement as unknown as { srcObject: MediaStream | null }).srcObject = stream;
            (videoElement as unknown as { play?: () => Promise<void> }).play?.().catch(() => {});
            this.presented = true;
            return;
        }
        if (canvas) {
            canvas.style.visibility = this.previousCanvasVisibility || "visible";
            canvas.setAttribute("data-simli-presented", "true");
        }
        if (this.ownsCanvas && this.mountedOverVideo === videoElement) {
            videoElement.style.display = "none";
        }
        this.presented = true;
    }

    /** Hide the WebGPU avatar and restore `videoElement` when the WebSocket disconnects. */
    unpresent(opts: AnimateOptions): void {
        this.untrackViewport();
        this.disconnectBgResizeObserver();
        if (opts.useVideoElement) {
            this.detachVideoStream();
            this.presented = false;
            return;
        }
        if (this.canvas) {
            this.canvas.style.visibility = "hidden";
            this.canvas.style.backgroundImage = "";
            this.canvas.setAttribute("data-simli-presented", "false");
        }
        if (this.mountedOverVideo && this.previousVideoDisplay !== null) {
            this.mountedOverVideo.style.display = this.previousVideoDisplay;
        }
        this.presented = false;
    }

    /** Detach captureStream from `<video>` if active. */
    detachVideoStream(): void {
        if (this.compositeRafId !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(this.compositeRafId);
        }
        this.compositeRafId = null;
        this.compositeCanvas = null;
        if (this.videoStream) {
            try {
                this.videoStream.getTracks?.().forEach((t) => t.stop());
            } catch {
                // ignore
            }
            if (
                this.attachedStreamVideo &&
                (this.attachedStreamVideo as unknown as { srcObject?: unknown }).srcObject === this.videoStream
            ) {
                (this.attachedStreamVideo as unknown as { srcObject: MediaStream | null }).srcObject = null;
            }
            this.videoStream = null;
            this.attachedStreamVideo = null;
        }
    }

    /** Remove managed override `<canvas>` from caller layout and restore `videoElement.style.display`. */
    restoreOverriddenVideo(removeCompletely = false): void {
        const prevVideo = this.mountedOverVideo;
        if (prevVideo) {
            if (this.previousVideoDisplay !== null) {
                prevVideo.style.display = this.previousVideoDisplay;
            }
            this.mountedOverVideo = null;
            this.previousVideoDisplay = null;
        }
        if (this.ownsCanvas && this.canvas) {
            if (removeCompletely || !this.engine) {
                try {
                    this.canvas.remove();
                } catch {
                    // detached already
                }
            } else {
                // Keep engine's canvas parked offscreen so shared renderer remains reusable
                this.parkCanvasOffscreen(
                    this.canvas,
                    prevVideo?.ownerDocument ?? (typeof document !== "undefined" ? document : null),
                );
            }
        }
        this.presented = false;
    }

    /** Restore video element before WebRTC failover without discarding the probe cache. */
    prepareForWebRTCFailover(): void {
        this.inUse = false;
        this.untrackViewport();
        this.detachVideoStream();
        this.restoreOverriddenVideo();
    }

    private teardownEngineOnly(): void {
        this.prepared = false;
        this.framesTimed = false;
        this.loadedFaceId = null;
        this.lastAvatarInfo = null;
        this.pkgCache = null;
        this.loadedWasmKey = "";
        this.viewportBudget = null;
        this.viewportSize = null;
        this.viewportFraming = null;
        const eng = this.engine;
        this.engine = null;
        if (eng) {
            try {
                eng.destroy();
            } catch {
                // already destroyed
            }
        }
    }

    /**
     * Completely destroy the namespace-wide WebGPU renderer, free all GPU
     * resources, restore any overridden `videoElement`, and clear cached state.
     */
    destroy(): void {
        this.generation++;
        this.ahead = "none";
        this.aheadRun = null;
        this.downloads.clear();
        this.wantedFace = null;
        this.preloading = null;
        this.inUse = false;
        this.warmedUp = false;
        this.disconnectBgResizeObserver();
        this.untrackViewport();
        this.detachVideoStream();
        this.teardownEngineOnly();
        this.restoreOverriddenVideo(true);
        if (!this.ownsCanvas && this.canvas && this.previousCanvasVisibility !== null) {
            this.canvas.style.visibility = this.previousCanvasVisibility;
        }
        this.canvas = null;
        this.ownsCanvas = false;
        this.previousCanvasVisibility = null;
        this.probeSummary = null;
        this.cachedFallbackReason = null;
        this.runtime = null;
        this.runtimeLoaderKey = null;
        this.preparePromise = null;
        this.activeDeviceLostListener = null;
        this.activeLogHandler = null;
    }
}

/** Module-level shared renderer used by `SimliClient.prepare()`, `SimliClient.destroy_renderer()`, and `AnimateTransport`. */
export const sharedAnimateRenderer = new SharedAnimateRenderer();

/**
 * Signaling adapter presenting LiveSession (Simli Animate WebSocket) through
 * the same BaseSignaling surface used by LivekitTransport and P2PTransport.
 */
class AnimateSignalingAdapter implements BaseSignaling {
    logger: Logger;
    private getLive: () => LiveSessionLike | null;
    private setFraming: (zoom: number, cx: number, cy: number) => boolean;
    private onWarning: (message: string) => void;

    constructor(
        logger: Logger,
        getLive: () => LiveSessionLike | null,
        setFraming: (zoom: number, cx: number, cy: number) => boolean,
        onWarning: (message: string) => void,
    ) {
        this.logger = logger;
        this.getLive = getLive;
        this.setFraming = setFraming;
        this.onWarning = onWarning;
    }

    async connect(connected: () => void): Promise<void> {
        connected();
    }

    disconnect(): void {
        this.getLive()?.stop();
    }

    sendSignal(data: ClientSignals): void {
        const live = this.getLive();
        if (data === "SKIP") {
            live?.interrupt();
            return;
        }
        if (data === "DONE") {
            live?.stop();
            return;
        }
        if (data.startsWith("BG_") || data.startsWith("FG_")) {
            const msg = `Animate (WebGPU) mode does not apply server-side ${data.slice(0, 2)} asset IDs; style the container behind/over the canvas instead.`;
            this.logger.warn(msg);
            this.onWarning(msg);
        }
    }

    sendAudioData(audioData: Uint8Array): void {
        const live = this.getLive();
        if (!live) {
            throw new Error("Animate LiveSession is not connected");
        }
        live.pushAudio(audioData);
    }

    sendAudioDataImmediate(audioData: Uint8Array): void {
        const live = this.getLive();
        if (!live) {
            throw new Error("Animate LiveSession is not connected");
        }
        live.playImmediate(audioData);
    }

    sendCamera(values: number[], _lerpSeconds: number | null): void {
        const posY = values[0] ?? 0;
        const posX = values[1] ?? 0;
        const zoom = values[3] ?? 1;
        const cx = 0.5 - posX * 0.5;
        const cy = 0.5 - posY * 0.5;
        if (!this.setFraming(zoom, cx, cy)) {
            this.onWarning("Animate WebGPU engine does not support setCamera framing");
            return;
        }
        const has3d = (values[2] ?? 0) !== 0 || values.slice(4).some((v) => v !== 0);
        if (has3d) {
            this.onWarning("Animate WebGPU mode applies zoom/pan framing; 3D rotation and orbit offsets require WebRTC mode.");
        }
    }
}

/**
 * Per-session WebGPU Animate transport. Borrows `sharedAnimateRenderer` for GPU
 * execution and owns only the per-session WebSocket (`LiveSession`) and the
 * `MediaStream` attached to `audioElementAnchor.srcObject`.
 */
export class AnimateTransport implements BaseTransport {
    videoElementAnchor: HTMLVideoElement;
    audioElementAnchor: HTMLAudioElement;
    signalingConnection: BaseSignaling;
    session_token: string;
    events: EventMap = new Map();
    logger: Logger;

    private readonly simliBaseWSURL: string;
    private readonly renderer: SharedAnimateRenderer;
    private options: AnimateOptions;
    private failSignal: (message: string) => void;

    private live: LiveSessionLike | null = null;
    private audioCtx: AudioContext | null = null;
    private ownsAudioCtx = false;
    private audioStream: MediaStream | null = null;
    private directAudioGain: GainNode | null = null;
    private audioControlCleanup: (() => void) | null = null;

    private started = false;
    private disconnected = false;
    private liveStatsLine = "";
    private liveStarvedTotal = 0;
    private liveRowsTotal: number | null = null;
    private speedTimer: ReturnType<typeof setInterval> | null = null;
    /** Too few for too long in this call; null if not. */
    private tooSlowFps: number | null = null;
    private liveDroppedTotal = 0;
    private lastSampledStarved = 0;
    private lastSampledDropped = 0;
    private readonly fpsReader = new FpsReader();

    constructor(
        simliBaseWSURL: string,
        session_token: string,
        videoElementAnchor: HTMLVideoElement,
        audioElementAnchor: HTMLAudioElement,
        logger: Logger,
        failSignal: (message: string) => void,
        options: AnimateOptions,
        renderer: SharedAnimateRenderer = sharedAnimateRenderer,
    ) {
        this.simliBaseWSURL = simliBaseWSURL;
        this.session_token = session_token;
        this.videoElementAnchor = videoElementAnchor;
        this.audioElementAnchor = audioElementAnchor;
        this.logger = logger;
        this.failSignal = failSignal;
        this.options = { ...options };
        this.renderer = renderer;
        this.signalingConnection = new AnimateSignalingAdapter(
            logger,
            () => this.live,
            (zoom, cx, cy) => this.renderer.setFraming(zoom, cx, cy),
            (msg) => this.emit("warning", msg),
        );
    }

    get probeResult(): WebGPUProbeSummary | null {
        return this.renderer.probeResult;
    }

    get activeProfileId(): string | null {
        return this.renderer.activeProfileId;
    }

    /** Watches whether the GPU keeps up with the call, for the calls after this one. */
    private watchSpeed(): void {
        if (this.options.maxMeasuredFrameMs === 0) return;
        const watch = new SlowCallWatch(performance.now());
        this.speedTimer = setInterval(() => {
            const stats = this.renderer.getStats();
            if (!stats) return;
            const hidden = typeof document !== "undefined" && document.hidden === true;
            const fps = watch.add({ fps: stats.fps, frameMs: stats.lastFrameMs, rows: this.liveRowsTotal, hidden }, performance.now());
            if (fps === null) return;
            this.tooSlowFps = fps;
            this.stopWatchingSpeed();
        }, 1000);
        (this.speedTimer as { unref?: () => void }).unref?.();
    }

    private stopWatchingSpeed(): void {
        if (this.speedTimer !== null) clearInterval(this.speedTimer);
        this.speedTimer = null;
    }

    /** Capture one zero-PII runtime sample for the sustained benchmark collector. */
    consumeSustainedSample(): SustainedPerfSample | null {
        if (!this.started || this.disconnected) return null;
        const st = this.renderer.getStats();
        if (!st) return null;
        const starvedDelta = Math.max(0, this.liveStarvedTotal - this.lastSampledStarved);
        const droppedDelta = Math.max(0, this.liveDroppedTotal - this.lastSampledDropped);
        this.lastSampledStarved = this.liveStarvedTotal;
        this.lastSampledDropped = this.liveDroppedTotal;
        const pageHidden = typeof document !== "undefined" ? Boolean(document.hidden) : false;
        if (pageHidden) this.fpsReader.paused(st.fps);
        return {
            fps: pageHidden ? null : this.fpsReader.read(st.fps),
            frameMs: st.lastFrameMs,
            prepMs: st.prepMs,
            width: st.width,
            height: st.height,
            starvedFrames: starvedDelta,
            droppedFrames: droppedDelta,
            pageHidden,
        };
    }

    get liveStats(): string {
        return this.liveStatsLine;
    }

    endTurn(): void {
        this.live?.endTurn?.();
    }

    async resumeAudio(): Promise<void> {
        await this.audioCtx?.resume?.();
        await this.live?.resumeAudio?.();
    }

    setViewport(viewport: AnimateViewport): void {
        this.options.viewport = viewport;
        this.renderer.trackViewport(viewport);
    }

    setBackground(bg: string | null): void {
        this.options.background = bg;
        this.renderer.setBackground(bg, {
            faceId: this.options.faceId,
            bucketBase: this.options.bucketBase,
            signedUrls: this.options.signedUrls,
            tokenBackgroundUrl: this.options.tokenBackgroundUrl,
        });
    }

    public on<K extends keyof SimliClientEvents>(
        event: K,
        callback: SimliClientEvents[K],
    ): void {
        if (!this.events.has(event)) {
            this.events.set(event, new Set());
        }
        this.events.get(event)?.add(callback as EventCallback);
        this.logger.debug("Registered Callback for Event: " + event);
    }

    public off<K extends keyof SimliClientEvents>(
        event: K,
        callback: SimliClientEvents[K],
    ): void {
        if (!this.events.has(event)) {
            throw "Event Not Regsitered";
        }
        this.events.get(event)?.delete(callback as EventCallback);
    }

    emit<K extends keyof SimliClientEvents>(
        event: K,
        ...args: Parameters<SimliClientEvents[K]>
    ): void {
        this.logger.debug("Event: " + event);
        this.events.get(event)?.forEach((callback) => {
            callback(...args);
        });
    }

    /**
     * Prepare the shared WebGPU renderer (if not already prepped), attach its
     * output to `videoElementAnchor`, and load the avatar files in the background.
     */
    async loadAvatar(faceId?: string, loadOpts?: LoadAvatarOptions, starting = false): Promise<AvatarLoadInfo> {
        const targetFace = (faceId ?? this.options.faceId)?.trim() ?? "";
        if (!targetFace) {
            throw new AnimateFallbackError("Animate mode requires a faceId for local WebGPU rendering");
        }
        this.options.faceId = targetFace;
        const ownerDoc = this.videoElementAnchor?.ownerDocument ?? null;

        await this.renderer.prepare(this.options, this.logger, ownerDoc);
        if (this.disconnected) {
            throw new AnimateFallbackError("AnimateTransport disconnected during prepare");
        }
        // Before the avatar, so that it's built once
        this.renderer.trackViewport(this.options.viewport, this.options.canvas ?? this.videoElementAnchor);
        const info = await this.renderer.loadAvatar(targetFace, this.options, loadOpts, this.logger, ownerDoc, starting);
        if (this.disconnected) {
            throw new AnimateFallbackError("AnimateTransport disconnected during loadAvatar");
        }
        this.renderer.attachToVideo(this.videoElementAnchor, this.options);
        this.renderer.trackViewport(this.options.viewport);
        return info;
    }

    /**
     * Route LiveSession audio through a MediaStreamAudioDestinationNode attached
     * to `audioElementAnchor.srcObject` (matching WebRTC `<audio>` behavior).
     */
    private setupAudioMediaStream(): { audioContext?: AudioContext; audioDestination?: AudioNode } {
        const userCtx = this.options.liveOptions?.audioContext;
        const userDest = this.options.liveOptions?.audioDestination;
        if (userDest) {
            return { audioContext: userCtx, audioDestination: userDest };
        }
        const AC =
            (globalThis as unknown as { AudioContext?: new (o?: AudioContextOptions) => AudioContext }).AudioContext ??
            (globalThis as unknown as { webkitAudioContext?: new (o?: AudioContextOptions) => AudioContext }).webkitAudioContext;
        if (!userCtx && !AC) {
            return {};
        }
        const ctx = userCtx ?? new AC!({ sampleRate: 48000 });
        this.audioCtx = ctx;
        this.ownsAudioCtx = !userCtx;

        // When the caller supplies their own AudioContext (or explicitly opts out
        // with `useAudioMediaStream: false`), route directly into `ctx.destination`
        // through a GainNode synced to `<audio>` volume/muted/play/pause controls.
        // When nothing is supplied, preserve default MediaStream -> `<audio>` behavior.
        const useDirectWebAudio =
            this.options.useAudioMediaStream === false ||
            (Boolean(userCtx) && this.options.useAudioMediaStream !== true);

        if (useDirectWebAudio) {
            if (typeof ctx.createGain === "function" && ctx.destination) {
                const gain = ctx.createGain();
                const el = this.audioElementAnchor as unknown as {
                    muted?: boolean;
                    volume?: number;
                    paused?: boolean;
                    addEventListener?: (t: string, cb: () => void) => void;
                    removeEventListener?: (t: string, cb: () => void) => void;
                } | null;
                let elementPaused = false;
                const syncGain = () => {
                    if (!el) return;
                    const vol = typeof el.volume === "number" ? el.volume : 1;
                    gain.gain.value = el.muted || elementPaused ? 0 : vol;
                };
                const onPause = () => {
                    elementPaused = true;
                    syncGain();
                };
                const onPlay = () => {
                    elementPaused = false;
                    syncGain();
                };
                syncGain();
                if (el?.addEventListener) {
                    el.addEventListener("volumechange", syncGain);
                    el.addEventListener("pause", onPause);
                    el.addEventListener("play", onPlay);
                    this.audioControlCleanup = () => {
                        el.removeEventListener?.("volumechange", syncGain);
                        el.removeEventListener?.("pause", onPause);
                        el.removeEventListener?.("play", onPlay);
                    };
                }
                gain.connect(ctx.destination);
                this.directAudioGain = gain;
                return { audioContext: ctx, audioDestination: gain };
            }
            return { audioContext: ctx };
        }

        if (this.audioElementAnchor && typeof ctx.createMediaStreamDestination === "function") {
            const dest = ctx.createMediaStreamDestination();
            this.audioStream = dest.stream;
            (this.audioElementAnchor as unknown as { srcObject: MediaStream | null }).srcObject = dest.stream;
            (this.audioElementAnchor as unknown as { play?: () => Promise<void> }).play?.().catch(() => {});
            return { audioContext: ctx, audioDestination: dest };
        }
        return { audioContext: ctx };
    }

    private teardownAudioMediaStream(): void {
        if (this.audioControlCleanup) {
            try {
                this.audioControlCleanup();
            } catch {
                // ignore
            }
            this.audioControlCleanup = null;
        }
        if (this.directAudioGain) {
            try {
                this.directAudioGain.disconnect();
            } catch {
                // ignore
            }
            this.directAudioGain = null;
        }
        if (this.audioStream) {
            try {
                this.audioStream.getTracks?.().forEach((t) => t.stop());
            } catch {
                // ignore
            }
            if (
                this.audioElementAnchor &&
                (this.audioElementAnchor as unknown as { srcObject?: unknown }).srcObject === this.audioStream
            ) {
                (this.audioElementAnchor as unknown as { srcObject: MediaStream | null }).srcObject = null;
            }
            this.audioStream = null;
        }
        if (this.ownsAudioCtx && this.audioCtx) {
            this.audioCtx.close?.().catch(() => {});
        }
        this.audioCtx = null;
        this.ownsAudioCtx = false;
    }

    async connect(): Promise<void> {
        this.disconnected = false;
        const faceId = this.options.faceId?.trim();
        if (!faceId) {
            throw new AnimateFallbackError("Animate mode requires a faceId for local WebGPU rendering");
        }
        if (!this.session_token && !this.options.tokenProvider) {
            throw new AnimateFallbackError("Animate mode requires a session_token or animate.tokenProvider");
        }

        this.renderer.setActiveSessionHooks((reason) => {
            if (!this.started) {
                this.failSignal(`WebGPU device lost: ${reason}`);
            } else if (!this.disconnected) {
                this.emit("error", `ERROR: WEBGPU_DEVICE_LOST (${reason})`);
                this.disconnect();
            }
        });

        try {
            await this.loadAvatar(faceId, undefined, true);
            const engine = this.renderer.currentEngine;
            const runtime = this.renderer.currentRuntime;
            if (this.disconnected || !engine || !runtime) return;

            const styleId = this.options.styleId ?? this.options.liveOptions?.styleId;
            let initialTokenUsed = false;
            const tokenProvider = async (fId: string, sId: string | undefined): Promise<string> => {
                if (this.session_token && !initialTokenUsed) {
                    initialTokenUsed = true;
                    return normalizeAnimateUrl(this.simliBaseWSURL, this.session_token);
                }
                if (this.options.tokenProvider) {
                    const raw = await this.options.tokenProvider(fId, sId);
                    return normalizeAnimateUrl(this.simliBaseWSURL, raw);
                }
                throw new Error("Session token already consumed; provide animate.tokenProvider for reconnects");
            };

            const audioRouting = this.setupAudioMediaStream();
            const protocolVersion = this.options.protocolVersion ?? this.options.liveOptions?.protocolVersion;
            const live: LiveSessionLike = protocolVersion === 2
                ? new AnimateV2Session({
                    engine,
                    runtime,
                    faceId,
                    styleId,
                    tokenProvider,
                    audioContext: (audioRouting.audioContext ?? this.options.liveOptions?.audioContext) as any,
                    audioDestination: audioRouting.audioDestination ?? this.options.liveOptions?.audioDestination,
                    webSocket: this.options.liveOptions?.webSocket,
                    interpolate: this.options.liveOptions?.interpolate,
                    avOffsetMs: this.options.liveOptions?.avOffsetMs,
                    startLeadMs: this.options.liveOptions?.startLeadMs,
                    crossfadeFrames: this.options.liveOptions?.crossfadeFrames,
                    chunkMs: this.options.liveOptions?.chunkMs,
                    onLog: (line) => this.logger.debug(`[animate-v2] ${line}`),
                })
                : new runtime.LiveSession({
                    engine,
                    faceId,
                    styleId,
                    tokenProvider,
                    ...this.options.liveOptions,
                    ...audioRouting,
                    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
                    onLog: (line) => this.logger.debug(`[animate] ${line}`),
                });
            this.live = live;

            // Preload the active background image while waiting for the first server pose
            // so revealing the canvas never flashes a blank/grey background.
            const bgSpec = this.options.background !== undefined ? this.options.background : this.options.backgroundUrl;
            const bgAspect = this.renderer.backgroundAspect(this.videoElementAnchor);
            const resolvedBg = resolveBackgroundSpec(
                bgSpec,
                faceId,
                bgAspect,
                this.options.bucketBase,
                this.options.signedUrls,
                this.options.tokenBackgroundUrl,
            );
            const bgReady = preloadImageUrl(resolvedBg);

            let resolveFirstFrame!: () => void;
            let rejectFirstFrame!: (err: Error) => void;
            const firstFramePromise = new Promise<void>((res, rej) => {
                resolveFirstFrame = res;
                rejectFirstFrame = rej;
            });
            let firstFrameSettled = false;
            const settleFirstFrame = () => {
                if (firstFrameSettled) return;
                firstFrameSettled = true;
                resolveFirstFrame();
            };
            const failFirstFrame = (msg: string) => {
                if (firstFrameSettled) return;
                firstFrameSettled = true;
                rejectFirstFrame(new AnimateFallbackError(msg, this.renderer.probeResult));
            };

            live.on("firstFrame", () => {
                settleFirstFrame();
            });
            live.on("speaking", (on: boolean) => {
                this.emit(on ? "speaking" : "silent");
            });
            live.on("stats", (st: {
                rowsPerSec: number;
                queue: number;
                primeTarget: number;
                served: number;
                starved: number;
                droppedOpening: number;
                caughtUp: number;
                capped: number;
                onsetMs: number;
                protocolVersion?: number;
                speechFrames?: number;
                idleFrames?: number;
                bufferedAudioMs?: number;
            }) => {
                if (Number.isFinite(st.served)) this.liveRowsTotal = st.served;
                if (typeof st.starved === "number" && Number.isFinite(st.starved) && st.starved >= this.liveStarvedTotal) {
                    this.liveStarvedTotal = st.starved;
                }
                const droppedNow = (typeof st.caughtUp === "number" && Number.isFinite(st.caughtUp) ? st.caughtUp : 0)
                    + (typeof st.capped === "number" && Number.isFinite(st.capped) ? st.capped : 0);
                if (droppedNow >= this.liveDroppedTotal) {
                    this.liveDroppedTotal = droppedNow;
                }
                if (st.protocolVersion === 2) {
                    this.liveStatsLine = `v2 · ${st.rowsPerSec.toFixed(1)} rows/s · speech ${st.speechFrames ?? 0} idle ${st.idleFrames ?? 0} · timeline ${st.queue} · buf ${st.bufferedAudioMs ?? 0} ms`;
                } else {
                    this.liveStatsLine = `v1 · ${st.rowsPerSec.toFixed(1)} rows/s · queue ${st.queue}/${st.primeTarget} · served ${st.served} starved ${st.starved} · dropped ${st.droppedOpening} caught up ${st.caughtUp} capped ${st.capped} · onset ${st.onsetMs.toFixed(0)} ms`;
                }
            });
            live.on("error", (err: Error) => {
                const msg = err instanceof Error ? err.message : String(err);
                if (!this.started) {
                    failFirstFrame(msg);
                    this.failSignal(msg);
                } else if (!this.disconnected) {
                    this.emit("error", msg);
                }
            });
            live.on("ended", ({ reason, fallback }: { reason: string; fallback: boolean }) => {
                if (this.disconnected) {
                    failFirstFrame("AnimateTransport disconnected before first frame");
                    return;
                }
                if (!this.started) {
                    const msg = fallback
                        ? `Animate session fell back before first frame (${reason})`
                        : `Animate session ended before first frame (${reason})`;
                    failFirstFrame(msg);
                    if (fallback) this.failSignal(msg);
                    return;
                }
                if (this.started) {
                    this.emit("stop");
                }
            });

            await live.start();
            if (this.disconnected) {
                this.disconnect();
                return;
            }

            // Keep the canvas hidden until the first authoritative server pose has been
            // committed and drawn onto the WebGPU swapchain (and background image is ready).
            if (live.emitsFirstFrame) {
                const firstFrameTimeout = setTimeout(() => {
                    failFirstFrame("Timed out waiting for first Animate server pose");
                }, 15_000);
                try {
                    await firstFramePromise;
                } finally {
                    clearTimeout(firstFrameTimeout);
                }
                if (this.disconnected) {
                    this.disconnect();
                    return;
                }
                // Let the WebGPU rAF loop draw & present the committed first server pose
                await waitNextAnimationFrame();
                await waitNextAnimationFrame();
            }
            await bgReady;
            if (this.disconnected) {
                this.disconnect();
                return;
            }

            this.renderer.present(this.videoElementAnchor, this.options);
            this.started = true;
            this.fpsReader.paused(this.renderer.getStats()?.fps ?? 0);
            this.watchSpeed();
            this.emit("start");
        } catch (err) {
            this.disconnect({ restoreVideo: true });
            if (err instanceof AnimateFallbackError) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            throw new AnimateFallbackError(msg, this.renderer.probeResult);
        }
    }

    /**
     * Close this session's WebSocket and audio MediaStream. Leaves the
     * namespace-wide WebGPU renderer alive for the next `SimliClient` session
     * (call `SimliClient.destroy_renderer()` to free GPU resources).
     */
    disconnect(opts?: { restoreVideo?: boolean }): void {
        this.disconnected = true;
        this.started = false;
        this.stopWatchingSpeed();
        this.liveStatsLine = "";
        this.renderer.setActiveSessionHooks(null);

        const live = this.live;
        this.live = null;
        if (live) {
            try {
                live.stop();
            } catch {
                // already stopped
            }
        }

        this.teardownAudioMediaStream();

        try {
            this.renderer.currentEngine?.setLive(false);
        } catch {
            // ignore
        }

        if (opts?.restoreVideo) {
            this.renderer.prepareForWebRTCFailover();
        } else {
            this.renderer.unpresent(this.options);
        }

        if (this.tooSlowFps !== null) {
            this.renderer.ruleOutAfterCall(this.tooSlowFps, this.logger);
            this.tooSlowFps = null;
        }
    }
}
