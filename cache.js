// cache.js
// The pure half of the image cache: naming, sniffing and sizing. No DOM, no
// SillyTavern, no network — image-cache.js owns all of that, and everything
// here is unit-tested in test/cache.test.js.
//
// The cache is one folder of `<key>.webp` files, where the key is a hash of
// the exact remote URL. There is no manifest: the folder listing *is* the
// index, so nothing can drift out of step with what's actually on disk.

/** The gallery folder under `user/images/` that holds every cached image. */
export const CACHE_FOLDER = 'CharacterInfo-cache';

/** Re-encode settings, matching SillyTavern-Image-Compressor. */
export const WEBP_QUALITY = 0.82;
export const MAX_DIMENSION = 2048;
export const MIN_DIMENSION = 512;

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;
const encoder = new TextEncoder();

/**
 * Cache key for a remote URL: 64-bit FNV-1a over its UTF-8 bytes, as 16 hex
 * characters.
 *
 * Synchronous on purpose. The lookup runs inside a DOMPurify hook, which can't
 * await, so crypto.subtle is out. 64 bits keeps collisions out of reach even
 * for a library's worth of images (~21k unique URLs across 4.6k cards).
 *
 * The key is of the URL exactly as written. No normalising: across the real
 * corpus, every <img> src ST renders is byte-identical to the card text, so
 * exact matching loses nothing and can't merge two different images.
 *
 * @param {string} url
 * @returns {string}
 */
export function urlKey(url) {
    let h = FNV_OFFSET;
    for (const byte of encoder.encode(String(url))) {
        h ^= BigInt(byte);
        h = (h * FNV_PRIME) & MASK_64;
    }
    return h.toString(16).padStart(16, '0');
}

/** Served path of a cached image. */
export function cachedPath(key) {
    return `/user/images/${CACHE_FOLDER}/${key}.webp`;
}

/** Only absolute http(s) URLs are remote; relative, data: and blob: are left alone. */
export function isRemoteUrl(src) {
    return typeof src === 'string' && /^https?:\/\//i.test(src.trim());
}

/**
 * Keys present in a folder listing. Only `<16 hex>.webp` names count, so a
 * stray file someone drops in the folder is never mistaken for a cache entry.
 *
 * @param {string[]} files names from /api/images/list
 * @returns {Set<string>}
 */
export function keysFromListing(files) {
    const keys = new Set();
    for (const file of Array.isArray(files) ? files : []) {
        const m = /^([0-9a-f]{16})\.webp$/.exec(String(file));
        if (m) keys.add(m[1]);
    }
    return keys;
}

/**
 * Proxy path for a remote URL. encodeURIComponent leaves !'()* literal, and
 * some reverse proxies refuse literal parentheses ("(1)" filenames on postimg
 * are the usual trigger), so those are escaped too.
 *
 * @param {string} url
 * @returns {string}
 */
export function proxyPath(url) {
    const enc = encodeURIComponent(url).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    return `/proxy/${enc}`;
}

/**
 * Identify an image by its magic bytes. Extensions and Content-Type lie often
 * enough (CDNs serve WebP from `.png` URLs and vice versa) that the bytes are
 * the only thing worth trusting.
 *
 * @param {Uint8Array} bytes
 * @returns {'webp'|'png'|'gif'|'jpeg'|'unknown'}
 */
export function sniffImageType(bytes) {
    const b = bytes;
    if (!b || b.length < 12) return 'unknown';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
        && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'gif';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    return 'unknown';
}

/**
 * Whether a GIF has more than one frame, by walking its block structure.
 * Ported from SillyTavern-Image-Compressor.
 *
 * @param {Uint8Array} bytes
 */
