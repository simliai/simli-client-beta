// Animate Protocol v2 session (Option A + Burst Speech Tied to BS:):
//
// Wire contract on `/compose/animate?v=2`:
//   - Idle / silent frames: server sends ONLY `BS:` at 25 Hz (no silent `A:` bytes).
//     Client renders idle `BS:` immediately when no speech audio is active.
//   - Speech frames: server runs a 40 ms wire pacer sending up to 200 ms
//     (5 frames = 6,400 B PCM16LE) coalesced `A:` chunks followed immediately
//     by their 1..5 tied `BS:` rows (up to 5x real-time pre-buffering without
//     overwhelming the wire). Client schedules each coalesced `A:` chunk as one
//     contiguous `AudioBufferSourceNode` onto the `AudioContext` clock and locks
//     each tied `BS:` row to `playAt + k * 0.04s`, guaranteeing zero A/V drift
//     and zero audio stutter.
//   - Barge-in / SKIP: client `interrupt()` / `playImmediate()` or server
//     `SKIP:<gen>` / `SKIP_ACK:<gen>` fades out the active `GainNode` over 5 ms,
//     stops queued sources, drops buffered `BS:` from `< gen`, and starts the
//     new generation cleanly.

import type {
    LiveSessionLike,
    TrinityEngineLike,
    TrinityWebGPURuntime,
} from "./trinity-types";

const SAMPLE_RATE = 16000;
const HOP_SAMPLES = 640; // 40 ms @ 16 kHz
const FRAME_BYTES = HOP_SAMPLES * 2; // 1280 B PCM16LE per 40 ms frame
const HOP_S = HOP_SAMPLES / SAMPLE_RATE; // 0.04 s
// Default 80 ms turn-onset micro-lead absorbs 100 ms real-time speech-to-speech
// delta cadences (e.g. GPT-Live 24 kHz -> 16 kHz) without audible startup gaps.
const DEFAULT_START_LEAD_MS = 80;
const DEFAULT_CROSSFADE_FRAMES = 6; // 6 x 40 ms = 240 ms smooth cubic pose blend on SKIP
const FLUSH_FADE_S = 0.005; // 5 ms gain ramp on SKIP to prevent clicks
const PARAM_FLOATS = 598;
const MAX_PENDING_SLOTS = 375;
const PING_INTERVAL_MS = 15_000;

export interface DecodedAudioChunk {
    audioIndex: number;
    skipGen: number;
    part: number;
    pcm: Uint8Array;
}

export interface DecodedBSRow {
    audioIndex: number;
    skipGen: number;
    count: number;
    dtype: number;
    row: Float32Array;
}

export interface ParsedContract {
    protocolVersion: number;
    count: number;
    dtype: string;
    bodyMotion: string;
    layout: Array<{ name: string; offset: number; size: number }>;
    rendererHints?: { neckBlend?: number; lidFade?: boolean; watermarkRequired?: boolean };
    restRow?: number[];
    watermarkResidual?: unknown;
}

export interface AudioBufferLike {
    getChannelData(channel: number): Float32Array;
}

export interface AudioBufferSourceNodeLike {
    buffer: AudioBufferLike | null;
    onended: (() => void) | null;
    connect(destination: unknown): void;
    disconnect?(): void;
    start(when?: number): void;
    stop(when?: number): void;
}

export interface GainNodeLike {
    gain: {
        value: number;
        setValueAtTime?(value: number, startTime: number): void;
        linearRampToValueAtTime?(value: number, endTime: number): void;
    };
    connect(destination: unknown): void;
    disconnect?(): void;
}

export interface AudioContextLike {
    readonly currentTime: number;
    readonly state?: string;
    readonly sampleRate?: number;
    readonly destination: unknown;
    readonly outputLatency?: number;
    readonly baseLatency?: number;
    createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike;
    createBufferSource(): AudioBufferSourceNodeLike;
    createGain(): GainNodeLike;
    resume?(): Promise<void>;
    close?(): Promise<void>;
}

export interface AnimateV2Stats {
    protocolVersion: number;
    speechFrames: number;
    idleFrames: number;
    audioChunks: number;
    flushes: number;
    timelineDepth: number;
    bufferedAudioMs: number;
    minSkipGen: number;
}

export interface AnimateV2SessionOptions {
    engine: TrinityEngineLike;
    runtime?: Partial<TrinityWebGPURuntime>;
    faceId: string;
    styleId?: string;
    tokenProvider: (faceId: string, styleId: string | undefined) => Promise<string>;
    audioContext?: AudioContextLike;
    /** Optional AudioNode output (e.g. MediaStreamAudioDestinationNode attached to audioElement). */
    audioDestination?: unknown;
    webSocket?: (url: string) => WebSocket;
    interpolate?: boolean;
    avOffsetMs?: number;
    /** Turn-onset audio scheduling lead in ms (default 80 ms; adapts up to 360 ms on WAN spikes). */
    startLeadMs?: number;
    /** Smooth cubic pose crossfade duration in 40 ms frames after SKIP (default 6 = 240 ms; 0 disables). */
    crossfadeFrames?: number;
    /** Outbound PCM16LE chunking interval in ms (ignored in v2; audio is sent immediately). */
    chunkMs?: number;
    onLog?: (line: string) => void;
    /** Optional custom frame pump driver (defaults to requestAnimationFrame / setInterval). */
    schedulePump?: (cb: () => void) => () => void;
}

