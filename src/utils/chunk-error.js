// A page left open across a deploy still references the previous build's
// hashed lazy chunks; dynamic import then rejects with one of these.
export function isStaleChunkError(error) {
    const text = String(error?.message || error?.reason?.message || error?.reason || error || '');
    return /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|failed to load module script|chunkloaderror|loading chunk \S+ failed/i.test(text);
}