export function isAnimatedGif(bytes) {
    if (bytes.length < 13) return false;
    let pos = 13;
    const packed = bytes[10];
    if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1)); // global color table

    const skipSubBlocks = () => {
        while (pos < bytes.length && bytes[pos] !== 0) pos += bytes[pos] + 1;
        pos++; // block terminator
    };

    let frames = 0;
    while (pos < bytes.length) {
        const block = bytes[pos];
        if (block === 0x2c) { // image descriptor
            if (++frames > 1) return true;
            const localPacked = bytes[pos + 9];
            pos += 10;
            if (localPacked & 0x80) pos += 3 * (1 << ((localPacked & 0x07) + 1));
            pos++; // LZW minimum code size
            skipSubBlocks();
        } else if (block === 0x21) { // extension
            pos += 2;
            skipSubBlocks();
        } else {
            break; // trailer (0x3b) or corrupt
        }
    }
    return false;
}

/**
 * An APNG declares an `acTL` chunk before its first `IDAT`.
 * Ported from SillyTavern-Image-Compressor.
 *
 * @param {Uint8Array} bytes
 */
export function isAnimatedPng(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 8;
    while (pos + 8 <= bytes.length) {
        const length = view.getUint32(pos);
        const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
        if (type === 'acTL') return true;
        if (type === 'IDAT') return false;
        pos += 12 + length;
    }
    return false;
}

/**
 * An animated WebP is an extended (`VP8X`) file with the animation flag set.
 *
 * @param {Uint8Array} bytes
 */
export function isAnimatedWebp(bytes) {
    return bytes.length >= 21
        && bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58 // VP8X
        && (bytes[20] & 0x02) !== 0;
}

/**
 * Decide what to do with downloaded bytes.
 *
 * - Animated WebP is stored exactly as downloaded, animation intact.
 * - Still WebP is stored as downloaded unless it's oversized, in which case
 *   it's downscaled like anything else. Where the browser can't encode WebP
 *   (Safari), it's stored as-is: needing no canvas is what lets Safari still
 *   cache ~73% of card images.
 * - Animated GIF/APNG are skipped: a canvas only draws the first frame, so
 *   converting would freeze the animation. Those keep loading remotely.
 * - Any other still image is re-encoded to WebP.
 *
 * @param {Uint8Array} bytes
 * @returns {'store'|'fit'|'encode'|'skip-animated'|'skip-unknown'}
 */
export function planFor(bytes) {
    switch (sniffImageType(bytes)) {
        case 'webp': return isAnimatedWebp(bytes) ? 'store' : 'fit';
        case 'gif': return isAnimatedGif(bytes) ? 'skip-animated' : 'encode';
        case 'png': return isAnimatedPng(bytes) ? 'skip-animated' : 'encode';
        case 'jpeg': return 'encode';
        default: return 'skip-unknown';
    }
}

/**
 * Downscale target for an oversized image: longest side to MAX_DIMENSION,
 * without letting the shortest side drop below MIN_DIMENSION. Null when the
 * image already fits. Same rule as SillyTavern-Image-Compressor.
 *
 * @param {number} w
 * @param {number} h
 * @returns {{w: number, h: number} | null}
 */
export function scaledDimensions(w, h) {
    if (Math.max(w, h) <= MAX_DIMENSION) return null;
    let scale = MAX_DIMENSION / Math.max(w, h);
    if (Math.min(w, h) * scale < MIN_DIMENSION) {
        scale = MIN_DIMENSION / Math.min(w, h);
    }
    if (scale >= 1) return null;
    return { w: Math.round(w * scale), h: Math.round(h * scale) };
}

/**
 * All the text of a card that can carry an image, joined. Used only for a
 * substring test: a rendered image is cached when its URL appears here, which
 * is what keeps images injected by a model reply out of the cache.
 *
 * Raw card data rather than getCharacterCardFields(): that substitutes macros,
 * and an image URL is never meant to be macro-expanded.
 *
 * @param {object} character a SillyTavern character
 * @returns {string}
 */
export function cardText(character) {
    const d = character?.data ?? {};
    const parts = [
        d.creator_notes ?? character?.creatorcomment,
        d.description ?? character?.description,
        d.personality ?? character?.personality,
        d.scenario ?? character?.scenario,
        d.first_mes ?? character?.first_mes,
        d.mes_example ?? character?.mes_example,
        ...(Array.isArray(d.alternate_greetings) ? d.alternate_greetings : []),
    ];
    return parts.filter(p => typeof p === 'string' && p).join('\n');
}
