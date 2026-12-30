import { SimliClientEvents } from './events';
import { BaseTransport, EventCallback, EventMap } from './transports/BaseTransport';
import { LivekitTransport } from './transports/LivekitTransport';
import { P2PTransport } from './transports/P2PTransport';
import {
    AnimateFallbackError,
    AnimateTransport,
    DEFAULT_ASSETS_ORIGIN,
    assertRenderer,
    sharedAnimateRenderer,
} from './transports/AnimateTransport';
import {
    DEFAULT_ANIMATE_RUNTIME_INTEGRITY,
    DEFAULT_ANIMATE_RUNTIME_URL,
    type ActiveTransport,
    type AnimateOptions,
    type AvatarLoadInfo,
    type LoadAvatarOptions,
    type LoadAvatarResult,
    type PrepareOptions,
    type AvatarPreload,
    type PrepareResult,
    type ResolutionSize,
    type TransportMode,
    type TrinityWebGPURuntime,
    type WebGPUDeviceProfile,
    type WebGPUEngineOptions,
    type WebGPUEngineStats,
    type WebGPULiveOptions,
    type WebGPUProbeOptions,
    type WebGPUProbeSummary,
    type WebRTCTransportMode,
} from './transports/trinity-types';
import type { AnimateViewport } from './transports/viewport';
import { Logger, LogLevel } from './Logger';
import {
    DEFAULT_SUSTAINED_INTERVAL_MS,
    DEFAULT_TELEMETRY_ENDPOINT,
    PerfTelemetry,
    resolveAnalyticsEndpoint,
    resolveSustainedAnalyticsEndpoint,
    type FallbackReasonCode,
    type PerfTelemetryPayload,
    type SustainedPerfSample,
    type SustainedPerfSnapshot,
    type TelemetryOptions,
    type TelemetryOutcome,
} from './telemetry';

const AudioProcessor = (buffer: number) => {
    if (buffer <= 0) {
        throw "Invalid Buffer Size, Can't be negative";
    }
    if (Math.floor(buffer) - buffer != 0) {
        throw "Invalid Buffer Size, Can't be a float";
    }
    return `
        class AudioProcessor extends AudioWorkletProcessor {
          constructor() {
            super();
            this.buffer = new Int16Array(${buffer});
            this.bufferIndex = 0;
            this.outRate = 16000;
            this.inRate = sampleRate;
            this.ratio = this.inRate / this.outRate;
            this.passthrough = Math.abs(this.inRate - this.outRate) < 1;
            if (!this.passthrough) {
              this.half = Math.max(16, Math.round(14 * this.ratio));
              this.fc = Math.min(0.45, 6900 / this.inRate);
              this.hist = new Float32Array(2 * this.half);
              this.pos = 0;
            }
          }

          emitSample(v) {
            const c = Math.max(-1, Math.min(1, v));
            this.buffer[this.bufferIndex] = Math.max(-32768, Math.min(32767, Math.round(c < 0 ? c * 32768 : c * 32767)));
            this.bufferIndex++;
            if (this.bufferIndex === this.buffer.length) {
              this.port.postMessage({ type: 'audioData', data: this.buffer.slice(0, this.bufferIndex) });
              this.bufferIndex = 0;
            }
          }

          process(inputs) {
            const input = inputs[0];
            const ch = input && input[0];
            if (!ch || !ch.length) return true;
            if (this.passthrough) {
              for (let i = 0; i < ch.length; i++) this.emitSample(ch[i]);
              return true;
            }
            const n = ch.length;
            const half = this.half;
            const hLen = 2 * half;
            const buf = new Float32Array(hLen + n);
            buf.set(this.hist, 0);
            buf.set(ch, hLen);
            let p = this.pos;
            while (p < n) {
              const center = p + half;
              const i0 = Math.max(0, Math.ceil(center - half));
              const i1 = Math.min(buf.length - 1, Math.floor(center + half));
              let acc = 0;
              let sum = 0;
              for (let i = i0; i <= i1; i++) {
                const x = center - i;
                const ax = Math.abs(x);
                if (ax >= half) continue;
                const w = 0.42 + 0.5 * Math.cos(Math.PI * x / half) + 0.08 * Math.cos(2 * Math.PI * x / half);
                const s = ax < 1e-8 ? 1 : Math.sin(2 * Math.PI * this.fc * x) / (2 * Math.PI * this.fc * x);
                const tap = s * w;
                acc += buf[i] * tap;
                sum += tap;
              }
              this.emitSample(sum > 0 ? acc / sum : 0);
              p += this.ratio;
            }
            this.pos = p - n;
            this.hist.set(buf.subarray(buf.length - hLen));
            return true;
          }
        }

        registerProcessor('audio-processor', AudioProcessor);
      `;
};

// Camera offsets on top of the avatar's own framing, Trinity-2 faces only.
// Every field is neutral when left out. A value outside its supported range
// is still applied, with a warning: in the token response for the starting
// camera, as a "warning" event for setCamera.
interface CameraSetting {
    /** Moves the avatar right, in half canvas widths. Supported range -10 to 10. */
    pos_x_off?: number;
    /** Moves the avatar down, in half canvas heights. Supported range -10 to 10. */
    pos_y_off?: number;
    /** Metres the camera backs away from the avatar (negative moves in). Supported range -5 to 5. */
    pos_z_off?: number;
    /** Degrees the camera tilts up (pitch). Supported range -180 to 180. */
    rot_x_off?: number;
    /** Degrees the camera pans right (yaw). Supported range -180 to 180. */
    rot_y_off?: number;
    /** Degrees the camera rolls clockwise. Supported range -180 to 180. */
    rot_z_off?: number;
    /** Multiplies the avatar's zoom; 1 is no change. Supported range above 0, up to 4. */
    zoom?: number;
    /** Degrees the camera orbits up over the avatar's head (elevation). Supported range -80 to 80. */
    orbit_x_off?: number;
    /** Degrees the camera orbits round to its right (azimuth). Supported range -180 to 180. */
    orbit_y_off?: number;
}

// Custom event handler types
interface SimliSessionRequest {
    faceId: string;
    /** Defaults to true. */
    handleSilence?: boolean;
    /** Seconds. Defaults to 3600. */
    maxSessionLength?: number;
    /** Seconds. Defaults to 300. */
    maxIdleTime?: number;
    /** @deprecated Ignored by the server, every session runs fasttalk. */
    model?: "fasttalk" | "artalk";
    sessionAggregator?: string | null;
    /** Defaults to 0. */
    startFrame?: number;
    /** Defaults to "pcm16". */
    audioInputFormat?: string;
    /**
     * Width of the streamed video in pixels, Trinity-2 faces only. At least 512,
     * and with streaming_height one of 1:1, 16:9 or 9:16. Defaults to 768.
     */
    streaming_width?: number;
    /** Height of the streamed video in pixels. See streaming_width. Defaults to 768. */
    streaming_height?: number;
    /** Where the avatar sits across the canvas, 0 (left) to 1 (right). Trinity-2 only. Defaults to 0.5. */
    avatar_position_x?: number;
    /** Where the avatar sits down the canvas, 0 (top) to 1 (bottom). Trinity-2 only. Defaults to 1. */
    avatar_position_y?: number;
    /** The camera the session starts with. Trinity-2 only. Leave it out to keep the avatar's framing. */
    camera?: CameraSetting | null;
    /**
     * One of your uploaded backgrounds, by the id POST /assets/backgrounds returned,
     * shown behind the avatar and cropped to fill the canvas. Trinity-2 only.
     * Leave it out for the avatar's own. Change it live with setBackground.
     */
    background_id?: string | null;
    /**
     * One of your uploaded foregrounds, by the id POST /assets/foregrounds returned,
     * laid over the avatar through its transparency. Trinity-2 only. Leave it out
     * for the avatar's own. Change it live with setForeground.
     */
    foreground_id?: string | null;
    /**
     * Return links to the avatar's files (`package_urls`) with the token, and which
     * renderer to use. Animate can't load an avatar without them. Trinity-2 only.
     * Defaults to false.
     */
    includePackageUrls?: boolean;
    /** The avatar's style on Animate (e.g. `"natural_6"`). */
    styleId?: string | null;
    /** The renderer version `includePackageUrls` names. Leave it out for Simli's default. */
    wasmVersion?: string | null;
    /** Session token TTL in seconds (`60..86400`, default `300`). */
    token_expiry_seconds?: number;
    /** How long the links of `includePackageUrls` work, in seconds (`60..86400`, default `300`). */
    asset_expiry_seconds?: number;
}

