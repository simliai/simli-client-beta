// Zero-PII WebGPU performance telemetry for building Simli's curated GPU device DB.
//
// Design rules:
//   - Never includes IP address, session_token, session_id, faceId, cookies,
//     Origin/Referer, raw User-Agent, or any persistent device/hardware ID.
//   - Default ON (developer opt-out via `telemetry: false`), automatically
//     disabled when `navigator.globalPrivacyControl === true`. The account's
//     `training_allowed` is about training on its data, and doesn't matter here.
//   - Fire-and-forget cookieless POST to `DEFAULT_TELEMETRY_ENDPOINT`
//     (`https://api.simli.ai`) by default; pass `endpoint: null` or `""` to
//     keep local `onReport` / `onSustainedReport` hooks without network POSTs.

import { benchmarkFrameMs } from "./transports/viewport";
import { Logger } from "./Logger";
import type { ActiveTransport, WebGPUProbeSummary } from "./transports/trinity-types";

export type TelemetryOutcome =
    | "animate"
    | "fallback_probe"
    | "fallback_init"
    | "fallback_runtime"
    | "forced_webrtc";

export type FallbackReasonCode =
    | "no_webgpu"
    | "missing_config"
    | "runtime_load_failed"
    | "not_prepared"
    /** The avatar's files were here, or that's not known, and it still took too long. */
    | "load_timeout"
    /** The avatar's files took too long to arrive. */
    | "download_timeout"
    /** A private avatar without `package_urls`: the API's doing, not the device's. */
    | "links_missing"
    | "budget_exceeded"
    | "device_lost"
    | "init_failed"
    | "other";

export interface PerfTelemetryPayload {
    v: 1;
    sdk: string;
    /** The SHA-256 that names the renderer, and with it the version of its benchmark. Null without one. */
    rendererHash: string | null;
    gpuVendor: string;
    gpuArch: string;
    gpuDevice: string;
    hasF16: boolean | null;
    hasSubgroups: boolean | null;
    maxBufferMB: number | null;
    os: "android" | "ios" | "macos" | "windows" | "linux" | "chromeos" | "unknown";
    browser: "chromium" | "webkit" | "gecko" | "unknown";
    browserMajor: number | null;
    profileId: string | null;
    outcome: TelemetryOutcome;
    activeTransport: ActiveTransport;
    fallbackCode: FallbackReasonCode | null;
    resolution: number | null;
    upscaleTo: number | null;
    probeMs: number | null;
    estimatedFrameMs: number | null;
    measuredFrameMs: number | null;
    deviceLost: boolean;
}

/** Sustained runtime performance snapshot, every 10 s by default (strictly zero-PII, no device/session IDs). */
export interface SustainedPerfSnapshot {
    v: 1;
    sdk: string;
    rendererHash: string | null;
    gpuVendor: string;
    gpuArch: string;
    gpuDevice: string;
    os: "android" | "ios" | "macos" | "windows" | "linux" | "chromeos" | "unknown";
    browser: "chromium" | "webkit" | "gecko" | "unknown";
    browserMajor: number | null;
    profileId: string | null;
    width: number | null;
    height: number | null;
    windowSec: number;
    sampleCount: number;
    /** The minute of the session the window is in, from 1. Several windows share one. */
    elapsedMin: number;
    fpsAvg: number | null;
    fpsMin: number | null;
    frameMsAvg: number | null;
    frameMsP95: number | null;
    frameMsMax: number | null;
    prepMsAvg: number | null;
    prepMsP95: number | null;
    starvedFrames: number;
    droppedFrames: number;
    pageHidden: boolean;
    deviceLost: boolean;
}

export interface SustainedPerfSample {
    fps?: number | null;
    frameMs?: number | null;
    prepMs?: number | null;
    width?: number | null;
    height?: number | null;
    starvedFrames?: number;
    droppedFrames?: number;
    pageHidden?: boolean;
    deviceLost?: boolean;
}

export const DEFAULT_SUSTAINED_INTERVAL_MS = 10_000;
export const DEFAULT_TELEMETRY_ENDPOINT = "https://api.simli.ai";

