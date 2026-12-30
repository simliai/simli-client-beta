import type { ResolutionSize, WebGPUProbeSummary } from "./trinity-types";

/**
 * What the avatar is rendered at:
 * - `"fixed"`: the size the GPU benchmark chose (16:9 unless `maxResolution` says
 *   otherwise), cropped by CSS to the element.
 * - `"auto"`: one 16:9 picture for any element, shown by its height: a narrower element
 *   crops its sides. Following an element as it's resized takes no rendering.
 * - `{ width, height }`: this shape, at up to this many pixels.
 */
export type AnimateViewport = "fixed" | "auto" | ResolutionSize;

/** What the benchmark found this device can draw. */
export interface ViewportBudget {
    /** The size it renders at when nothing is asked of it. */
    base: ResolutionSize;
    /** What that is upscaled to for display, if it is. */
    upscale: ResolutionSize | null;
    /** How many times the base frame's work fits in the frame budget, 1 or more. */
    headroom: number;
}

export interface ViewportSize extends ResolutionSize {
    upscale: ResolutionSize | null;
}

const DEFAULT_BASE: ResolutionSize = { width: 1280, height: 720 };
// The benchmark's own
const DEFAULT_FRAME_BUDGET_MS = 33;
// A 720p device draws 720x1280 at 2.5: enough, and close to what was measured
const MAX_HEADROOM = 2.5;
// Below this the face loses its detail, however small the element
const MIN_SHORT_SIDE = 256;

// The pixels the avatar itself covers, which is what a frame's cost follows. Its
// size goes by the frame's height, until a narrow frame cuts its shoulders off.
const avatarPixels = ({ width, height }: ResolutionSize): number =>
    Math.min(0.46 * height * height, 0.65 * width * height);

const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);

/** The benchmark's frame time at the size it chose. Published runtimes report it by size. */
export function benchmarkFrameMs(probe: WebGPUProbeSummary | null | undefined): number | null {
    return probe?.tierMsBySize?.[`${probe.width}x${probe.height}`] ?? probe?.estimatedFrameMs ?? null;
}

export function viewportBudget(
    probe: WebGPUProbeSummary | null,
    engine: { size?: number; height?: number; upscaleTo?: number; upscaleHeight?: number } = {},
    frameBudgetMs: number = DEFAULT_FRAME_BUDGET_MS,
): ViewportBudget {
    const width = engine.size ?? probe?.width ?? probe?.resolution ?? DEFAULT_BASE.width;
    const height =
        engine.height ?? (engine.size !== undefined ? engine.size : probe?.height ?? probe?.resolution ?? DEFAULT_BASE.height);
    const upWidth = engine.upscaleTo ?? probe?.upscaleWidth ?? probe?.upscaleTo ?? 0;
    const upHeight = engine.upscaleHeight ?? (engine.upscaleTo !== undefined ? upWidth : probe?.upscaleHeight ?? upWidth);
    const ms = probe?.tierMsBySize?.[`${width}x${height}`] ?? benchmarkFrameMs(probe) ?? 0;
    return {
        base: { width, height },
        upscale: upWidth > width || upHeight > height ? { width: upWidth, height: upHeight } : null,
        headroom: ms > 0 ? Math.min(MAX_HEADROOM, Math.max(1, frameBudgetMs / ms)) : 1,
    };
}

/** The size to render `box` (in device pixels) at: its shape, no larger than it, within the budget. */
export function fitViewport(box: ResolutionSize, budget: ViewportBudget): ViewportSize {
    const { base, headroom } = budget;
    const area = (base.width * base.height) / (box.width * box.height);
    const avatar = (avatarPixels(base) * headroom) / avatarPixels(box);
    const limit = Math.sqrt(Math.min(area, avatar));
    const floor = MIN_SHORT_SIDE / Math.min(box.width, box.height);
    const scale = Math.min(limit, Math.max(1, floor));
    const width = even(box.width * scale);
    const height = even(box.height * scale);

    let upscale: ResolutionSize | null = null;
    if (budget.upscale && scale < 1) {
        const by = Math.min(1 / scale, budget.upscale.height / base.height);
        if (by > 1.02) upscale = { width: even(width * by), height: even(height * by) };
    }
    return { width, height, upscale };
}

/** The shape an "auto" viewport is rendered in: wide enough for an avatar's shoulders, where a square isn't. */
export const WIDE_ASPECT = 16 / 9;

/** The size to render an "auto" viewport at: the benchmark's own if it's as wide as that. */
export function wideViewport({ base, upscale, headroom }: ViewportBudget): ViewportSize {
    if (base.width >= base.height * WIDE_ASPECT * 0.98) return { ...base, upscale };
    const height = (upscale ?? base).height;
    return fitViewport({ width: height * WIDE_ASPECT, height }, { base, upscale, headroom });
}

/**
 * Whether going from one size to the other is worth the short pause of
 * rebuilding: CSS covers small differences.
 */
export function viewportDiffers(from: ViewportSize, to: ViewportSize): boolean {
    const aspect = (to.width * from.height) / (to.height * from.width);
    const size = to.height / from.height;
    const shown = (to.upscale?.height ?? to.height) / (from.upscale?.height ?? from.height);
    return Math.abs(aspect - 1) > 0.02 || Math.abs(size - 1) > 0.1 || Math.abs(shown - 1) > 0.1;
}