interface TokenRequestData {
    config: SimliSessionRequest;
    apiKey: string;
}

interface SimliSessionToken {
    session_token: string;
    /**
     * Starting camera fields outside their supported range, and background_id /
     * foreground_id dropped as not your account's (the avatar's own is used).
     * The token is minted regardless.
     */
    warnings: string[];
    /**
     * Reported by `/compose/token`: whether the account lets Simli train on its data.
     * It has no effect on performance telemetry; `SimliClientOptions.telemetry` does.
     */
    training_allowed?: boolean;
    /** Legacy alias for `training_allowed`. */
    training_enabled?: boolean;
    /** Animate wire protocol version supported by the backend. */
    protocol_version?: number;
    /** Optional short-lived signed package URLs for private avatar packages. */
    package_urls?: Record<string, string>;
    /** Unix timestamp (seconds) when `package_urls` expire. */
    package_urls_expires_at?: number;
    /** Optional OTA WebGPU runtime bundle URL returned by `/compose/token` (`assets.simli.ai/sdk/...`). */
    wasm_url?: string;
    /** Optional SHA-384 Subresource Integrity digest for `wasm_url`. */
    wasm_integrity?: string;
    /**
     * Signed background URL returned by `/compose/token`: resolves `background_id`
     * when passed, or the avatar's own background matching `streaming_width` × `streaming_height`.
     */
    background_url?: string;
    /** Optional face UUID echoed by your token route so `animate.faceId` does not need to be repeated. */
    faceId?: string;
}

type SignalingMode = "websockets";
type session_token = string;
type SessionTokenInput =
    | string
    | Pick<
        SimliSessionToken,
        | "session_token"
        | "training_allowed"
        | "training_enabled"
        | "package_urls"
        | "wasm_url"
        | "wasm_integrity"
        | "background_url"
        | "protocol_version"
        | "faceId"
    >;

interface SimliClientOptions {
    /**
     * Unified session token minted by `generateSimliSessionToken` (used for both
     * WebGPU Animate and WebRTC). Pass either the raw token string or the
     * `SimliSessionToken` response object (to automatically pick up
     * `package_urls` / `wasm_url` / `faceId`).
     */
    session_token: SessionTokenInput;
    /**
     * Anonymous, zero-PII WebGPU performance telemetry (fire-and-forget POST to
     * `https://api.simli.ai/analytics/performance` and `/sustained` by default).
     * Default `true`; pass `false` to opt out, or `{ endpoint: null }` for
     * local-only hooks. Always disabled if the browser sends Global Privacy Control.
     */
    telemetry?: boolean | TelemetryOptions;
    videoElement: HTMLVideoElement;
    audioElement: HTMLAudioElement;
    /**
     * Optional caller-owned `AudioContext` reused for WebGPU Animate audio
     * playback (direct to `audioDestination ?? audioContext.destination`,
     * honoring `audioElement` volume/mute/play/pause) and for
     * `listenToMediastreamTrack` / `listenToAudioElement`. Never closed by
     * `client.stop()`. When omitted, `SimliClient` keeps its default behavior.
     */
    audioContext?: AudioContext;
    /**
     * Optional destination `AudioNode` inside `audioContext` (e.g. your app's
     * master `GainNode` / mixer / analyser) for WebGPU Animate audio output.
     */
    audioDestination?: AudioNode;
    iceServers?: RTCIceServer[] | null;
    logLevel?: LogLevel;
    /**
     * `"livekit"` (default) or `"p2p"` for server-rendered video, or `"animate"` to draw
     * the avatar on the visitor's GPU, with `animate.fallbackTransport` where that can't run.
     */
    transport_mode?: TransportMode;
    /** Alias for `transport_mode`. */
    transport?: TransportMode;
    /**
     * `true` never uses Animate, whatever `transport_mode` says. An explicit `false` tries
     * it first, with `transport_mode` to fall back to: the same as `transport_mode:
     * "animate"` with `animate.fallbackTransport`. Left out, `transport_mode` decides.
     */
    force_webrtc?: boolean;
    /** Alias for `force_webrtc`. */
    forceWebRTC?: boolean;
    signaling?: SignalingMode;
    SimliWSURL?: string;
    audioBufferSize?: number;
    /** How `transport_mode: "animate"` renders and falls back. Doesn't turn it on. */
    animate?: AnimateOptions;
    /** @internal Test/custom hook for constructing WebRTC transports. */
    createWebRTCTransport?: (
        mode: WebRTCTransportMode,
        token: string,
        failSignal: (message: string) => void,
    ) => BaseTransport;
}

const ASSET_ID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// No upload has the nil UUID; sent as BG_/FG_ it goes back to the avatar's own.
const NO_ASSET_ID = "00000000-0000-0000-0000-000000000000";
// The order the server reads CAM_ values in (y before x), each with its neutral
// value: all of them neutral is the avatar's own framing.
const CAMERA_FIELDS: [keyof CameraSetting, number][] = [
    ["pos_y_off", 0], ["pos_x_off", 0], ["pos_z_off", 0], ["zoom", 1],
    ["rot_x_off", 0], ["rot_y_off", 0], ["rot_z_off", 0],
    ["orbit_x_off", 0], ["orbit_y_off", 0],
];

