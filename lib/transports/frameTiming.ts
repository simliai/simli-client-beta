import type { TrinityEngineLike } from "./trinity-types";

/** How long a frame may take by the benchmark's estimate, at the smallest size, ms. */
export const DEFAULT_MAX_ESTIMATED_FRAME_MS = 33;

/**
 * How long a frame may take before a call, for it to go on Animate: 25 fps, Animate's own
 * rate. A GPU slows down as it gets hot, and a call shouldn't go under 20.
 */
export const DEFAULT_MAX_MEASURED_FRAME_MS = 40;

/**
 * How much more the avatar itself may take on a device that `prepare()` already timed within
 * the limit: up to 20 fps. A second look, for what the made-up avatar there didn't show.
 */
export const AVATAR_LEEWAY = 1.25;

/**
 * Frames that take over the limit, and this many times the benchmark's estimate, are timed
 * once more. The phones that the estimate suits worst take 2.5 to 3.5 times as long whenever
 * they're asked; one that's further off was more likely busy with something else.
 */
export const RETIME_RATIO = 4;
/** After this long: the page is still loading, and the GPU at a low clock, as prepare() runs. */
export const RETIME_DELAY_MS = 5000;

// The first frames run on a GPU still raising its clock
const WARMUP_FRAMES = 4;
const TIMED_FRAMES = 8;
// On a device that `prepare()` already timed: a second look, while a call waits
const QUICK_WARMUP_FRAMES = 2;
const QUICK_TIMED_FRAMES = 4;
// From the first frame. A GPU that can't draw them all by then is judged by those it did.
const TIMING_LIMIT_MS = 1200;
// For the first frame, which waits for the shaders to compile. That says nothing about the
// frames after it, so a device that takes longer isn't judged.
const FIRST_FRAME_LIMIT_MS = 1000;
const DEFAULT_MAX_FPS = 25;

/**
 * Draws the loaded avatar at rest, one frame after another, and returns what a frame takes
 * in ms.
 *
 * With two frames in flight, a frame's own time includes its wait for the one before, up to
 * twice what it costs. The time between frames done doesn't, but is never under a screen
 * refresh. So it's the lower of the two.
 *
 * Null if that can't be told: the renderer doesn't count its frames, the page is hidden, the
 * shaders are still compiling, or `interrupted` says that a session took the renderer over.
 * `maxFps` is the renderer's own limit, put back afterwards. `quick` takes about half the
 * frames.
 */
export async function timeAvatarFrames(
    engine: TrinityEngineLike,
    interrupted: () => boolean = () => false,
    maxFps: number = engine.activeFeatures?.maxFps ?? DEFAULT_MAX_FPS,
    quick = false,
): Promise<number | null> {
    const warmupFrames = quick ? QUICK_WARMUP_FRAMES : WARMUP_FRAMES;
    const timedFrames = quick ? QUICK_TIMED_FRAMES : TIMED_FRAMES;
    if (
        typeof requestAnimationFrame !== "function" ||
        !engine.framesDone || !engine.setMaxFps || !engine.commit || !engine.restParams || !engine.stats
    ) return null;
    const hidden = () => typeof document !== "undefined" && document.hidden === true;
    if (hidden() || interrupted()) return null;

    const pose = engine.restParams();
    // Each time frames were done: when, how many by then, and the last one's own time
    const marks: { at: number; count: number; ms: number }[] = [];
    let count = engine.framesDone();
    const startedAt = performance.now();
    // At its usual 25 fps the GPU would rest between frames, and lower its clock
    engine.setMaxFps(0);
    try {
        // The load's own first frame, which carries the compiling, and then those timed
        while (marks.length < 1 + warmupFrames + timedFrames) {
            engine.commit(pose, false);
            await nextFrame();
            if (hidden() || interrupted()) return null;
            const at = performance.now();
            if (engine.framesDone() !== count) {
                count = engine.framesDone();
                marks.push({ at, count, ms: engine.stats().lastFrameMs });
            }
            if (marks.length === 0 ? at - startedAt > FIRST_FRAME_LIMIT_MS : at - marks[0].at > TIMING_LIMIT_MS) break;
        }
    } finally {
        try {
            engine.setMaxFps(maxFps);
            // Forgets the pose, for a session to start from the avatar's rest as it would have
            if (!interrupted()) engine.setLive(false);
        } catch {
            // destroyed meanwhile
        }
    }
    if (marks.length === 0) return null;
    // Nothing more in all that time: a frame takes at least as long
    if (marks.length === 1) return TIMING_LIMIT_MS;
    const timed = marks.slice(marks.length > warmupFrames + 1 ? warmupFrames : 0);
    const first = timed[0], last = timed[timed.length - 1];
    const period = (last.at - first.at) / (last.count - first.count);
    // The lower quartile, so that a hiccup elsewhere on the page doesn't count
    const own = timed.slice(1).map(({ ms }) => ms).sort((x, y) => x - y);
    return Math.min(period, own[Math.floor((own.length - 1) / 4)]);
}

