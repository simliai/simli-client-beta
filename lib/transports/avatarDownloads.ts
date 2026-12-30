import type { TrinityWebGPURuntime } from "./trinity-types";

type OnProgress = (done: number, total: number, bytes: number) => void;

interface Download {
    pkg: Promise<unknown>;
    done: boolean;
    abort: AbortController;
    listeners: Set<OnProgress>;
}

// About 15 MB each
const KEPT = 2;

/**
 * Avatars fetched ahead of a session, by face. Their links are signed anew each time, so the
 * browser's cache doesn't know them again: the last few are kept here. One download at a time:
 * an avatar asked for later is the one the visitor wants now.
 */
export class AvatarDownloads {
    private readonly downloads = new Map<string, Download>();

    /** The face's files, here or on their way; null if they weren't asked for. */
    get(face: string, onProgress?: OnProgress): Promise<unknown> | null {
        const download = this.downloads.get(face);
        if (!download) return null;
        if (onProgress) download.listeners.add(onProgress);
        return download.pkg;
    }

    start(
        face: string,
        runtime: TrinityWebGPURuntime,
        opts: { bucketBase?: string; signedUrls?: Record<string, string>; onProgress?: OnProgress },
    ): Promise<unknown> {
        const kept = this.get(face, opts.onProgress);
        if (kept) return kept;
        this.stopOthers(face);
        const abort = new AbortController();
        const listeners = new Set<OnProgress>(opts.onProgress ? [opts.onProgress] : []);
        const pkg = runtime.fetchPackage(face, {
            bucketBase: opts.bucketBase,
            signedUrls: opts.signedUrls,
            signal: abort.signal,
            onProgress: (...progress) => listeners.forEach((listener) => listener(...progress)),
        });
        const download: Download = { pkg, done: false, abort, listeners };
        this.downloads.set(face, download);
        pkg.then(
            () => {
                download.done = true;
                listeners.clear();
            },
            () => {
                // Asked for again, it's fetched again
                if (this.downloads.get(face) === download) this.downloads.delete(face);
            },
        );
        for (const old of [...this.downloads.keys()].slice(0, -KEPT)) this.downloads.delete(old);
        return pkg;
    }

    /** Stops what is still on its way, but for `face`. */
    stopOthers(face?: string): void {
        for (const [other, download] of this.downloads) {
            if (other === face || download.done) continue;
            this.downloads.delete(other);
            download.abort.abort();
        }
    }

    clear(): void {
        this.stopOthers();
        this.downloads.clear();
    }
}