export interface TelemetryOptions {
    /** Enable anonymous GPU performance telemetry (default `true`). */
    enabled?: boolean;
    /**
     * Ingestion endpoint URL or API base origin (default `"https://api.simli.ai"`).
     * Pass `null` or `""` to disable network POSTs while still invoking
     * `onReport` / `onSustainedReport` callbacks.
     */
    endpoint?: string | null;
    /** Optional hook to inspect or capture every startup telemetry payload. */
    onReport?: (payload: PerfTelemetryPayload) => void;
    /** Optional hook to inspect or capture every sustained performance snapshot. */
    onSustainedReport?: (snapshot: SustainedPerfSnapshot) => void;
    /**
     * Interval between sustained runtime performance snapshots in ms (default `10000` = 10 seconds).
     * Set `0` to disable sustained snapshots while keeping the startup report.
     */
    sustainedIntervalMs?: number;
    /** @internal Override fetch in tests. */
    fetchImpl?: typeof fetch;
}

const KNOWN_VENDORS = ["apple", "arm", "qualcomm", "samsung", "amd", "nvidia", "intel", "google", "microsoft"];

function normalizeToken(raw: string | undefined, maxLen = 32): string {
    if (!raw) return "unknown";
    const cleaned = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    return cleaned ? cleaned.slice(0, maxLen) : "unknown";
}

function normalizeVendor(raw: string | undefined): string {
    const s = normalizeToken(raw, 24);
    for (const v of KNOWN_VENDORS) {
        if (s.includes(v)) return v;
    }
    return s === "unknown" ? "unknown" : "other";
}