async function generateSimliSessionToken(
    request: TokenRequestData,
    SimliURL: string = "https://api.simli.ai",
): Promise<SimliSessionToken> {
    const url = `${SimliURL.replace(/\/+$/, "")}/compose/token`;
    const response = await fetch(url, {
        method: "POST",
        body: JSON.stringify(request.config),
        headers: {
            "Content-Type": "application/json",
            "x-simli-api-key": request.apiKey,
        },
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw errorText;
    }

    const resJSON = await response.json();
    return resJSON;
}

interface SimliFaceAssetsResponse {
    faceId?: string;
    face_id?: string;
    package_urls?: Record<string, string>;
    package_urls_expires_at?: number;
    background_url?: string;
    expires_at?: number;
    [key: string]: unknown;
}

interface SimliBackgroundAssetResponse {
    id?: string;
    background_url?: string;
    url?: string;
    expires_at?: number;
    [key: string]: unknown;
}

interface SimliForegroundAssetResponse {
    id?: string;
    foreground_url?: string;
    url?: string;
    expires_at?: number;
    [key: string]: unknown;
}

interface SimliRendererAssetResponse {
    version?: string;
    wasm_url?: string;
    wasm_integrity?: string;
    url?: string;
    integrity?: string;
    [key: string]: unknown;
}

interface SimliAssetsBatchRequest {
    faces?: string[];
    bgs?: string[];
    fgs?: string[];
    /** Renderer version or `"latest"` (or `true` for latest). */
    renderer?: string | boolean;
    /** Signed URL TTL in seconds (`60..86400`, default `300`). */
    expiry_seconds?: number;
    /** `>= 512`, `1:1`/`16:9`/`9:16`, max `1920x1080` / `1080x1920` / `1080x1080`. */
    streaming_width?: number;
    /** `>= 512`, `1:1`/`16:9`/`9:16`, max `1920x1080` / `1080x1920` / `1080x1080`. */
    streaming_height?: number;
}

interface SimliAssetsBatchResponse {
    faces?: Record<string, SimliFaceAssetsResponse>;
    bgs?: Record<string, SimliBackgroundAssetResponse>;
    fgs?: Record<string, SimliForegroundAssetResponse>;
    renderer?: SimliRendererAssetResponse;
    [key: string]: unknown;
}

async function fetchSimliAssetsJson<T>(
    url: string,
    apiKey: string,
    init: { method: "GET" | "POST"; body?: unknown },
): Promise<T> {
    const response = await fetch(url, {
        method: init.method,
        headers: {
            "Content-Type": "application/json",
            "x-simli-api-key": apiKey,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    if (!response.ok) {
        const errorText = await response.text();
        throw errorText;
    }
    return (await response.json()) as T;
}

/**
 * Retrieve signed package + background URLs for a Trinity-2 face (`GET /assets/face/{id}`).
 * Auth via `x-simli-api-key` (ownership check only, no billing check; 60 RPM per key).
 */
async function getSimliFaceAssets(
    apiKey: string,
    faceId: string,
    options: { expiry_seconds?: number; streaming_width?: number; streaming_height?: number } = {},
    SimliURL: string = "https://api.simli.ai",
): Promise<SimliFaceAssetsResponse> {
    const base = SimliURL.replace(/\/+$/, "");
    const params = new URLSearchParams();
    if (options.expiry_seconds !== undefined) params.set("expiry_seconds", String(options.expiry_seconds));
    if (options.streaming_width !== undefined) params.set("streaming_width", String(options.streaming_width));
    if (options.streaming_height !== undefined) params.set("streaming_height", String(options.streaming_height));
    const qs = params.toString();
    const url = `${base}/assets/face/${encodeURIComponent(faceId)}${qs ? `?${qs}` : ""}`;
    return fetchSimliAssetsJson<SimliFaceAssetsResponse>(url, apiKey, { method: "GET" });
}

/** Retrieve a signed URL for an uploaded background asset (`GET /assets/bg/{id}`). */
async function getSimliBackgroundAsset(
    apiKey: string,
    backgroundId: string,
    options: { expiry_seconds?: number } = {},
    SimliURL: string = "https://api.simli.ai",
): Promise<SimliBackgroundAssetResponse> {
    const base = SimliURL.replace(/\/+$/, "");
    const qs = options.expiry_seconds !== undefined ? `?expiry_seconds=${encodeURIComponent(String(options.expiry_seconds))}` : "";
    const url = `${base}/assets/bg/${encodeURIComponent(backgroundId)}${qs}`;
    return fetchSimliAssetsJson<SimliBackgroundAssetResponse>(url, apiKey, { method: "GET" });
}

/** Retrieve a signed URL for an uploaded foreground asset (`GET /assets/fg/{id}`). */
async function getSimliForegroundAsset(
    apiKey: string,
    foregroundId: string,
    options: { expiry_seconds?: number } = {},
    SimliURL: string = "https://api.simli.ai",
): Promise<SimliForegroundAssetResponse> {
    const base = SimliURL.replace(/\/+$/, "");
    const qs = options.expiry_seconds !== undefined ? `?expiry_seconds=${encodeURIComponent(String(options.expiry_seconds))}` : "";
    const url = `${base}/assets/fg/${encodeURIComponent(foregroundId)}${qs}`;
    return fetchSimliAssetsJson<SimliForegroundAssetResponse>(url, apiKey, { method: "GET" });
}

/** Retrieve renderer WASM URL + SRI integrity (`GET /assets/renderer` or `GET /assets/renderer/{version}`). */
async function getSimliRendererAsset(
    apiKey: string,
    version?: string,
    SimliURL: string = "https://api.simli.ai",
): Promise<SimliRendererAssetResponse> {
    const base = SimliURL.replace(/\/+$/, "");
    const url = version ? `${base}/assets/renderer/${encodeURIComponent(version)}` : `${base}/assets/renderer`;
    return fetchSimliAssetsJson<SimliRendererAssetResponse>(url, apiKey, { method: "GET" });
}

/** Batch retrieve signed URLs for faces, backgrounds, foregrounds, and renderer (`POST /assets`). */
async function getSimliAssets(
    apiKey: string,
    request: SimliAssetsBatchRequest,
    SimliURL: string = "https://api.simli.ai",
): Promise<SimliAssetsBatchResponse> {
    const base = SimliURL.replace(/\/+$/, "");
    return fetchSimliAssetsJson<SimliAssetsBatchResponse>(`${base}/assets`, apiKey, {
        method: "POST",
        body: request,
    });
}

async function generateIceServers(
    apiKey: string,
    SimliURL: string = "https://api.simli.ai",
): Promise<RTCIceServer[]> {
    try {
        const url = `${SimliURL.replace(/\/+$/, "")}/compose/ice`;
        const response: any = await fetch(url, {
            headers: {
                "Content-Type": "application/json",
                "x-simli-api-key": apiKey,
            },
            method: "GET",
        });

        if (!response.ok) {
            throw new Error(`SIMLI: HTTP error! status: ${response.status}`);
        }

        const iceServers = await response.json();
        if (!iceServers || iceServers.length === 0) {
            throw new Error("SIMLI: No ICE servers returned");
        }
        return iceServers;
    } catch {
        return [{ urls: ["stun:stun.l.google.com:19302"] }];
    }
}

interface AnimateFailureOptions {
    /** Why, e.g. the `fallbackReason` of `SimliClient.prepare()`. Only its category is sent. */
    reason: string;
    /** What the call uses instead. */
    transport: WebRTCTransportMode;
    /** As in `SimliClientOptions`. */
    telemetry?: boolean | TelemetryOptions;
    logLevel?: LogLevel;
}

const fallbackOutcome = (probe: WebGPUProbeSummary | null): TelemetryOutcome =>
    probe?.transport === "webrtc" ? "fallback_probe" : "fallback_init";

class SimliClient {
    /**
     * Gets the renderer ready for all `SimliClient` sessions on the page: checks the GPU
     * with a short benchmark, loads the renderer and the tables every avatar shares,
     * compiles the shaders and times real frames. No session token is required.
     *
     * Animate needs it: a session started before this has resolved goes on WebRTC.
     */
    public static async prepare(
        options: PrepareOptions = {},
        logLevel: LogLevel = LogLevel.ERROR,
    ): Promise<PrepareResult> {
        const logger = new Logger(logLevel);
        const fallbackTransport: WebRTCTransportMode = options.fallbackTransport ?? "livekit";
        const allowFailover = options.allowFailover !== false;
        // The caller's mistake, not the device's: WebRTC wouldn't be the answer to it
        if (options.wasmUrl) assertRenderer(options.wasmUrl, options.wasmIntegrity);
        try {
            const probe = await sharedAnimateRenderer.prepareAhead(options, logger);
            return {
                transport: "animate",
                ready: true,
                probe: probe ?? sharedAnimateRenderer.probeResult,
            };
        } catch (err) {
            if (!allowFailover) throw err;
            const reason = err instanceof Error ? err.message : String(err);
            const probe = err instanceof AnimateFallbackError ? err.probe : sharedAnimateRenderer.probeResult;
            return {
                transport: fallbackTransport,
                ready: false,
                probe,
                fallbackReason: reason,
            };
        }
    }

    /**
     * Gets an avatar ready ahead of its session: downloads its files (about 15 MB) as soon as
     * those `prepare()` needs are here, and puts it on the GPU once `prepare()` is done. A
     * session with the same `faceId` takes it from there, however far it got.
     *
     * Call `prepare()` first; it doesn't have to be done. The avatar asked for last replaces
     * one still on its way. A private avatar needs `signedUrls`: the `package_urls` of
     * `getSimliFaceAssets()`, from your server.
     */
    public static preloadAvatar(
        faceId: string,
        options: Omit<LoadAvatarOptions, "force"> = {},
        logLevel: LogLevel = LogLevel.ERROR,
    ): AvatarPreload {
        return sharedAnimateRenderer.preloadAvatar(faceId, options, new Logger(logLevel));
    }

    /**
     * Report to telemetry that a call went without Animate, for an app that
     * chooses the transport itself (`allowFailover: false`) and so made no
     * `SimliClient` for it, or stopped one that took too long. Failures inside a
     * `SimliClient` are reported by it.
     */
    public static reportAnimateFailure(options: AnimateFailureOptions): PerfTelemetryPayload | null {
        const probe = sharedAnimateRenderer.probeResult;
        return new PerfTelemetry(options.telemetry, new Logger(options.logLevel ?? LogLevel.ERROR)).report({
            outcome: fallbackOutcome(probe),
            activeTransport: options.transport,
            probe,
            profileId: sharedAnimateRenderer.activeProfileId,
            fallbackReason: options.reason,
        });
    }

    /**
     * Destroy the namespace-wide shared WebGPU renderer, free all GPU resources,
     * restore any overridden `<video>` element, and reset cached probe state.
     */
    public static destroy_renderer(): void {
        sharedAnimateRenderer.destroy();
    }

    /** CamelCase alias for `SimliClient.destroy_renderer()`. */
    public static destroyRenderer(): void {
        SimliClient.destroy_renderer();
    }

    /** True once the namespace-wide WebGPU renderer has been benchmarked and prepared. */
    public static get isRendererPrepared(): boolean {
        return sharedAnimateRenderer.isPrepared;
    }

    /** Face UUID currently loaded in the namespace-wide WebGPU renderer, if any. */
    public static get loadedAvatarFace(): string | null {
        return sharedAnimateRenderer.loadedFace;
    }

    /** Latest WebGPU probe verdict from the namespace-wide renderer, if any. */
    public static get rendererProbeResult(): WebGPUProbeSummary | null {
        return sharedAnimateRenderer.probeResult;
    }

    /** Live GPU/FPS stats from the namespace-wide WebGPU renderer, or null if not active. */
    public static getRendererStats(): WebGPUEngineStats | null {
        return sharedAnimateRenderer.getStats();
    }

    session_token: string;
    /** The WebRTC transport: this session's, or what it falls back to from Animate. */
    transport: WebRTCTransportMode = "livekit";
    /** Whether this session goes without Animate. */
    force_webrtc: boolean = true;
    signaling: SignalingMode = "websockets";
    videoElement: HTMLVideoElement;
    audioElement: HTMLAudioElement;
    audioBufferSize: number = 2560;

    private optedOutOfAnimate = false;
    private connection: BaseTransport | null = null;
    private animateTransport: AnimateTransport | null = null;
    private sessionFallbackReason: string | null = null;
    private activeTransportMode: ActiveTransport | null = null;
    private lastProbeResult: WebGPUProbeSummary | null = null;
    private lastProfileId: string | null = null;
    private animateOptions: AnimateOptions;
    private telemetry: PerfTelemetry;
    private createWebRTCTransportOverride?: SimliClientOptions["createWebRTCTransport"];

    private connectionTimeout?: ReturnType<typeof setTimeout>;
    private connectionResolve!: () => void;
    private connectionReject!: (message: string) => void;
    private connectionPromise!: Promise<void>;
    private sourceNode: AudioNode | null = null;
    private audioWorklet: AudioWorkletNode | null = null;
    private audioWorkletSink: GainNode | null = null;
    private remoteTrackSink: HTMLAudioElement | null = null;
    private readonly MAX_RETRY_ATTEMPTS = 10;
    private readonly RETRY_BASE_DELAY_MS = 1000;
    private readonly RETRY_MAX_DELAY_MS = 16000;
    private readonly RETRY_JITTER = 0.2;
    private readonly CONNECTION_TIMEOUT_MS = 15000;
    private retryAttempt: number = 0;
    private SimliWSURL: string = "wss://api.simli.ai";
    private audioContext: AudioContext | null = null;
    private ownsAudioContext: boolean = false;
    private logger: Logger;
    private iceServers: RTCIceServer[] | null;
    private persistent_events: EventMap;
    // Why this attempt can't succeed: start() rejects with it at once
    private failReason: string | null = null;
    // Why this attempt failed in a way that may pass: start() retries
    private retryReason: string | null = null;
    // The first frame is on screen
    private started: boolean = false;
    private shouldStop: boolean = false;

    /** The transport currently running (`"animate"`, `"livekit"`, `"p2p"`), or null before `start()`. */
    public get activeTransport(): ActiveTransport | null {
        return this.activeTransportMode;
    }

    /** True when the session is actively rendering locally via WebGPU Animate. */
    public get isAnimate(): boolean {
        return this.activeTransportMode === "animate";
    }

    /** The latest WebGPU probe summary (when WebGPU probed the device), else null. */
    public get probeResult(): WebGPUProbeSummary | null {
        return this.lastProbeResult ?? sharedAnimateRenderer.probeResult;
    }

    /** True once the namespace-wide WebGPU execution graph has been prepared. */
    public get isPrepared(): boolean {
        return sharedAnimateRenderer.isPrepared;
    }

    /** Face UUID currently loaded in the namespace-wide WebGPU renderer, if any. */
    public get loadedFace(): string | null {
        return sharedAnimateRenderer.loadedFace;
    }

    /** True when the WebGPU canvas / video stream is currently presented. */
    public get isPresented(): boolean {
        return sharedAnimateRenderer.isPresented;
    }

    /** Live motion/audio telemetry line for the active Animate session. */
    public get liveStats(): string {
        return this.connection instanceof AnimateTransport ? this.connection.liveStats : "";
    }

    /** Snapshot of the shared WebGPU engine stats, or null when not prepared. */
    public getEngineStats(): WebGPUEngineStats | null {
        return sharedAnimateRenderer.getStats();
    }

    /** Signal end of the current spoken turn (Animate mode). */
    public endTurn(): void {
        if (this.connection instanceof AnimateTransport) {
            this.connection.endTurn();
        }
    }

    /** Resume the Web Audio output context from a user gesture (Animate mode). */
    public async resumeAudio(): Promise<void> {
        if (this.connection instanceof AnimateTransport) {
            await this.connection.resumeAudio();
        }
    }

    // Type-safe event methods
    public on<K extends keyof SimliClientEvents>(
        event: K,
        callback: SimliClientEvents[K],
    ): void {
        if (!this.persistent_events.has(event)) {
            this.persistent_events.set(event, new Set());
        }
        this.persistent_events.get(event)?.add(callback as EventCallback);
        this.logger.debug("Registered Callback for Event: " + event);
        this.connection?.on(event, callback);
    }

    public off<K extends keyof SimliClientEvents>(
        event: K,
        callback: SimliClientEvents[K],
    ): void {
        if (!this.persistent_events.has(event)) {
            throw "Event Not Regsitered";
        }
        this.persistent_events.get(event)?.delete(callback as EventCallback);
        if (this.connection) {
            try {
                this.connection.off(event, callback);
            } catch {
                // listener may not have been attached to the current transport yet
            }
        }
    }

    private emitLocal<K extends keyof SimliClientEvents>(
        event: K,
        ...args: Parameters<SimliClientEvents[K]>
    ): void {
        const listeners = this.persistent_events.get(event);
        if (!listeners) return;
        listeners.forEach((cb) => {
            cb(...args);
        });
    }

    // 4.0 options-object overload
    constructor(options: SimliClientOptions);
    // 3.x backward-compatible positional overload (LiveKit unless `transport_mode` says otherwise)
    constructor(
        session_token: SessionTokenInput,
        videoElement: HTMLVideoElement,
        audioElement: HTMLAudioElement,
        iceServers: RTCIceServer[] | null,
        logLevel?: LogLevel,
        transport_mode?: TransportMode,
        signaling?: SignalingMode,
        SimliWSURL?: string,
        audioBufferSize?: number,
        force_webrtc?: boolean,
        animateOptions?: AnimateOptions,
    );
    constructor(
        sessionOrOptions: SessionTokenInput | SimliClientOptions,
        videoElement?: HTMLVideoElement,
        audioElement?: HTMLAudioElement,
        iceServers: RTCIceServer[] | null = null,
        logLevel: LogLevel = LogLevel.DEBUG,
        transport_mode: TransportMode = "livekit",
        signaling: SignalingMode = "websockets",
        SimliWSURL: string = "wss://api.simli.ai",
        audioBufferSize: number = 2560,
        force_webrtc?: boolean,
        animateOptions?: AnimateOptions,
    ) {
        const isOptionsObject =
            typeof sessionOrOptions === "object" &&
            sessionOrOptions !== null &&
            "videoElement" in sessionOrOptions;
        const opts: SimliClientOptions = isOptionsObject
            ? (sessionOrOptions as SimliClientOptions)
            : {
                session_token: sessionOrOptions as SessionTokenInput,
                videoElement: videoElement!,
                audioElement: audioElement!,
                iceServers,
                logLevel,
                transport_mode,
                signaling,
                SimliWSURL,
                audioBufferSize,
                force_webrtc,
                animate: animateOptions,
            };

        const bufSize = opts.audioBufferSize ?? 2560;
        const wsUrl = opts.SimliWSURL ?? "wss://api.simli.ai";
        if (bufSize <= 0) {
            throw "Invalid Buffer Size, Can't be negative";
        }
        if (Math.floor(bufSize) - bufSize != 0) {
            throw "Invalid Buffer Size, Can't be a float";
        }
        if (!(wsUrl.startsWith("ws://") || wsUrl.startsWith("wss://")) || wsUrl.endsWith("/")) {
            throw "Invalid Simli WS URL";
        }

        this.audioBufferSize = bufSize;
        this.animateOptions = opts.animate ? { ...opts.animate } : {};
        if (opts.audioContext || opts.audioDestination) {
            this.animateOptions.liveOptions = {
                ...this.animateOptions.liveOptions,
                ...(opts.audioContext && !this.animateOptions.liveOptions?.audioContext
                    ? { audioContext: opts.audioContext }
                    : {}),
                ...(opts.audioDestination && !this.animateOptions.liveOptions?.audioDestination
                    ? { audioDestination: opts.audioDestination }
                    : {}),
            };
        }
        if (opts.audioContext) {
            this.audioContext = opts.audioContext;
            this.ownsAudioContext = false;
        }
        const tokenObj = typeof opts.session_token === "object" && opts.session_token !== null
            ? opts.session_token
            : null;
        this.session_token = tokenObj ? tokenObj.session_token : (opts.session_token as string);

        if (tokenObj) {
            if (tokenObj.faceId && !this.animateOptions.faceId) {
                this.animateOptions.faceId = tokenObj.faceId;
            }
            if (tokenObj.package_urls && !this.animateOptions.signedUrls) {
                this.animateOptions.signedUrls = tokenObj.package_urls;
            }
            if (tokenObj.background_url && !this.animateOptions.tokenBackgroundUrl) {
                this.animateOptions.tokenBackgroundUrl = tokenObj.background_url;
            }
            if (
                typeof tokenObj.protocol_version === "number" &&
                this.animateOptions.protocolVersion === undefined &&
                this.animateOptions.liveOptions?.protocolVersion === undefined
            ) {
                this.animateOptions.protocolVersion = tokenObj.protocol_version;
            }
            if (tokenObj.wasm_url) {
                try {
                    const parsed = new URL(tokenObj.wasm_url.trim());
                    if (parsed.origin === "https://assets.simli.ai") {
                        this.animateOptions._tokenWasmUrl = parsed.toString();
                        if (tokenObj.wasm_integrity) {
                            this.animateOptions._tokenWasmIntegrity = tokenObj.wasm_integrity;
                        }
                    }
                } catch {
                    // Ignore invalid or non-assets.simli.ai wasm_url
                }
            }
        }

        this.signaling = opts.signaling ?? "websockets";
        this.SimliWSURL = wsUrl;
        this.videoElement = opts.videoElement;
        this.audioElement = opts.audioElement;
        this.iceServers = opts.iceServers ?? null;
        this.logger = new Logger(opts.logLevel ?? LogLevel.DEBUG);
        this.telemetry = new PerfTelemetry(opts.telemetry, this.logger);
        this.createWebRTCTransportOverride = opts.createWebRTCTransport;
        this.persistent_events = new Map();

        const requested: TransportMode = opts.transport_mode ?? opts.transport ?? "livekit";
        const webrtc = requested === "animate" ? opts.animate?.fallbackTransport ?? "livekit" : requested;
        if (webrtc !== "livekit" && webrtc !== "p2p") {
            throw new Error("Not Implemented Yet");
        }
        this.transport = webrtc;
        const forced = opts.force_webrtc ?? opts.forceWebRTC;
        this.optedOutOfAnimate = forced === true;
        this.force_webrtc = forced ?? requested !== "animate";
        if (opts.animate && forced === undefined && requested !== "animate") {
            this.logger.misuse(
                `The \`animate\` options have no effect: this session uses server-rendered video (${webrtc}). Pass transport_mode: "animate" to use Animate.`,
            );
        }

        this.initConnectionPromise();

        // WebRTC opens its signaling connection right away, as in 3.x. Animate goes
        // first otherwise, and WebRTC would use up the token both share.
        if (this.force_webrtc) {
            this.connection = this.buildWebRTCTransport(this.transport, this.session_token);
            this.activeTransportMode = this.transport;
            this.watchConnection(this.connection);
        }
    }

    /**
     * Optional pre-`start()` step: fetches this session's avatar files (using
     * `token.package_urls` or public CDN), and launches WebGPU rendering before opening
     * the WebSocket. `SimliClient.prepare()` comes first; without it, the session goes on
     * WebRTC.
     */
    public async loadAvatar(faceId?: string, opts?: LoadAvatarOptions): Promise<LoadAvatarResult> {
        const targetFace = (faceId ?? this.animateOptions.faceId)?.trim() ?? "";
        if (targetFace) {
            this.animateOptions.faceId = targetFace;
        }
        if (this.force_webrtc) {
            return {
                transport: this.transport,
                loaded: false,
                faceId: targetFace,
            };
        }

        const allowFailover = this.animateOptions.allowFailover !== false;
        if (this.sessionFallbackReason !== null) {
            return {
                transport: this.transport,
                loaded: false,
                faceId: targetFace,
                fallbackReason: this.sessionFallbackReason,
            };
        }

        const notPrepared = this.warnNotPrepared();
        if (notPrepared !== null) {
            this.sessionFallbackReason = notPrepared;
            this.lastProbeResult = sharedAnimateRenderer.probeResult;
            if (!allowFailover) {
                this.reportFailureWithoutFailover(notPrepared);
                throw new AnimateFallbackError(notPrepared, this.lastProbeResult);
            }
            return {
                transport: this.transport,
                loaded: false,
                faceId: targetFace,
                fallbackReason: notPrepared,
            };
        }

        if (!this.animateTransport) {
            this.animateTransport = new AnimateTransport(
                this.SimliWSURL,
                this.session_token,
                this.videoElement,
                this.audioElement,
                this.logger,
                this.connectionReject,
                this.animateOptions,
            );
        }

        try {
            const avatar = await this.animateTransport.loadAvatar(targetFace || undefined, opts);
            this.lastProbeResult = sharedAnimateRenderer.probeResult;
            this.lastProfileId = sharedAnimateRenderer.activeProfileId;
            return {
                transport: "animate",
                loaded: true,
                faceId: targetFace,
                avatar,
            };
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            const probe = err instanceof AnimateFallbackError ? err.probe : sharedAnimateRenderer.probeResult;
            this.lastProbeResult = probe;
            this.lastProfileId = sharedAnimateRenderer.activeProfileId;
            this.sessionFallbackReason = reason;
            sharedAnimateRenderer.prepareForWebRTCFailover();
            this.animateTransport = null;
            if (!allowFailover) {
                this.reportFailureWithoutFailover(reason);
                throw err;
            }
            this.logger.info(`Animate avatar load failed (${reason}) — will fail over to ${this.transport} on start()`);
            return {
                transport: this.transport,
                loaded: false,
                faceId: targetFace,
                fallbackReason: reason,
            };
        }
    }

    private initConnectionPromise(): void {
        clearTimeout(this.connectionTimeout);
        let resolveFn!: () => void;
        let rejectFn!: (message: string) => void;
        this.connectionPromise = new Promise<void>((resolve, reject) => {
            resolveFn = resolve;
            rejectFn = reject;
        });
        // start() gets the rejection. A client that's never started has nobody to tell
        this.connectionPromise.catch(() => {});
        this.connectionResolve = resolveFn;
        this.connectionReject = rejectFn;
    }

    private buildWebRTCTransport(mode: WebRTCTransportMode, token: string): BaseTransport {
        if (this.createWebRTCTransportOverride) {
            return this.createWebRTCTransportOverride(mode, token, this.connectionReject);
        }
        switch (mode) {
            case "livekit":
                return new LivekitTransport(
                    this.SimliWSURL,
                    token,
                    this.videoElement,
                    this.audioElement,
                    this.logger,
                    this.connectionReject,
                );
            case "p2p":
                if (!this.iceServers || this.iceServers.length === 0) {
                    throw "Ice Servers Required for P2P Mode";
                }
                return new P2PTransport(
                    this.SimliWSURL,
                    token,
                    true,
                    this.iceServers,
                    this.videoElement,
                    this.audioElement,
                    this.logger,
                    this.connectionReject,
                );
            default:
                throw new Error("Not Implemented Yet");
        }
    }

    private attachPersistentListeners(conn: BaseTransport): void {
        this.persistent_events.forEach((callbacks, event) => {
            callbacks.forEach((callback) => {
                conn.on(event as keyof SimliClientEvents, callback);
            });
        });
    }

    // Ties this attempt's connection to start(). The first frame resolves it. A server error,
    // or a message this SDK doesn't know before that frame, rejects it for good. The websocket
    // failing or dropping, or no first frame within CONNECTION_TIMEOUT_MS, rejects it for a retry.
    private watchConnection(conn: BaseTransport): void {
        this.connectionTimeout = setTimeout(() => {
            this.retryReason = "Connection Timed Out";
            this.connectionReject(this.retryReason);
        }, this.CONNECTION_TIMEOUT_MS);
        conn.on("start", () => {
            this.started = true;
            this.connectionResolve();
            clearTimeout(this.connectionTimeout);
        });
        // The transport rejects connectionPromise for it itself (failSignal)
        conn.on("startup_error", (message) => {
            this.retryReason = message;
        });
        conn.on("error", (message) => {
            this.failReason = message;
            this.connectionReject(message);
        });
        conn.on("warning", (message) => this.logger.warn("SERVER WARNING: " + message));
        conn.on("unknown", (message) => {
            if (this.started) {
                // The session goes on
                this.logger.warn("Unknown message from Simli: " + message);
                return;
            }
            // Before the first frame it may be an error this SDK doesn't know: stop, don't retry
            this.logger.error("Unknown error from Simli: " + message);
            this.failReason = message;
            conn.disconnect();
            this.connectionReject(message);
        });
    }

    private resetWebRTCConnection(mode: WebRTCTransportMode): void {
        this.failReason = null;
        this.retryReason = null;
        this.initConnectionPromise();
        const conn = this.buildWebRTCTransport(mode, this.session_token);
        this.connection = conn;
        this.activeTransportMode = mode;
        this.watchConnection(conn);
        this.attachPersistentListeners(conn);
    }

    /**
     * Animate needs `SimliClient.prepare()` first. Why this session has to go without, and
     * the console says so too; null if it can go on, or has no avatar for Animate anyway.
     */
    private warnNotPrepared(): string | null {
        if (!this.animateOptions.faceId?.trim() || sharedAnimateRenderer.fallbackReason !== null) return null;
        const reason = sharedAnimateRenderer.notPreparedReason;
        if (reason !== null) {
            const instead = this.animateOptions.allowFailover === false
                ? "so it can't start"
                : "so it uses server-rendered video";
            this.logger.misuse(
                `${reason} before this session, ${instead}. Call SimliClient.prepare() when the page loads, and start sessions once it resolves.`,
            );
        }
        return reason;
    }

    private async tryAnimate(): Promise<void> {
        const cachedFallback = this.sessionFallbackReason ?? sharedAnimateRenderer.fallbackReason ?? this.warnNotPrepared();
        if (cachedFallback !== null) {
            sharedAnimateRenderer.prepareForWebRTCFailover();
            this.lastProbeResult ??= sharedAnimateRenderer.probeResult;
            throw new AnimateFallbackError(cachedFallback, this.lastProbeResult);
        }

        this.failReason = null;
        this.retryReason = null;
        this.started = false;
        this.initConnectionPromise();

        const animate = this.animateTransport ?? new AnimateTransport(
            this.SimliWSURL,
            this.session_token,
            this.videoElement,
            this.audioElement,
            this.logger,
            this.connectionReject,
            this.animateOptions,
        );
        this.animateTransport = animate;
        animate.events.clear();

        this.connection = animate;
        this.activeTransportMode = "animate";
        this.watchConnection(animate);
        this.attachPersistentListeners(animate);

        try {
            await animate.connect();
            await this.connectionPromise;
            this.lastProbeResult = animate.probeResult;
            this.lastProfileId = animate.activeProfileId;
            this.emitLocal("transport", {
                mode: "animate",
                probe: this.lastProbeResult,
            });
            this.telemetry.report({
                outcome: "animate",
                activeTransport: "animate",
                probe: this.lastProbeResult,
                profileId: this.lastProfileId,
            });
            this.telemetry.startSustained({
                probe: this.lastProbeResult,
                profileId: this.lastProfileId,
                sample: () => this.animateTransport?.consumeSustainedSample() ?? null,
            });
            animate.on("error", (detail) => {
                if (typeof detail === "string" && detail.includes("WEBGPU_DEVICE_LOST")) {
                    this.telemetry.flushSustained({ deviceLost: true });
                    this.telemetry.stopSustained();
                }
            });
            animate.on("stop", () => {
                this.telemetry.stopSustained();
            });
        } catch (err) {
            clearTimeout(this.connectionTimeout);
            this.lastProbeResult = animate.probeResult ?? (err instanceof AnimateFallbackError ? err.probe : null);
            this.lastProfileId = animate.activeProfileId;
            try {
                animate.disconnect({ restoreVideo: true });
            } catch {
                // best-effort teardown before failover
            }
            this.animateTransport = null;
            this.connection = null;
            this.activeTransportMode = null;
            throw err;
        }
    }

    /**
     * With failover, a failure is reported once WebRTC connects. Without, the app
     * takes over from here: `fallbackTransport` stands for what it goes on with.
     */
    private reportFailureWithoutFailover(reason: string): void {
        // Stopped by the app: that it didn't start says nothing about the device
        if (this.shouldStop) return;
        this.telemetry.report({
            outcome: fallbackOutcome(this.lastProbeResult),
            activeTransport: this.transport,
            probe: this.lastProbeResult,
            profileId: this.lastProfileId,
            fallbackReason: reason,
        });
    }

    private async startWebRTC(mode: WebRTCTransportMode, fallbackReason?: string): Promise<void> {
        if (!this.connection || this.activeTransportMode !== mode) {
            this.resetWebRTCConnection(mode);
        }
        await this.connectWebRTCWithRetry(mode, fallbackReason);
    }

    private async connectWebRTCWithRetry(mode: WebRTCTransportMode, fallbackReason?: string): Promise<void> {
        try {
            await this.connection!.connect();
            await this.connectionPromise;
            this.retryAttempt = 0;
            const active = this.activeTransportMode ?? mode;
            this.emitLocal("transport", {
                mode: active,
                reason: fallbackReason,
                probe: this.lastProbeResult,
            });
            // An app that never chose Animate has no use for its telemetry
            if (fallbackReason || this.optedOutOfAnimate) {
                const outcome: TelemetryOutcome = fallbackReason
                    ? fallbackOutcome(this.lastProbeResult)
                    : "forced_webrtc";
                this.telemetry.report({
                    outcome,
                    activeTransport: active,
                    probe: this.lastProbeResult,
                    profileId: this.lastProfileId,
                    fallbackReason,
                });
            }
        } catch (error) {
            clearTimeout(this.connectionTimeout);
            if (this.failReason) {
                throw this.failReason;
            }
            if (this.retryReason === null && !this.shouldStop) {
                this.logger.error("Unknown error from Simli: " + error);
                await this.connection?.disconnect();
                throw error;
            }
            if (this.retryAttempt >= this.MAX_RETRY_ATTEMPTS) {
                throw new Error("Too Many Retry Attempts Failed to connect");
            }
            if (this.shouldStop) {
                this.shouldStop = false;
                throw new Error("Called Disconnect Before A Connecction succeeded");
            }
            this.logger.error("FAILED: " + error);
            await this.connection?.disconnect();
            const delay = this.retryDelayMs(this.retryAttempt + 1);
            this.logger.info(`Retry ${this.retryAttempt + 1} of ${this.MAX_RETRY_ATTEMPTS} in ${Math.round(delay)} ms`);
            await new Promise((resolve) => setTimeout(resolve, delay));
            if (this.shouldStop) {
                this.shouldStop = false;
                throw new Error("Called Disconnect Before A Connecction succeeded");
            }
            this.retryAttempt += 1;
            const nextMode: WebRTCTransportMode = this.retryAttempt > 2 ? "livekit" : mode;
            this.resetWebRTCConnection(nextMode);
            await this.connectWebRTCWithRetry(nextMode, fallbackReason);
        }
    }

    async start(): Promise<void> {
        if (this.shouldStop) {
            throw new Error("Disconnect Already Called, Can't reuse same SimliClient multiple times create a new SimliClient Object");
        }

        if (this.force_webrtc) {
            sharedAnimateRenderer.prepareForWebRTCFailover();
            await this.startWebRTC(this.transport);
            return;
        }

        // Animate first, then WebRTC with the same session_token
        const fallbackMode: WebRTCTransportMode = this.transport;
        const allowFailover = this.animateOptions.allowFailover !== false;
        try {
            await this.tryAnimate();
            return;
        } catch (err) {
            if (this.shouldStop) {
                this.shouldStop = false;
                throw new Error("Called Disconnect Before A Connecction succeeded");
            }
            const reason = err instanceof Error ? err.message : String(err);
            if (!allowFailover) {
                this.reportFailureWithoutFailover(reason);
                throw err;
            }
            const probe = err instanceof AnimateFallbackError ? err.probe : this.lastProbeResult;
            this.logger.info(`Animate WebGPU unavailable (${reason}) — failing over to ${fallbackMode}`);
            this.emitLocal("fallback", {
                from: "animate",
                to: fallbackMode,
                reason,
                probe,
            });
            await this.startWebRTC(fallbackMode, reason);
        }
    }

    // Before retry n (1, 2, ...): RETRY_BASE_DELAY_MS doubling up to RETRY_MAX_DELAY_MS, so
    // 1, 2, 4, 8, 16, 16 ... s, plus up to RETRY_JITTER more so clients don't retry in lockstep
    private retryDelayMs(n: number): number {
        const delay = Math.min(this.RETRY_BASE_DELAY_MS * 2 ** (n - 1), this.RETRY_MAX_DELAY_MS);
        return delay * (1 + this.RETRY_JITTER * Math.random());
    }

    async stop(): Promise<void> {
        this.shouldStop = true;
        this.telemetry.stopSustained();
        clearTimeout(this.connectionTimeout);
        try {
            this.sourceNode?.disconnect();
            this.audioWorklet?.disconnect();
            this.audioWorkletSink?.disconnect();
        } catch {
            // already disconnected
        }
        this.sourceNode = null;
        this.audioWorklet = null;
        this.audioWorkletSink = null;
        if (this.remoteTrackSink) {
            try {
                this.remoteTrackSink.pause();
                this.remoteTrackSink.srcObject = null;
            } catch {
                // ignore
            }
            this.remoteTrackSink = null;
        }
        if (this.audioContext) {
            if (this.ownsAudioContext) {
                this.audioContext.close().catch(() => {});
            }
            this.audioContext = null;
            this.ownsAudioContext = false;
        }

        const conn = this.connection;
        this.connection = null;
        this.activeTransportMode = null;
        this.started = false;
        await conn?.disconnect();
        this.animateTransport = null;
    }

    private ensureAudioContext(): AudioContext {
        if (!this.audioContext) {
            const AC = window.AudioContext || (window as any).webkitAudioContext;
            this.audioContext = new AC({ sampleRate: 48000 });
            this.ownsAudioContext = true;
        }
        return this.audioContext;
    }

    listenToMediastreamTrack(stream: MediaStreamTrack) {
        const ctx = this.ensureAudioContext();
        const mediaStream = new MediaStream([stream]);
        // Chrome only pulls audio off a remote WebRTC MediaStreamTrack into WebAudio
        // while a (muted) media element is actively playing the MediaStream.
        if (typeof Audio !== "undefined") {
            if (this.remoteTrackSink) {
                try {
                    this.remoteTrackSink.pause();
                    this.remoteTrackSink.srcObject = null;
                } catch {
                    // ignore
                }
            }
            const sink = new Audio();
            sink.srcObject = mediaStream;
            sink.muted = true;
            sink.play().catch(() => {});
            this.remoteTrackSink = sink;
        }
        const source = ctx.createMediaStreamSource(mediaStream);
        this.sourceNode = source;
        this.attachSourceToWorklet(ctx, source);
    }

    listenToAudioElement(audioEl: HTMLAudioElement) {
        const ctx = this.ensureAudioContext();
        const source = ctx.createMediaElementSource(audioEl);
        this.sourceNode = source;
        // No connection to audioContext.destination on purpose: createMediaElementSource
        // reroutes the element's audio into the graph, so leaving the destination
        // unconnected silences the <audio> while samples still flow to Simli.
        this.attachSourceToWorklet(ctx, source);
    }

    private attachSourceToWorklet(
        audioContext: AudioContext,
        source: AudioNode,
    ) {
        audioContext.resume().catch(() => {});
        const blobUrl = URL.createObjectURL(
            new Blob([AudioProcessor(this.audioBufferSize)], {
                type: "application/javascript",
            }),
        );
        audioContext.audioWorklet
            .addModule(blobUrl)
            .finally(() => URL.revokeObjectURL(blobUrl))
            .then(() => {
                if (this.shouldStop || this.audioContext !== audioContext) return;
                this.audioWorklet = new AudioWorkletNode(
                    audioContext,
                    "audio-processor",
                );
                if (this.audioWorklet === null) {
                    throw new Error("SIMLI: AudioWorklet not initialized");
                }
                const mute = audioContext.createGain();
                mute.gain.value = 0;
                this.audioWorkletSink = mute;
                source.connect(this.audioWorklet);
                this.audioWorklet.connect(mute);
                mute.connect(audioContext.destination);
                this.audioWorklet.port.onmessage = (event) => {
                    if (event.data.type === "audioData") {
                        try {
                            this.connection?.signalingConnection.sendAudioData(new Uint8Array(event.data.data.buffer));
                        } catch {
                            // session may have disconnected concurrently
                        }
                    }
                };
            });
    }

    private requireConnection(): BaseTransport {
        if (!this.connection) {
            throw new Error("SimliClient is not connected yet — await start() first");
        }
        return this.connection;
    }

    public ClearBuffer = () => {
        this.requireConnection().signalingConnection.sendSignal("SKIP");
    };

    sendAudioData(audioData: Uint8Array) {
        this.requireConnection().signalingConnection.sendAudioData(audioData);
    }

    sendAudioDataImmediate(audioData: Uint8Array) {
        this.requireConnection().signalingConnection.sendAudioDataImmediate(audioData);
    }

    /**
     * Puts one of your uploaded backgrounds behind the avatar, Trinity-2 faces only,
     * by the id POST /assets/backgrounds returned; null goes back to the avatar's own.
     * It applies a moment later, once loaded, and the last one sent wins. A refusal
     * (not your upload, couldn't load, not Trinity-2) arrives as a "warning" event.
     *
     * Note: In WebGPU Animate mode, backgrounds are composited via pure CSS on the
     * transparent canvas (use `setAnimateBackground(urlOrCss | "default" | null)`).
     */
    setBackground(backgroundId: string | null) {
        this.requireConnection().signalingConnection.sendSignal(`BG_${this.assetId(backgroundId)}`);
    }

    /**
     * Set or clear the pure-CSS background behind the transparent WebGPU canvas:
     * - `"default"`: avatar's own background (`background_{16x9|9x16|1x1}.webp`)
     * - `null` or `"transparent"`: transparent canvas (your own CSS/`<img>`/`<video>` shows through)
     * - image URL or CSS background value (`#000`, `linear-gradient(...)`)
     */
    setAnimateBackground(background: string | null) {
        this.animateOptions.background = background;
        if (this.connection instanceof AnimateTransport) {
            this.connection.setBackground(background);
        } else {
            sharedAnimateRenderer.setBackground(background, {
                faceId: this.animateOptions.faceId,
                bucketBase: this.animateOptions.bucketBase,
                signedUrls: this.animateOptions.signedUrls,
                tokenBackgroundUrl: this.animateOptions.tokenBackgroundUrl,
            });
        }
    }

    /**
     * What the avatar is rendered at on Animate: `"fixed"`, `"auto"` (one picture that
     * fits an element of any shape, also as it's resized) or `{ width, height }`. See
     * `animate.viewport`. WebRTC keeps the size its session started with.
     */
    setAnimateViewport(viewport: AnimateViewport) {
        this.animateOptions.viewport = viewport;
        if (this.connection instanceof AnimateTransport) {
            this.connection.setViewport(viewport);
        }
    }

    /**
     * Lays one of your uploaded foregrounds over the avatar, Trinity-2 faces only,
     * by the id POST /assets/foregrounds returned; null takes it away. Otherwise as
     * setBackground.
     */
    setForeground(foregroundId: string | null) {
        this.requireConnection().signalingConnection.sendSignal(`FG_${this.assetId(foregroundId)}`);
    }

    /**
     * Moves the camera, Trinity-2 faces only: offsets on top of the avatar's own
     * framing. Each call replaces the whole camera, the session's starting one
     * included, so a field left out is neutral and null goes back to the avatar's
     * own framing. It cuts, unless lerpSeconds is above 0: then it glides there over
     * that many seconds, from wherever the camera is now. A value outside its
     * supported range is applied all the same, with a "warning" event; a refusal
     * (not Trinity-2) arrives as one too. Throws on a value that isn't a finite number.
     */
    setCamera(camera: CameraSetting | null, options: { lerpSeconds?: number } = {}) {
        const values = CAMERA_FIELDS.map(([field, neutral]) => this.cameraNumber(field, camera?.[field] ?? neutral));
        // Given, it goes on the wire as is, 0 or less included (a cut), as the Python SDK sends it
        const lerpSeconds = options.lerpSeconds ?? null;
        this.requireConnection().signalingConnection.sendCamera(
            values,
            lerpSeconds === null ? null : this.cameraNumber("lerpSeconds", lerpSeconds),
        );
    }

    // Sent as float32: NaN, infinity and numbers too big for one would have the
    // server refuse the whole camera, so they are refused here, where it's clear why.
    private cameraNumber(name: string, value: number): number {
        if (typeof value !== "number" || !Number.isFinite(Math.fround(value))) {
            throw `Invalid camera ${name} ${value}, expected a finite number`;
        }
        return value;
    }

    private assetId(id: string | null): string {
        if (id === null) {
            return NO_ASSET_ID;
        }
        if (!ASSET_ID_PATTERN.test(id)) {
            throw "Invalid asset id, expected the 36 character id returned by POST /assets";
        }
        return id;
    }
}

export {
    SimliClient,
    generateSimliSessionToken,
    generateIceServers,
    getSimliFaceAssets,
    getSimliBackgroundAsset,
    getSimliForegroundAsset,
    getSimliRendererAsset,
    getSimliAssets,
    Logger,
    LogLevel,
    AnimateFallbackError,
    DEFAULT_ANIMATE_RUNTIME_URL,
    DEFAULT_ANIMATE_RUNTIME_INTEGRITY,
    DEFAULT_ASSETS_ORIGIN,
    DEFAULT_SUSTAINED_INTERVAL_MS,
    DEFAULT_TELEMETRY_ENDPOINT,
    PerfTelemetry,
    resolveAnalyticsEndpoint,
    resolveSustainedAnalyticsEndpoint,
};
export type {
    SimliClientOptions,
    AnimateFailureOptions,
    SessionTokenInput,
    SimliSessionRequest,
    SimliSessionToken,
    SimliFaceAssetsResponse,
    SimliBackgroundAssetResponse,
    SimliForegroundAssetResponse,
    SimliRendererAssetResponse,
    SimliAssetsBatchRequest,
    SimliAssetsBatchResponse,
    CameraSetting,
    TransportMode,
    ActiveTransport,
    WebRTCTransportMode,
    PrepareOptions,
    AnimateOptions,
    ResolutionSize,
    AnimateViewport,
    AvatarLoadInfo,
    LoadAvatarOptions,
    AvatarPreload,
    PrepareResult,
    LoadAvatarResult,
    WebGPUProbeSummary,
    WebGPUProbeOptions,
    WebGPUEngineOptions,
    WebGPUEngineStats,
    WebGPULiveOptions,
    WebGPUDeviceProfile,
    TrinityWebGPURuntime,
    TelemetryOptions,
    PerfTelemetryPayload,
    SustainedPerfSnapshot,
    SustainedPerfSample,
    TelemetryOutcome,
    FallbackReasonCode,
};
