// The renderer's shared tables: 15 MB to download, the same for every avatar and
// renderer version. That's more than Chrome's HTTP cache takes for one file, so
// they are kept in Cache Storage. Nothing about the visitor is in there.
const CACHE_NAME = "simli-renderer";
// One for the version in use and one for a version being rolled out
const KEPT = 2;

const TABLES = "https://assets.simli.ai/avatar/_web/";
// Renderers up to 2026-12-22 name v4, 75 MB. v5 is the same tables, rounded by far less than
// a pixel, in the same signed format. Only v4 is replaced: a renderer that names another
// may need it.
const SMALLER: Record<string, string> = {
    [`${TABLES}shared_combined_v4.t2b`]: `${TABLES}shared_combined_v5.t2b`,
};

/** The bundle to download for a renderer that names `url`. */
export const preferredBundleUrl = (url: string): string => SMALLER[url] ?? url;

// Compression makes a tag weak ("W/"), for the same file
const tagOf = (res: Response): string | null => res.headers.get("etag")?.replace(/^W\//, "") ?? null;

export interface SharedBundle {
    /** The file, perhaps still arriving. The URL itself, to be fetched as usual, where nothing can be kept. */
    tables: Response | string;
    /** Resolves once the connection is free again. Null where only who fetches it can tell. */
    downloaded: Promise<unknown> | null;
}

async function download(url: string, cache: Cache, signal?: AbortSignal): Promise<SharedBundle> {
    const tables = await fetch(url, { mode: "cors", credentials: "omit", signal });
    if (!tables.ok) throw new Error(`HTTP ${tables.status} fetching ${url}`);
    const keep = async (copy: Response): Promise<void> => {
        await cache.put(url, copy);
        const others = (await cache.keys()).filter((entry) => entry.url !== url);
        await Promise.all(others.slice(0, Math.max(0, others.length - KEPT + 1)).map((entry) => cache.delete(entry)));
    };
    // Full, or not allowed: it's downloaded again next time
    return { tables, downloaded: keep(tables.clone()).catch(() => undefined) };
}

/**
 * The bundle, downloaded once per browser and again only when the file has changed. It can
 * be read while it arrives. `signal` stops the download.
 */
export async function sharedBundle(url: string, signal?: AbortSignal): Promise<SharedBundle> {
    if (!/^https:/.test(url) || typeof caches === "undefined") return { tables: url, downloaded: null };
    let cache: Cache;
    try {
        cache = await caches.open(CACHE_NAME);
    } catch {
        return { tables: url, downloaded: null };
    }
    const kept = await cache.match(url, { ignoreVary: true }).catch(() => undefined);
    if (!kept) return download(url, cache, signal);
    const current = await fetch(url, { method: "HEAD", mode: "cors", credentials: "omit", signal }).catch(() => null);
    // Without an answer, what's kept is the best there is
    const isCurrent = !current?.ok || (tagOf(kept) !== null && tagOf(kept) === tagOf(current));
    return isCurrent ? { tables: kept, downloaded: Promise.resolve() } : download(url, cache, signal);
}

/** For a bundle the renderer couldn't use: the next visit downloads it anew. */
export async function forgetBundle(url: string): Promise<void> {
    if (typeof caches === "undefined") return;
    await caches.open(CACHE_NAME).then((cache) => cache.delete(url)).catch(() => undefined);
}