function detectCoarseOS(): PerfTelemetryPayload["os"] {
    if (typeof navigator === "undefined") return "unknown";
    const ua = navigator.userAgent || "";
    const plat = (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || "";
    const s = `${plat} ${ua}`.toLowerCase();
    if (/android/.test(s)) return "android";
    if (/iphone|ipad|ipod/.test(s) || (/mac/.test(s) && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1)) return "ios";
    if (/cros|chrome os/.test(s)) return "chromeos";
    if (/mac/.test(s)) return "macos";
    if (/win/.test(s)) return "windows";
    if (/linux/.test(s)) return "linux";
    return "unknown";
}

function detectCoarseBrowser(): { browser: PerfTelemetryPayload["browser"]; major: number | null } {
    if (typeof navigator === "undefined") return { browser: "unknown", major: null };
    const ua = navigator.userAgent || "";
    const ff = ua.match(/Firefox\/(\d+)/i);
    if (ff) return { browser: "gecko", major: Number(ff[1]) || null };
    const cr = ua.match(/(?:Chrome|CriOS|Edg|EdgA|Chromium)\/(\d+)/i);
    if (cr) return { browser: "chromium", major: Number(cr[1]) || null };
    const sf = ua.match(/Version\/(\d+).+Safari/i);
    if (sf) return { browser: "webkit", major: Number(sf[1]) || null };
    if (/AppleWebKit/i.test(ua)) return { browser: "webkit", major: null };
    return { browser: "unknown", major: null };
}

export function classifyFallbackReason(reason: string | undefined): FallbackReasonCode | null {
    if (!reason) return null;
    const r = reason.toLowerCase();
    if (r.includes("package_urls missing")) return "links_missing";
    if (r.includes("not supported") || r.includes("no webgpu") || r.includes("no adapter")) return "no_webgpu";
    if (r.includes("requires animate.") || r.includes("requires a session_token") || r.includes("parentelement")) return "missing_config";
    if (r.includes("runtime load failed")) return "runtime_load_failed";
    if (r.includes("not prepared")) return "not_prepared";
    if (r.includes("too long to download")) return "download_timeout";
    if (r.includes("too long to load")) return "load_timeout";
    if (r.includes("budget") || r.includes("performance gate") || r.includes("below")) return "budget_exceeded";
    if (r.includes("device lost")) return "device_lost";
    if (r.includes("failed") || r.includes("signature") || r.includes("error")) return "init_failed";
    return "other";
}

export function resolveAnalyticsEndpoint(baseOrUrl: string): string {
    const trimmed = baseOrUrl.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    if (trimmed.endsWith("/analytics/performance")) return trimmed;
    return `${trimmed}/analytics/performance`;
}

export function resolveSustainedAnalyticsEndpoint(baseOrUrl: string): string {
    const trimmed = baseOrUrl.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    if (trimmed.endsWith("/analytics/performance/sustained")) return trimmed;
    if (trimmed.endsWith("/analytics/performance")) return `${trimmed}/sustained`;
    return `${trimmed}/analytics/performance/sustained`;
}

function round1(n: number | null | undefined): number | null {
    return typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function finiteNonNeg(vals: readonly (number | null | undefined)[]): number[] {
    const out: number[] = [];
    for (const v of vals) {
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) out.push(v);
    }
    return out;
}

function avgOf(vals: readonly number[]): number | null {
    if (vals.length === 0) return null;
    let sum = 0;
    for (const v of vals) sum += v;
    return round1(sum / vals.length);
}

function percentileOf(vals: readonly number[], p: number): number | null {
    if (vals.length === 0) return null;
    const sorted = [...vals].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
    return round1(sorted[idx]);
}

function clampDim(n: number | null | undefined): number | null {
    if (typeof n !== "number" || !Number.isFinite(n)) return null;
    const r = Math.round(n);
    return r >= 64 && r <= 4096 ? r : null;
}

function unrefTimer(t: ReturnType<typeof setInterval>): void {
    const handle = t as unknown as { unref?: () => void };
    if (typeof handle.unref === "function") handle.unref();
}

const ANALYTICS_TIMEOUT_MS = 5000;
// The most the endpoint takes; it refuses a report with more
const MAX_BUFFER_MB = 1 << 20;
// A call's last, partial window is reported from this length: a shorter one is mostly the start-up
const MIN_PARTIAL_WINDOW_MS = 5000;

function fireAndForgetPost(url: string | null, payload: unknown, fetchImpl?: typeof fetch): void {
    if (!url) return;
    const doFetch = fetchImpl ?? (typeof fetch === "function" ? fetch : null);
    if (!doFetch) return;
    try {
        const init: RequestInit = {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            credentials: "omit",
            referrerPolicy: "no-referrer",
            keepalive: true,
        };
        if (typeof AbortSignal !== "undefined" && typeof (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout === "function") {
            init.signal = (AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout(ANALYTICS_TIMEOUT_MS);
        }
        Promise.resolve(doFetch(url, init)).catch(() => {
            // fire-and-forget: telemetry failures are strictly non-fatal
        });
    } catch {
        // fire-and-forget: synchronous fetch/serialization errors are strictly non-fatal
    }
}

export class PerfTelemetry {
    private readonly enabled: boolean;
    private readonly endpoint: string | null;
    private readonly sustainedEndpoint: string | null;
    private readonly onReport?: (payload: PerfTelemetryPayload) => void;
    private readonly onSustainedReport?: (snapshot: SustainedPerfSnapshot) => void;
    private readonly sustainedIntervalMs: number;
    private readonly fetchImpl?: typeof fetch;
    private readonly logger: Logger;
    private readonly sdkVersion: string;
    private reported = false;

    private sustainedSampleTimer: ReturnType<typeof setInterval> | null = null;
    private sustainedFlushTimer: ReturnType<typeof setInterval> | null = null;
    private sustainedSamples: SustainedPerfSample[] = [];
    private sustainedHidden = false;
    private sustainedProbe: WebGPUProbeSummary | null = null;
    private sustainedProfileId: string | null = null;
    private sustainedWindowStartedAt = 0;
    private sustainedStartedAt = 0;

    constructor(
        option: boolean | TelemetryOptions | undefined,
        logger: Logger,
        sdkVersion = "4.0.0-beta.1",
    ) {
        this.logger = logger;
        this.sdkVersion = sdkVersion;

        const opts: TelemetryOptions = typeof option === "object" && option !== null
            ? option
            : { enabled: option !== false };

        const gpc = typeof navigator !== "undefined" &&
            Boolean((navigator as unknown as { globalPrivacyControl?: boolean }).globalPrivacyControl);

        // Hard off when the developer opts out (telemetry: false) or GPC is set.
        this.enabled = opts.enabled !== false && !gpc;
        const rawEndpoint = opts.endpoint === undefined
            ? DEFAULT_TELEMETRY_ENDPOINT
            : (opts.endpoint ?? "");
        const resolved = rawEndpoint ? resolveAnalyticsEndpoint(rawEndpoint) : "";
        this.endpoint = resolved || null;
        const resolvedSustained = rawEndpoint ? resolveSustainedAnalyticsEndpoint(rawEndpoint) : "";
        this.sustainedEndpoint = resolvedSustained || null;
        this.onReport = opts.onReport;
        this.onSustainedReport = opts.onSustainedReport;
        this.sustainedIntervalMs = opts.sustainedIntervalMs === undefined
            ? DEFAULT_SUSTAINED_INTERVAL_MS
            : Math.max(0, Math.floor(opts.sustainedIntervalMs));
        this.fetchImpl = opts.fetchImpl;
    }

    public get isEnabled(): boolean {
        return this.enabled;
    }

    /** Emit at most one anonymous performance summary per SimliClient session. */
    public report(input: {
        outcome: TelemetryOutcome;
        activeTransport: ActiveTransport;
        probe?: WebGPUProbeSummary | null;
        profileId?: string | null;
        fallbackReason?: string;
        deviceLost?: boolean;
    }): PerfTelemetryPayload | null {
        if (!this.enabled || this.reported) return null;
        this.reported = true;

        const ad = input.probe?.adapter ?? null;
        const { browser, major } = detectCoarseBrowser();
        const payload: PerfTelemetryPayload = {
            v: 1,
            sdk: this.sdkVersion,
            rendererHash: input.probe?.rendererHash ?? null,
            gpuVendor: normalizeVendor(ad?.vendor),
            gpuArch: normalizeToken(ad?.architecture, 24),
            gpuDevice: normalizeToken(ad?.device, 32),
            hasF16: ad?.hasF16 ?? null,
            hasSubgroups: ad?.hasSubgroups ?? null,
            maxBufferMB: ad?.maxBufferSize ? Math.min(MAX_BUFFER_MB, Math.round(ad.maxBufferSize / (1024 * 1024))) : null,
            os: detectCoarseOS(),
            browser,
            browserMajor: major,
            profileId: input.profileId ?? null,
            outcome: input.outcome,
            activeTransport: input.activeTransport,
            fallbackCode: classifyFallbackReason(input.fallbackReason),
            resolution: input.probe?.resolution ?? null,
            upscaleTo: input.probe?.upscaleTo ?? null,
            probeMs: round1(input.probe?.probeMs),
            estimatedFrameMs: round1(benchmarkFrameMs(input.probe)),
            measuredFrameMs: round1(input.probe?.measuredFrameMs),
            deviceLost: Boolean(input.deviceLost),
        };

        this.logger.debug("[telemetry] " + JSON.stringify(payload));
        try {
            this.onReport?.(payload);
        } catch {
            // never break session flow from a telemetry hook
        }

        // Fire-and-forget cookieless POST (defaults to DEFAULT_TELEMETRY_ENDPOINT).
        fireAndForgetPost(this.endpoint, payload, this.fetchImpl);
        return payload;
    }

    /**
     * Begin collecting 1-second runtime render samples and emitting a zero-PII
     * sustained performance snapshot every `sustainedIntervalMs` (default 10s), and
     * one for what's left when the session or the page ends.
     */
    public startSustained(input: {
        probe?: WebGPUProbeSummary | null;
        profileId?: string | null;
        sample: () => SustainedPerfSample | null;
        sampleIntervalMs?: number;
    }): void {
        this.stopSustained();
        if (!this.enabled || this.sustainedIntervalMs <= 0) return;

        this.sustainedProbe = input.probe ?? null;
        this.sustainedProfileId = input.profileId ?? null;
        this.sustainedSamples = [];
        this.sustainedHidden = false;
        this.sustainedStartedAt = this.sustainedWindowStartedAt = Date.now();

        const sampleEvery = Math.max(
            10,
            Math.min(
                input.sampleIntervalMs ?? 1000,
                this.sustainedIntervalMs,
            ),
        );
        // A hidden page draws nothing: its numbers are the last ones from before. So is the
        // first after it's shown again.
        let wasHidden = false;
        const takeSample = () => {
            try {
                const s = input.sample();
                const stale = wasHidden || s?.pageHidden === true;
                wasHidden = s?.pageHidden === true;
                if (stale) this.sustainedHidden = true;
                else if (s) this.sustainedSamples.push(s);
            } catch {
                // never break session flow from a telemetry sample
            }
        };

        this.sustainedSampleTimer = setInterval(takeSample, sampleEvery);
        unrefTimer(this.sustainedSampleTimer);

        this.sustainedFlushTimer = setInterval(() => {
            if (this.sustainedSamples.length === 0) {
                takeSample();
            }
            this.flushSustained();
        }, this.sustainedIntervalMs);
        unrefTimer(this.sustainedFlushTimer);

        // Closing the tab ends a call without a stop()
        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
            window.addEventListener("pagehide", this.flushPartial);
        }
    }

    /** Report the window so far, if it's long enough to say something. */
    private readonly flushPartial = (): void => {
        const length = Date.now() - this.sustainedWindowStartedAt;
        if (length >= Math.min(MIN_PARTIAL_WINDOW_MS, this.sustainedIntervalMs)) this.flushSustained();
    };

    /** Aggregate and emit the current sustained performance window (if samples exist). */
    public flushSustained(opts: { deviceLost?: boolean } = {}): SustainedPerfSnapshot | null {
        if (!this.enabled) return null;
        const samples = this.sustainedSamples;
        const now = Date.now();
        if (samples.length === 0 && !opts.deviceLost) {
            // Nothing to say about a window spent hidden, nor to add to the next
            this.sustainedWindowStartedAt = now;
            this.sustainedHidden = false;
            return null;
        }

        this.sustainedSamples = [];
        const elapsedSec = this.sustainedWindowStartedAt > 0
            ? Math.max(1, Math.min(3600, Math.round((now - this.sustainedWindowStartedAt) / 1000)))
            : Math.max(1, Math.round(this.sustainedIntervalMs / 1000));
        // By the window's middle, as timers don't end one exactly on the minute
        const middle = (this.sustainedWindowStartedAt || now) / 2 + now / 2 - (this.sustainedStartedAt || now);
        const elapsedMin = Math.max(1, Math.min(60, Math.floor(middle / 60_000) + 1));
        this.sustainedWindowStartedAt = now;

        const ad = this.sustainedProbe?.adapter ?? null;
        const { browser, major } = detectCoarseBrowser();

        const fpsVals = finiteNonNeg(samples.map((s) => s.fps));
        const frameVals = finiteNonNeg(samples.map((s) => s.frameMs));
        const prepVals = finiteNonNeg(samples.map((s) => s.prepMs));

        let starved = 0;
        let dropped = 0;
        const pageHidden = this.sustainedHidden;
        this.sustainedHidden = false;
        let deviceLost = Boolean(opts.deviceLost);
        let width: number | null = null;
        let height: number | null = null;

        for (const s of samples) {
            if (typeof s.starvedFrames === "number" && Number.isFinite(s.starvedFrames) && s.starvedFrames > 0) {
                starved += Math.round(s.starvedFrames);
            }
            if (typeof s.droppedFrames === "number" && Number.isFinite(s.droppedFrames) && s.droppedFrames > 0) {
                dropped += Math.round(s.droppedFrames);
            }
            if (s.deviceLost) deviceLost = true;
            const w = clampDim(s.width);
            const h = clampDim(s.height);
            if (w !== null) width = w;
            if (h !== null) height = h;
        }

        const snapshot: SustainedPerfSnapshot = {
            v: 1,
            sdk: this.sdkVersion,
            rendererHash: this.sustainedProbe?.rendererHash ?? null,
            gpuVendor: normalizeVendor(ad?.vendor),
            gpuArch: normalizeToken(ad?.architecture, 24),
            gpuDevice: normalizeToken(ad?.device, 32),
            os: detectCoarseOS(),
            browser,
            browserMajor: major,
            profileId: this.sustainedProfileId,
            width,
            height,
            windowSec: elapsedSec,
            sampleCount: Math.max(1, Math.min(3600, samples.length || 1)),
            elapsedMin,
            fpsAvg: avgOf(fpsVals),
            fpsMin: fpsVals.length > 0 ? round1(Math.min(...fpsVals)) : null,
            frameMsAvg: avgOf(frameVals),
            frameMsP95: percentileOf(frameVals, 0.95),
            frameMsMax: frameVals.length > 0 ? round1(Math.max(...frameVals)) : null,
            prepMsAvg: avgOf(prepVals),
            prepMsP95: percentileOf(prepVals, 0.95),
            starvedFrames: Math.min(100000, starved),
            droppedFrames: Math.min(100000, dropped),
            pageHidden,
            deviceLost,
        };

        this.logger.debug("[telemetry sustained] " + JSON.stringify(snapshot));
        try {
            this.onSustainedReport?.(snapshot);
        } catch {
            // never break session flow from a telemetry hook
        }

        fireAndForgetPost(this.sustainedEndpoint, snapshot, this.fetchImpl);
        return snapshot;
    }

    /** Stop periodic sustained performance sampling, reporting the last, partial window. */
    public stopSustained(): void {
        if (this.sustainedSampleTimer !== null) this.flushPartial();
        if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
            window.removeEventListener("pagehide", this.flushPartial);
        }
        if (this.sustainedSampleTimer !== null) {
            clearInterval(this.sustainedSampleTimer);
            this.sustainedSampleTimer = null;
        }
        if (this.sustainedFlushTimer !== null) {
            clearInterval(this.sustainedFlushTimer);
            this.sustainedFlushTimer = null;
        }
        this.sustainedSamples = [];
        this.sustainedWindowStartedAt = 0;
    }
}