/** The next animation frame, or a moment later on a page that stopped having them. */
function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, 250);
        requestAnimationFrame(() => {
            clearTimeout(timer);
            resolve();
        });
    });
}

/** A call under this many frames a second is too slow. */
const MIN_CALL_FPS = 20;
/** For this long. */
const SLOW_WINDOW_MS = 10_000;
/** Without the first moments: the picture is only just starting. */
const SETTLING_MS = 3000;
/** Samples come every second. A longer gap, and the page was asleep. */
const MAX_SAMPLE_GAP_MS = 2500;

export interface CallSample {
    fps: number;
    /** The last frame's time on the GPU, its wait behind another included. */
    frameMs: number;
    /** Poses received since the call began; null if that's not known. */
    rows: number | null;
    hidden: boolean;
}

/**
 * Finds out during a call that the GPU can't keep up after all: under 20 fps for 10 s.
 *
 * Without new poses nothing is drawn, so a bad connection makes for few frames too. That's
 * told apart by the poses coming in, and by the frames' own time: at under 20 a second, a GPU
 * that's behind takes over 50 ms for each, and one that waits for poses doesn't.
 */
export class SlowCallWatch {
    private samples: (CallSample & { at: number })[] = [];
    private readonly settledAt: number;

    constructor(startedAt: number) {
        this.settledAt = startedAt + SETTLING_MS;
    }

    /** The frame rate, once it has been too low for long enough; null until then. */
    add(sample: CallSample, at: number): number | null {
        const last = this.samples[this.samples.length - 1];
        if (sample.hidden || at < this.settledAt || (last && at - last.at > MAX_SAMPLE_GAP_MS)) {
            this.samples = [];
            return null;
        }
        this.samples.push({ ...sample, at });
        while (this.samples.length > 1 && at - this.samples[1].at >= SLOW_WINDOW_MS) this.samples.shift();
        const first = this.samples[0];
        const seconds = (at - first.at) / 1000;
        if (seconds * 1000 < SLOW_WINDOW_MS) return null;

        const { length } = this.samples;
        const fps = this.samples.reduce((sum, s) => sum + s.fps, 0) / length;
        const frameMs = this.samples.map((s) => s.frameMs).sort((x, y) => x - y)[Math.floor(length / 2)];
        const posesCame = sample.rows === null || first.rows === null || (sample.rows - first.rows) / seconds >= MIN_CALL_FPS;
        return fps < MIN_CALL_FPS && frameMs > 1000 / MIN_CALL_FPS && posesCame ? fps : null;
    }
}

/** Samples without a frame rate, at most, before one is taken as it is. */
const MAX_UNSURE_SAMPLES = 5;

/**
 * The renderer's frame rate, once it's the call's own.
 *
 * The renderer gives a new one about every second, as it draws, for the time since the one
 * before. After a pause, such as the wait for a call, it still has the old one, and the first
 * new one counts the pause: a frame in 10 s, say. The second is right.
 */
export class FpsReader {
    private last: number | null = null;
    private changes = 0;
    private unsure = 0;

    /** After a pause, or while in one: `fps` is what the renderer gives now. */
    paused(fps: number): void {
        this.last = fps;
        this.changes = 0;
        this.unsure = 0;
    }

    /** `fps`, or null while it may be from before the pause, or count it. */
    read(fps: number): number | null {
        if (this.changes >= 2 || this.unsure >= MAX_UNSURE_SAMPLES) return fps;
        if (fps !== this.last) this.changes++;
        this.last = fps;
        if (this.changes >= 2) return fps;
        this.unsure++;
        return null;
    }
}