interface PendingSlot {
    skipGen: number;
    audioIndex: number;
    p0?: Uint8Array;
    p1?: Uint8Array;
    row?: Float32Array;
}

interface PendingBatch {
    skipGen: number;
    startAudioIndex: number;
    frameCount: number;
    pcm: Uint8Array;
    rows: Array<Float32Array | undefined>;
    received: number;
}

interface PendingBatchSlot {
    batch: PendingBatch;
    offset: number;
}

interface TimelineEntry {
    playAt: number;
    audioIndex: number;
    skipGen: number;
    vec: Float32Array;
    idle: boolean;
}

export function withProtocolV2(url: string): string {
    try {
        const parsed = new URL(url);
        parsed.searchParams.set("v", "2");
        return parsed.toString();
    } catch {
        const sep = url.includes("?") ? "&" : "?";
        return `${url}${sep}v=2`;
    }
}

export function decodeAnimateAudio(bytes: Uint8Array): DecodedAudioChunk | null {
    // Protocol v1/v2 A: header: "A:" (2) + u32 audio_index (4) + u16 skip_gen (2) + u8 part (1) = 9 B
    if (bytes.byteLength < 9 || bytes[0] !== 0x41 || bytes[1] !== 0x3a) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
        audioIndex: dv.getUint32(2, true),
        skipGen: dv.getUint16(6, true),
        part: dv.getUint8(8),
        pcm: bytes.subarray(9),
    };
}

export function decodeAnimateBS(bytes: Uint8Array): DecodedBSRow | null {
    // Protocol v1/v2 BS: header: "BS:" (3) + u32 audio_index (4) + u16 skip_gen (2) + u16 count (2) + u8 dtype (1) = 12 B
    if (bytes.byteLength < 12 || bytes[0] !== 0x42 || bytes[1] !== 0x53 || bytes[2] !== 0x3a) {
        return null;
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const audioIndex = dv.getUint32(3, true);
    const skipGen = dv.getUint16(7, true);
    const count = dv.getUint16(9, true);
    const dtype = dv.getUint8(11);
    if (dtype !== 0 || bytes.byteLength < 12 + count * 4) return null;
    const row = new Float32Array(count);
    for (let i = 0; i < count; i++) {
        row[i] = dv.getFloat32(12 + i * 4, true);
    }
    return { audioIndex, skipGen, count, dtype, row };
}

export function parseAnimateContract(bytes: Uint8Array): ParsedContract | null {
    // "CONTRACT:" = 9 ASCII bytes
    if (
        bytes.byteLength < 10 ||
        bytes[0] !== 0x43 ||
        bytes[1] !== 0x4f ||
        bytes[2] !== 0x4e ||
        bytes[3] !== 0x54 ||
        bytes[4] !== 0x52 ||
        bytes[5] !== 0x41 ||
        bytes[6] !== 0x43 ||
        bytes[7] !== 0x54 ||
        bytes[8] !== 0x3a
    ) {
        return null;
    }
    const text = new TextDecoder().decode(bytes.subarray(9));
    try {
        const raw = JSON.parse(text) as Partial<ParsedContract>;
        return {
            protocolVersion: raw.protocolVersion ?? 2,
            count: raw.count ?? PARAM_FLOATS,
            dtype: raw.dtype ?? "float32",
            bodyMotion: raw.bodyMotion ?? "server",
            layout: Array.isArray(raw.layout) ? raw.layout : [],
            rendererHints: raw.rendererHints,
            restRow: Array.isArray(raw.restRow) ? raw.restRow : undefined,
            watermarkResidual: raw.watermarkResidual,
        };
    } catch {
        return null;
    }
}

function isStaleGen(gen: number, minGen: number): boolean {
    const diff = (gen - minGen) & 0xffff;
    return diff >= 0x8000;
}

export class AnimateV2Session implements LiveSessionLike {
    private readonly opts: AnimateV2SessionOptions;
    private readonly events = new Map<string, Set<(...args: any[]) => void>>();

    private ws: WebSocket | null = null;
    private ctx: AudioContextLike | null = null;
    private ownsCtx = false;
    private activeGain: GainNodeLike | null = null;
    private activeSources = new Set<AudioBufferSourceNodeLike>();
    private upsampler: { push(bytes: Uint8Array): Float32Array; reset(): void } | null = null;
    private stopPump: (() => void) | null = null;
    private statsTimer: ReturnType<typeof setInterval> | null = null;
    private pingTimer: ReturnType<typeof setInterval> | null = null;

    private started = false;
    private stopped = false;
    private firstFrameEmitted = false;
    private closingReason = "";
    private outboundQueue: Uint8Array[] = [];

    private minSkipGen = 0;
    private scheduleCursor = 0;
    private lastSpeechArrivalMs = -Infinity;
    private adaptiveLeadMs: number;
    private cleanSpeechWindows = 0;
    private windowUnderruns = 0;
    private underruns = 0;
    private pendingSlots = new Map<string, PendingSlot>();
    private pendingBatches = new Map<string, PendingBatchSlot>();
    private speechTimeline: TimelineEntry[] = [];
    private interpBuf = new Float32Array(PARAM_FLOATS);
    private lastCommitted = new Float32Array(PARAM_FLOATS);
    private hasCommitted = false;
    private readonly crossfadeFrames: number;
    private readonly fadeDurationMs: number;
    private fadeArmed = false;
    private fadeStartMs = 0;
    private fadeStep = 0;
    private fadeFrom = new Float32Array(PARAM_FLOATS);
    private fadeTarget = new Float32Array(PARAM_FLOATS);
    private hasFadeTarget = false;
    private fadeBuf = new Float32Array(PARAM_FLOATS);

    private mapper: { teeth: boolean; drive(row: Float32Array, dst: Float32Array, tick: number): void } | null = null;
    private contractTeeth = true;
    private tickCounter = 0;
    private negotiatedVersion = 2;

    private speechFrames = 0;
    private idleFrames = 0;
    private audioChunks = 0;
    private flushes = 0;
    private lastStatsFrames = 0;
    private lastStatsAt = 0;

    constructor(opts: AnimateV2SessionOptions) {
        this.opts = opts;
        this.adaptiveLeadMs = Math.max(0, opts.startLeadMs ?? DEFAULT_START_LEAD_MS);
        const cf = opts.crossfadeFrames === undefined ? DEFAULT_CROSSFADE_FRAMES : Math.max(0, Math.floor(opts.crossfadeFrames));
        this.crossfadeFrames = cf;
        this.fadeDurationMs = cf * 40;
    }

    /** Real WebGPU engines commit server poses and emit `firstFrame` so canvas reveal waits for pose 0. */
    get emitsFirstFrame(): boolean {
        return typeof this.opts.engine.commit === "function";
    }

    on(event: string, cb: (...args: any[]) => void): () => void {
        if (!this.events.has(event)) this.events.set(event, new Set());
        this.events.get(event)!.add(cb);
        return () => this.events.get(event)?.delete(cb);
    }

    off(event: string, cb: (...args: any[]) => void): void {
        this.events.get(event)?.delete(cb);
    }

    private emit(event: string, ...args: any[]): void {
        this.events.get(event)?.forEach((cb) => cb(...args));
    }

    private log(line: string): void {
        this.opts.onLog?.(line);
    }

    private emitFirstFrame(): void {
        if (this.firstFrameEmitted || this.stopped) return;
        this.firstFrameEmitted = true;
        this.emit("firstFrame");
    }

    get stats(): AnimateV2Stats {
        const now = this.ctx?.currentTime ?? 0;
        return {
            protocolVersion: this.negotiatedVersion,
            speechFrames: this.speechFrames,
            idleFrames: this.idleFrames,
            audioChunks: this.audioChunks,
            flushes: this.flushes,
            timelineDepth: this.speechTimeline.length,
            bufferedAudioMs: Math.max(0, Math.round((this.scheduleCursor - now) * 1000)),
            minSkipGen: this.minSkipGen,
        };
    }

    private ensureAudioContext(): AudioContextLike | null {
        if (this.ctx) return this.ctx;
        if (this.opts.audioContext) {
            this.ctx = this.opts.audioContext;
            this.ownsCtx = false;
        } else if (typeof AudioContext !== "undefined") {
            this.ctx = new AudioContext({ sampleRate: 48000 }) as unknown as AudioContextLike;
            this.ownsCtx = true;
        } else {
            return null;
        }
        const dest = this.opts.audioDestination ?? this.ctx.destination;
        this.activeGain = this.ctx.createGain();
        this.activeGain.gain.value = 1;
        this.activeGain.connect(dest);
        const sr = this.ctx.sampleRate;
        if (sr && sr !== SAMPLE_RATE && this.opts.runtime?.StreamUpsampler) {
            this.upsampler = new this.opts.runtime.StreamUpsampler(sr, SAMPLE_RATE);
        }
        return this.ctx;
    }

    async resumeAudio(): Promise<void> {
        const ctx = this.ensureAudioContext();
        if (ctx?.resume && ctx.state === "suspended") {
            await ctx.resume();
        }
    }

    async start(): Promise<void> {
        this.stopped = false;
        this.started = false;
        this.firstFrameEmitted = false;
        this.ensureAudioContext();

        const rawUrl = await this.opts.tokenProvider(this.opts.faceId, this.opts.styleId);
        const wsUrl = withProtocolV2(rawUrl);
        const createWs = this.opts.webSocket ?? ((u: string) => new WebSocket(u));

        await new Promise<void>((resolve, reject) => {
            const ws = createWs(wsUrl);
            ws.binaryType = "arraybuffer";
            this.ws = ws;
            let settled = false;

            const onOpen = () => {
                const safeUrl = wsUrl.replace(/([?&]session_token=)[^&]+/i, "$1REDACTED");
                this.log(`animate v2: connected (${safeUrl})`);
                try {
                    ws.send(`HELLO:${JSON.stringify({ protocolVersion: 2 })}`);
                } catch {
                    // ignore
                }
                if (!settled) {
                    settled = true;
                    resolve();
                }
            };
            const onError = () => {
                const err = new Error("Animate v2 WebSocket error");
                this.emit("error", err);
                if (!settled) {
                    settled = true;
                    reject(err);
                }
            };
            const onClose = () => {
                if (this.ws === ws) {
                    this.ws = null;
                }
                if (!this.stopped) {
                    this.emit("ended", {
                        reason: this.closingReason || "CLOSED",
                        fallback: false,
                    });
                }
            };
            const onMessage = (evt: MessageEvent) => {
                if (this.stopped) return;
                if (typeof evt.data === "string") {
                    this.handleText(evt.data);
                } else if (evt.data instanceof ArrayBuffer) {
                    this.handleBinary(new Uint8Array(evt.data));
                } else if (ArrayBuffer.isView(evt.data)) {
                    const view = evt.data as ArrayBufferView;
                    this.handleBinary(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
                } else if (typeof Blob !== "undefined" && evt.data instanceof Blob) {
                    evt.data.arrayBuffer().then((buf) => {
                        if (!this.stopped) this.handleBinary(new Uint8Array(buf));
                    }).catch(() => {});
                }
            };

            ws.addEventListener("open", onOpen);
            ws.addEventListener("error", onError);
            ws.addEventListener("close", onClose);
            ws.addEventListener("message", onMessage);
        });

        this.startPump();
        this.startStatsAndKeepalive();
    }

    stop(): void {
        if (this.stopped) return;
        this.stopped = true;
        if (this.stopPump) {
            this.stopPump();
            this.stopPump = null;
        }
        if (this.statsTimer) {
            clearInterval(this.statsTimer);
            this.statsTimer = null;
        }
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
        this.flushAudioAndTimeline(this.minSkipGen);
        if (this.ws) {
            try {
                if (this.ws.readyState === 1) {
                    this.ws.send("DONE");
                }
            } catch {
                // ignore
            }
            try {
                this.ws.close();
            } catch {
                // ignore
            }
            this.ws = null;
        }
        if (this.ownsCtx && this.ctx?.close) {
            this.ctx.close().catch(() => {});
        }
        this.ctx = null;
        this.activeGain = null;
        this.upsampler = null;
        this.outboundQueue = [];
    }

    pushAudio(pcm: Int16Array | Uint8Array): void {
        if (this.stopped) return;
        const bytes = pcm instanceof Uint8Array
            ? pcm
            : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        if (!bytes.byteLength) return;
        if (this.started && this.ws && this.ws.readyState === 1) {
            this.ws.send(bytes);
        } else {
            this.outboundQueue.push(bytes.slice());
        }
    }

    endTurn(): void {
        // No outbound chunk buffering in v2; bytes are sent immediately on pushAudio().
    }

    playImmediate(pcm: Int16Array | Uint8Array): void {
        if (this.stopped) return;
        const bytes = pcm instanceof Uint8Array
            ? pcm
            : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        this.outboundQueue = [];
        const nextGen = (this.minSkipGen + 1) & 0xffff;
        this.flushAudioAndTimeline(nextGen);
        if (this.ws && this.ws.readyState === 1) {
            const prefix = new TextEncoder().encode("PLAY_IMMEDIATE");
            const msg = new Uint8Array(prefix.byteLength + bytes.byteLength);
            msg.set(prefix, 0);
            msg.set(bytes, prefix.byteLength);
            this.ws.send(msg);
        }
    }

    interrupt(): void {
        if (this.stopped) return;
        this.outboundQueue = [];
        const nextGen = (this.minSkipGen + 1) & 0xffff;
        this.flushAudioAndTimeline(nextGen);
        if (this.ws && this.ws.readyState === 1) {
            this.ws.send("SKIP");
        }
    }

    /** Flush all buffered speech audio (with a 5 ms click-free gain ramp) and
     *  drop queued BS: rows from generations older than `newGen`. */
    flushAudioAndTimeline(newGen: number): void {
        const g = newGen & 0xffff;
        if (!isStaleGen(g, this.minSkipGen)) {
            this.minSkipGen = g;
        }
        this.flushes += 1;

        for (const [key, slot] of this.pendingSlots) {
            if (isStaleGen(slot.skipGen, this.minSkipGen)) {
                this.pendingSlots.delete(key);
            }
        }
        for (const [key, entry] of this.pendingBatches) {
            if (isStaleGen(entry.batch.skipGen, this.minSkipGen)) {
                this.pendingBatches.delete(key);
            }
        }
        this.speechTimeline = this.speechTimeline.filter(
            (e) => !isStaleGen(e.skipGen, this.minSkipGen),
        );
        this.scheduleCursor = 0;
        this.lastSpeechArrivalMs = -Infinity;
        this.upsampler?.reset();
        this.armCrossfade();

        if (this.ctx) {
            const now = this.ctx.currentTime;
            const oldGain = this.activeGain;
            if (oldGain) {
                if (oldGain.gain.setValueAtTime && oldGain.gain.linearRampToValueAtTime) {
                    oldGain.gain.setValueAtTime(oldGain.gain.value, now);
                    oldGain.gain.linearRampToValueAtTime(0, now + FLUSH_FADE_S);
                } else {
                    oldGain.gain.value = 0;
                }
            }
            for (const src of this.activeSources) {
                try {
                    src.stop(now + FLUSH_FADE_S + 0.001);
                } catch {
                    // already stopped
                }
            }
            this.activeSources.clear();
            const dest = this.opts.audioDestination ?? this.ctx.destination;
            const freshGain = this.ctx.createGain();
            freshGain.gain.value = 1;
            freshGain.connect(dest);
            this.activeGain = freshGain;
        }
    }

    private armCrossfade(): void {
        if (!this.hasCommitted || this.crossfadeFrames <= 0) return;
        this.fadeFrom.set(this.lastCommitted);
        this.fadeArmed = true;
        this.fadeStartMs = 0;
        this.fadeStep = 0;
        this.hasFadeTarget = false;
    }

    private commitPose(target: Float32Array, fromPump = false): void {
        const len = Math.min(PARAM_FLOATS, target.length);
        let out = target;
        if (this.fadeArmed) {
            const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (!fromPump) {
                this.fadeTarget.set(target.subarray(0, len), 0);
                this.hasFadeTarget = true;
                this.fadeStep += 1;
                if (this.fadeStartMs === 0) {
                    this.fadeStartMs = nowMs;
                }
            }
            const elapsed = this.fadeStartMs > 0 ? Math.max(0, nowMs - this.fadeStartMs) : 0;
            const t = elapsed > 1
                ? Math.min(1, elapsed / this.fadeDurationMs)
                : Math.min(1, Math.max(0, this.fadeStep - 1) / this.crossfadeFrames);
            if (t >= 1) {
                this.fadeArmed = false;
                this.fadeStartMs = 0;
                this.hasFadeTarget = false;
            } else {
                const w = t * t * (3 - 2 * t);
                const iw = 1 - w;
                for (let i = 0; i < len; i++) {
                    this.fadeBuf[i] = this.fadeFrom[i] * iw + target[i] * w;
                }
                out = this.fadeBuf;
            }
        }
        this.lastCommitted.set(out.subarray(0, len), 0);
        this.hasCommitted = true;
        this.opts.engine.commit?.(out, this.contractTeeth);
        this.emitFirstFrame();
    }

    /** Advance the audio-clock timeline once (exposed for deterministic unit tests). */
    pumpTimeline(): boolean {
        if (!this.speechTimeline.length) {
            if (this.fadeArmed && this.hasFadeTarget && this.fadeStartMs > 0) {
                this.commitPose(this.fadeTarget, true);
                return true;
            }
            return false;
        }
        const ctx = this.ctx;
        const latencyS = ctx ? (ctx.outputLatency || 0) + (ctx.baseLatency || 0) : 0;
        const offsetS = (this.opts.avOffsetMs ?? 0) / 1000;
        const nowAud = (ctx ? ctx.currentTime : 0) - latencyS + offsetS;

        // Find latest entry with playAt <= nowAud.
        let idx = -1;
        for (let i = 0; i < this.speechTimeline.length; i++) {
            if (this.speechTimeline[i].playAt <= nowAud) {
                idx = i;
            } else {
                break;
            }
        }
        if (idx < 0) {
            if (this.fadeArmed && this.hasFadeTarget && this.fadeStartMs > 0) {
                this.commitPose(this.fadeTarget, true);
                return true;
            }
            return false;
        }

        const a = this.speechTimeline[idx];
        const b = this.speechTimeline[idx + 1];
        const interpolate = this.opts.interpolate !== false;
        if (interpolate && b && !a.idle && !b.idle && b.playAt > a.playAt && b.playAt - a.playAt <= 0.12) {
            const t = Math.max(0, Math.min(1, (nowAud - a.playAt) / (b.playAt - a.playAt)));
            const va = a.vec;
            const vb = b.vec;
            const len = Math.min(this.interpBuf.length, va.length, vb.length);
            for (let i = 0; i < len; i++) {
                this.interpBuf[i] = va[i] + (vb[i] - va[i]) * t;
            }
            this.commitPose(this.interpBuf, false);
        } else {
            this.commitPose(a.vec, false);
        }

        if (idx > 0) {
            this.speechTimeline.splice(0, idx);
        }
        // Once past the final entry by one hop, clear it so idle frames commit immediately.
        if (this.speechTimeline.length === 1 && nowAud >= this.speechTimeline[0].playAt + HOP_S) {
            this.speechTimeline.length = 0;
        }
        return true;
    }

    private startPump(): void {
        if (this.opts.schedulePump) {
            this.stopPump = this.opts.schedulePump(() => this.pumpTimeline());
            return;
        }
        if (typeof requestAnimationFrame === "function") {
            let active = true;
            let rafId = 0;
            const step = () => {
                if (!active) return;
                this.pumpTimeline();
                rafId = requestAnimationFrame(step);
            };
            rafId = requestAnimationFrame(step);
            this.stopPump = () => {
                active = false;
                if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
            };
            return;
        }
        const timer = setInterval(() => this.pumpTimeline(), 16);
        this.stopPump = () => clearInterval(timer);
    }

    private startStatsAndKeepalive(): void {
        const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
        this.lastStatsAt = nowMs();
        this.lastStatsFrames = this.speechFrames + this.idleFrames;
        if (!this.opts.schedulePump) {
            this.statsTimer = setInterval(() => {
                if (this.stopped) return;
                const t = nowMs();
                const dtS = Math.max(0.1, (t - this.lastStatsAt) / 1000);
                const total = this.speechFrames + this.idleFrames;
                const rowsPerSec = (total - this.lastStatsFrames) / dtS;
                this.lastStatsFrames = total;
                this.lastStatsAt = t;
                const s = this.stats;
                const baseLead = Math.max(0, this.opts.startLeadMs ?? DEFAULT_START_LEAD_MS);
                if (this.windowUnderruns > 0) {
                    this.cleanSpeechWindows = 0;
                    this.windowUnderruns = 0;
                } else if (this.adaptiveLeadMs > baseLead) {
                    this.cleanSpeechWindows++;
                    if (this.cleanSpeechWindows >= 10) {
                        this.cleanSpeechWindows = 0;
                        this.adaptiveLeadMs = Math.max(baseLead, this.adaptiveLeadMs - 20);
                    }
                }
                this.emit("stats", {
                    rowsPerSec,
                    queue: s.timelineDepth,
                    primeTarget: Math.round(this.adaptiveLeadMs / 40),
                    served: total,
                    starved: this.underruns,
                    droppedOpening: 0,
                    caughtUp: 0,
                    capped: 0,
                    onsetMs: 0,
                    protocolVersion: s.protocolVersion,
                    speechFrames: s.speechFrames,
                    idleFrames: s.idleFrames,
                    bufferedAudioMs: s.bufferedAudioMs,
                });
            }, 1000);
            this.pingTimer = setInterval(() => {
                if (this.stopped || !this.ws || this.ws.readyState !== 1) return;
                try {
                    this.ws.send("ping");
                } catch {
                    // ignore
                }
            }, PING_INTERVAL_MS);
        }
    }

    private handleText(msg: string): void {
        if (msg === "START" || msg.startsWith("START:")) {
            this.started = true;
            this.emit("state", "started");
            for (const queued of this.outboundQueue.splice(0)) {
                if (this.ws && this.ws.readyState === 1) {
                    this.ws.send(queued);
                }
            }
            return;
        }
        if (msg.startsWith("HELLO_ACK:")) {
            try {
                const ack = JSON.parse(msg.slice(10)) as { protocolVersion?: number };
                if (typeof ack.protocolVersion === "number") {
                    this.negotiatedVersion = ack.protocolVersion;
                    this.log(`animate v2: negotiated protocol v${this.negotiatedVersion}`);
                }
            } catch {
                // ignore
            }
            return;
        }
        if (msg.startsWith("SKIP:") || msg.startsWith("SKIP_ACK:")) {
            const genStr = msg.slice(msg.indexOf(":") + 1).trim();
            const gen = parseInt(genStr, 10);
            if (Number.isFinite(gen)) {
                const g = gen & 0xffff;
                // Only flush when the server advances past our current
                // generation: local interrupt()/playImmediate() already bumped
                // minSkipGen and flushed, so a concurrent SKIP_ACK or a late
                // SKIP from an earlier barge-in must never wipe newer audio.
                if (g !== this.minSkipGen && !isStaleGen(g, this.minSkipGen)) {
                    this.flushAudioAndTimeline(g);
                }
            }
            return;
        }
        if (msg.startsWith("SPEAK")) {
            this.emit("speaking", true);
            return;
        }
        if (msg.startsWith("SILENT")) {
            this.emit("speaking", false);
            return;
        }
        if (msg.startsWith("CLOSING REASON:")) {
            this.closingReason = msg.slice(15).trim();
            return;
        }
        if (msg.startsWith("ERROR:")) {
            this.emit("error", new Error(msg));
            return;
        }
        if (msg === "STOP") {
            this.emit("ended", { reason: this.closingReason || "STOP", fallback: false });
            this.stop();
        }
    }

    private handleBinary(bytes: Uint8Array): void {
        const contract = parseAnimateContract(bytes);
        if (contract) {
            this.onContract(bytes, contract);
            return;
        }
        const audio = decodeAnimateAudio(bytes);
        if (audio) {
            this.onAudio(audio);
            return;
        }
        const bs = decodeAnimateBS(bytes);
        if (bs) {
            this.onBS(bs);
        }
    }

    private onContract(rawBytes: Uint8Array, contract: ParsedContract): void {
        this.negotiatedVersion = contract.protocolVersion || 2;
        if (this.opts.runtime?.parseContract && this.opts.runtime?.buildMapper) {
            const parsed = this.opts.runtime.parseContract(rawBytes);
            this.mapper = this.opts.runtime.buildMapper(contract.count, parsed, (s) => this.log(s));
            this.contractTeeth = this.mapper?.teeth ?? true;
        } else {
            this.mapper = null;
            this.contractTeeth = contract.layout.some((b) => b.name === "teeth_cm") || contract.count >= PARAM_FLOATS;
        }
        if (contract.restRow && contract.restRow.length === contract.count) {
            this.opts.engine.setRestRow?.(Float32Array.from(contract.restRow));
        }
        if (contract.rendererHints) {
            if (typeof contract.rendererHints.neckBlend === "number") {
                this.opts.engine.setNeckBlend?.(contract.rendererHints.neckBlend);
            }
            if (typeof contract.rendererHints.lidFade === "boolean") {
                this.opts.engine.setLidFade?.(contract.rendererHints.lidFade);
            }
        }
        if (contract.watermarkResidual && this.opts.runtime?.decodeWatermarkResidual) {
            this.opts.runtime.decodeWatermarkResidual(contract.watermarkResidual).then((wm) => {
                if (wm && !this.stopped) {
                    this.opts.engine.setWatermarkResidual?.(wm.data, wm.scale, wm.strength, wm.maxDelta);
                }
            }).catch(() => {});
        }
        this.opts.engine.setLive(true);
    }

    private mapRow(row: Float32Array): Float32Array {
        const dst = this.opts.engine.restParams
            ? this.opts.engine.restParams()
            : new Float32Array(Math.max(PARAM_FLOATS, row.length));
        if (this.mapper) {
            this.mapper.drive(row, dst, this.tickCounter++);
        } else {
            dst.set(row.subarray(0, Math.min(row.length, dst.length)), 0);
            this.tickCounter++;
        }
        return dst;
    }

    private onAudio(chunk: DecodedAudioChunk): void {
        if (isStaleGen(chunk.skipGen, this.minSkipGen)) return;
        this.audioChunks += 1;

        // Protocol v2 coalesced speech chunk: 1..5 frames (40..200 ms,
        // 1,280..6,400 B PCM16LE) with part === 0, tied to its N following BS: rows.
        if (
            chunk.part === 0 &&
            chunk.pcm.byteLength >= FRAME_BYTES &&
            chunk.pcm.byteLength % FRAME_BYTES === 0
        ) {
            const frameCount = chunk.pcm.byteLength / FRAME_BYTES;
            const batch: PendingBatch = {
                skipGen: chunk.skipGen,
                startAudioIndex: chunk.audioIndex,
                frameCount,
                pcm: chunk.pcm,
                rows: new Array<Float32Array | undefined>(frameCount),
                received: 0,
            };
            for (let k = 0; k < frameCount; k++) {
                const idx = (chunk.audioIndex + k * HOP_SAMPLES) >>> 0;
                const slotKey = `${chunk.skipGen}:${idx}`;
                const existing = this.pendingSlots.get(slotKey);
                if (existing?.row) {
                    this.pendingSlots.delete(slotKey);
                    batch.rows[k] = existing.row;
                    batch.received += 1;
                } else {
                    this.pendingBatches.set(slotKey, { batch, offset: k });
                }
            }
            if (batch.received === batch.frameCount) {
                this.scheduleSpeechBatch(batch);
            }
            this.trimPendingBatches();
            return;
        }

        // Legacy/single-frame 20 ms split A: (part 0 + part 1).
        const key = `${chunk.skipGen}:${chunk.audioIndex}`;
        let slot = this.pendingSlots.get(key);
        if (!slot) {
            slot = { skipGen: chunk.skipGen, audioIndex: chunk.audioIndex };
            this.pendingSlots.set(key, slot);
        }
        if (chunk.part === 0) slot.p0 = chunk.pcm;
        else if (chunk.part === 1) slot.p1 = chunk.pcm;

        if (slot.p0 && slot.p1 && slot.row) {
            this.pendingSlots.delete(key);
            this.scheduleSpeechFrame(slot.skipGen, slot.audioIndex, slot.p0, slot.p1, slot.row);
        }
        this.trimPendingSlots();
    }

    private onBS(bs: DecodedBSRow): void {
        if (isStaleGen(bs.skipGen, this.minSkipGen)) return;
        const key = `${bs.skipGen}:${bs.audioIndex}`;

        const batchSlot = this.pendingBatches.get(key);
        if (batchSlot) {
            this.pendingBatches.delete(key);
            const { batch, offset } = batchSlot;
            if (batch.rows[offset] === undefined) {
                batch.rows[offset] = bs.row;
                batch.received += 1;
            }
            if (batch.received === batch.frameCount) {
                this.scheduleSpeechBatch(batch);
            }
            return;
        }

        const slot = this.pendingSlots.get(key);

        if (slot && slot.p0 && slot.p1) {
            // Single-frame speech: A: part 0 + A: part 1 arrived right before BS:.
            this.pendingSlots.delete(key);
            this.scheduleSpeechFrame(bs.skipGen, bs.audioIndex, slot.p0, slot.p1, bs.row);
            return;
        }
        if (slot && (slot.p0 || slot.p1)) {
            // Partial A: already seen for this index; wait for the other part.
            slot.row = bs.row;
            this.trimPendingSlots();
            return;
        }

        // Option A idle/silent frame: no A: was sent for this audio_index.
        this.idleFrames += 1;
        const vec = this.mapRow(bs.row);
        const now = this.ctx?.currentTime ?? 0;
        const speechPlaying = this.ctx !== null && (this.scheduleCursor > now || this.speechTimeline.length > 0);
        if (speechPlaying) {
            const lastEnd = this.speechTimeline.length
                ? this.speechTimeline[this.speechTimeline.length - 1].playAt + HOP_S
                : this.scheduleCursor;
            const idlePlayAt = Math.max(this.scheduleCursor, lastEnd);
            this.speechTimeline.push({
                playAt: idlePlayAt,
                audioIndex: bs.audioIndex,
                skipGen: bs.skipGen,
                vec,
                idle: true,
            });
            // Advance scheduleCursor across the Option A silent hop so the next
            // speech burst doesn't erase the pause or overlap queued idle BS: rows.
            this.scheduleCursor = idlePlayAt + HOP_S;
            this.upsampler?.reset();
        } else {
            this.commitPose(vec, false);
        }
    }

    private scheduleSpeechBatch(batch: PendingBatch): void {
        const rows = batch.rows as Float32Array[];
        this.speechFrames += batch.frameCount;
        const vecs = rows.map((row) => this.mapRow(row));
        const ctx = this.ensureAudioContext();
        if (!ctx || !this.activeGain) {
            if (vecs.length) {
                this.commitPose(vecs[vecs.length - 1], false);
            }
            return;
        }
        if (ctx.resume && ctx.state === "suspended") {
            ctx.resume().catch(() => {});
        }

        const now = ctx.currentTime;
        const wallNow = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (this.lastSpeechArrivalMs > -Infinity) {
            const dtMs = wallNow - this.lastSpeechArrivalMs;
            // Observe mid-speech WAN arrival spikes (65..1500 ms) and raise adaptive lead
            // up to 360 ms so future stalls ride smoothly without re-anchoring skips.
            if (dtMs >= 65 && dtMs <= 1500) {
                const needMs = Math.min(360, Math.ceil((dtMs + 40) / 40) * 40);
                if (needMs > this.adaptiveLeadMs) {
                    this.adaptiveLeadMs = needMs;
                    this.cleanSpeechWindows = 0;
                }
            }
        }
        this.lastSpeechArrivalMs = wallNow;

        const prevCursor = this.scheduleCursor;
        const freshTurn = prevCursor <= now + 0.005;
        const midSpeechUnderrun = freshTurn && prevCursor > 0 && now - prevCursor < 0.5;
        if (midSpeechUnderrun) {
            this.underruns += 1;
            this.windowUnderruns += 1;
            this.cleanSpeechWindows = 0;
            this.adaptiveLeadMs = Math.min(360, Math.max(this.adaptiveLeadMs + 60, 200));
        }
        const startLeadS = Math.max(0, this.adaptiveLeadMs / 1000);
        if (freshTurn) {
            this.upsampler?.reset();
        }
        // On a brand-new turn, schedule with full adaptiveLeadMs cushion; on a mid-speech
        // underrun, resume immediately (+20 ms) instead of injecting a +300 ms hole mid-word!
        const playAt = freshTurn
            ? (midSpeechUnderrun ? now + 0.02 : now + startLeadS)
            : prevCursor;

        if (midSpeechUnderrun && this.activeGain.gain.setValueAtTime && this.activeGain.gain.linearRampToValueAtTime) {
            // Smooth 3 ms fade-in on underrun recovery so re-anchoring never clicks
            this.activeGain.gain.setValueAtTime(0, playAt);
            this.activeGain.gain.linearRampToValueAtTime(1, playAt + 0.003);
        }

        let buf: AudioBufferLike;
        let durationS: number;
        if (this.upsampler && ctx.sampleRate) {
            const up = this.upsampler.push(batch.pcm);
            buf = ctx.createBuffer(1, up.length, ctx.sampleRate);
            buf.getChannelData(0).set(up);
            durationS = up.length / ctx.sampleRate;
        } else {
            const samples = batch.pcm.byteLength >> 1;
            const dv = new DataView(batch.pcm.buffer, batch.pcm.byteOffset, batch.pcm.byteLength);
            buf = ctx.createBuffer(1, samples, SAMPLE_RATE);
            const ch = buf.getChannelData(0);
            for (let i = 0; i < samples; i++) {
                ch[i] = dv.getInt16(i * 2, true) / 32768;
            }
            durationS = samples / SAMPLE_RATE;
        }
        this.scheduleCursor = playAt + durationS;

        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.activeGain);
        this.activeSources.add(src);
        src.onended = () => {
            this.activeSources.delete(src);
        };
        src.start(playAt);

        for (let k = 0; k < batch.frameCount; k++) {
            this.speechTimeline.push({
                playAt: playAt + k * HOP_S,
                audioIndex: (batch.startAudioIndex + k * HOP_SAMPLES) >>> 0,
                skipGen: batch.skipGen,
                vec: vecs[k],
                idle: false,
            });
        }
    }

    private scheduleSpeechFrame(
        skipGen: number,
        audioIndex: number,
        p0: Uint8Array,
        p1: Uint8Array,
        row: Float32Array,
    ): void {
        const pcm = new Uint8Array(p0.byteLength + p1.byteLength);
        pcm.set(p0, 0);
        pcm.set(p1, p0.byteLength);
        this.scheduleSpeechBatch({
            skipGen,
            startAudioIndex: audioIndex,
            frameCount: 1,
            pcm,
            rows: [row],
            received: 1,
        });
    }

    private trimPendingSlots(): void {
        while (this.pendingSlots.size > MAX_PENDING_SLOTS) {
            const oldest = this.pendingSlots.keys().next().value;
            if (oldest === undefined) break;
            this.pendingSlots.delete(oldest);
        }
    }

    private trimPendingBatches(): void {
        while (this.pendingBatches.size > MAX_PENDING_SLOTS) {
            const oldest = this.pendingBatches.keys().next().value;
            if (oldest === undefined) break;
            this.pendingBatches.delete(oldest);
        }
    }
}
