// image-cache.js
// Card images cached on the SillyTavern server as WebP, fetched once, the first
// time they're shown, and served locally from then on.
//
// The whole mechanism is one DOMPurify hook. SillyTavern sanitizes every
// message, its own creator's-notes panel, and this extension's modal through
// the global DOMPurify, so a `beforeSanitizeElements` hook sees every <img>
// before it reaches the page:
//
//   • cached  -> its src is rewritten to the local copy, so the browser never
//                requests the remote URL at all;
//   • not yet -> if the URL appears in the current character's card, it's
//                queued for download. This render still shows the remote
//                image; every render after it uses the local copy.
//
// Rewriting before the image exists is the difference from CharacterLibrary,
// which swapped src after render with retry timers and a MutationObserver,
// by which time the remote request had already gone out.
//
// SillyTavern's "Forbid external media" is honoured: wherever it applies, the
// hook does nothing at all (no swap, no download), so ST behaves exactly as if
// this extension weren't installed.
//
// Downloads go through SillyTavern's /proxy/ — never a direct fetch. A direct
// fetch can't read a cross-origin image anyway, and it would leave from the
// browser's IP rather than the server's configured requestProxy.

import {
    CACHE_FOLDER,
    WEBP_QUALITY,
    cachedPath,
    cardText,
    isRemoteUrl,
    keysFromListing,
    planFor,
    proxyPath,
    scaledDimensions,
    urlKey,
} from './cache.js';

const MODULE_NAME = '[Character Info]';

let isEnabled = () => false;
let keys = new Set();
/** @type {Promise<void> | null} resolves once `keys` reflects the folder */
let loaded = null;
/** URLs waiting to download, in render order. */
const queue = [];
/** Keys queued or downloading. */
const pending = new Set();
/** Keys not to retry this session: failed, animated, or not encodable here. */
const skipped = new Set();
let draining = false;
let proxyDisabled = false;
/** @type {Promise<boolean> | null} */
let webpProbe = null;
/** @type {(() => boolean) | null} SillyTavern's own isExternalMediaAllowed */
let stMediaAllowed = null;
const listeners = new Set();

// ── SillyTavern lookups ──────────────────────────────────────────────────────

function context() {
    return SillyTavern.getContext();
}

/** The single character being chatted with, or null (none, or a group). */
function currentCharacter() {
    const ctx = context();
    if (ctx.groupId) return null;
    const chid = ctx.characterId;
    if (chid === undefined || chid === null || chid === '') return null;
    return ctx.characters?.[chid] ?? null;
}

/**
 * SillyTavern's verdict on external media for the current chat, including
 * per-character overrides. Until chats.js has been imported (or if it can't
 * be), fall back to the global switch alone.
 */
function mediaAllowed() {
    if (stMediaAllowed) {
        try {
            return !!stMediaAllowed();
        } catch { }
    }
    return !context().powerUserSettings?.forbid_external_media;
}

async function postJson(url, body) {
    const res = await fetch(url, {
        method: 'POST',
        headers: context().getRequestHeaders(),
        body: JSON.stringify(body),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`${url}: HTTP ${res.status}${text ? ` ${text.slice(0, 200)}` : ''}`);
    }
    return res;
}

// ── Index ────────────────────────────────────────────────────────────────────

async function listCacheFolder() {
    const res = await postJson('/api/images/list', { folder: CACHE_FOLDER, sortField: 'name' });
    const files = await res.json();
    return Array.isArray(files) ? files : [];
}

/** Load the folder listing into `keys`, once. A failure is retried next time. */
function ensureLoaded() {
    if (!loaded) {
        loaded = listCacheFolder()
            .then((files) => {
                keys = keysFromListing(files);
                notify();
            })
            .catch((e) => {
                loaded = null;
                throw e;
            });
    }
    return loaded;
}

function notify() {
    for (const fn of listeners) {
        try {
            fn(keys.size);
        } catch { }
    }
}

// ── The hook ─────────────────────────────────────────────────────────────────

/**
 * DOMPurify `beforeSanitizeElements` hook. Runs ahead of SillyTavern's own
 * external-media check (`uponSanitizeElement`), which is why a swapped-in
 * local path is never mistaken for external media.
 *
 * @param {Node} node
 */
export function onBeforeSanitizeElement(node) {
    if (node?.nodeName !== 'IMG' || !isEnabled()) return;
    const src = node.getAttribute('src');
    if (!isRemoteUrl(src) || !mediaAllowed()) return;

    const key = urlKey(src);
    if (keys.has(key)) {
        node.setAttribute('src', cachedPath(key));
        node.removeAttribute('srcset');
        return;
    }

    if (proxyDisabled || pending.has(key) || skipped.has(key)) return;
    // Only the card's own images. Anything a model reply links stays out.
    const character = currentCharacter();
    if (!character || !cardText(character).includes(src)) return;

    pending.add(key);
    queue.push(src);
    drain();
}

// ── Downloading ──────────────────────────────────────────────────────────────

async function drain() {
    if (draining) return;
    draining = true;
    try {
        try {
            await ensureLoaded();
        } catch (e) {
            console.warn(MODULE_NAME, 'image cache unavailable', e);
            for (const url of queue.splice(0)) pending.delete(urlKey(url));
            return;
        }
        while (queue.length > 0) {
            const url = queue.shift();
            const key = urlKey(url);
            try {
                if (!keys.has(key) && !proxyDisabled && isEnabled()) await cacheOne(url, key);
            } catch (e) {
                skipped.add(key);
                console.warn(MODULE_NAME, `could not cache ${url}:`, e?.message ?? e);
            } finally {
                pending.delete(key);
            }
        }
    } finally {
        draining = false;
    }
}

async function cacheOne(url, key) {
    const res = await fetch(proxyPath(url));
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        if (res.status === 404 && text.startsWith('CORS proxy is disabled')) {
            proxyDisabled = true;
            toastr.warning('Image caching needs SillyTavern\'s CORS proxy. Set enableCorsProxy: true in config.yaml and restart.', 'Character Info');
            return;
        }
        throw new Error(`HTTP ${res.status}`);
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    const plan = planFor(bytes);
    let webp;
    if (plan === 'store') {
        webp = bytes;
    } else if (plan === 'fit') {
        webp = (await canEncodeWebp()) ? (await encodeWebp(bytes, { onlyIfOversized: true })) ?? bytes : bytes;
    } else if (plan === 'encode') {
        if (!(await canEncodeWebp())) {
            // Safari: its canvas can't write WebP. Leave this one remote; a
            // Chrome or Firefox session will pick it up.
            skipped.add(key);
            return;
        }
        webp = await encodeWebp(bytes);
    } else {
        // Animated GIF/APNG (a canvas would freeze them) or not an image.
        skipped.add(key);
        return;
    }

    const res2 = await postJson('/api/images/upload', {
        image: await toBase64(webp),
        format: 'webp',
        ch_name: CACHE_FOLDER,
        filename: key,
    });
    const { path } = await res2.json();
    if (path !== cachedPath(key)) throw new Error(`upload landed at ${path}, expected ${cachedPath(key)}`);
    keys.add(key);
    notify();
}

/** Safari's canvas silently writes PNG when asked for WebP, so test it once. */
function canEncodeWebp() {
    if (!webpProbe) {
        webpProbe = (async () => {
            try {
                const canvas = new OffscreenCanvas(1, 1);
                canvas.getContext('2d');
                const blob = await canvas.convertToBlob({ type: 'image/webp' });
                return blob.type === 'image/webp';
            } catch {
                return false;
            }
        })();
    }
    return webpProbe;
}

/**
 * Re-encode to WebP, downscaled to fit. With `onlyIfOversized`, returns null
 * for an image that already fits, so the caller keeps the original bytes.
 *
 * @param {Uint8Array} bytes
 * @param {{ onlyIfOversized?: boolean }} [opts]
 * @returns {Promise<Uint8Array | null>}
 */
async function encodeWebp(bytes, { onlyIfOversized = false } = {}) {
    const bitmap = await createImageBitmap(new Blob([bytes]));
    try {
        const dims = scaledDimensions(bitmap.width, bitmap.height);
        if (onlyIfOversized && !dims) return null;
        const w = dims?.w ?? bitmap.width;
        const h = dims?.h ?? bitmap.height;
        const canvas = new OffscreenCanvas(w, h);
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, 0, 0, w, h);
        const blob = await canvas.convertToBlob({ type: 'image/webp', quality: WEBP_QUALITY });
        if (blob.type !== 'image/webp') throw new Error('browser cannot encode WebP');
        return new Uint8Array(await blob.arrayBuffer());
    } finally {
        bitmap.close();
    }
}

function toBase64(bytes) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(new Blob([bytes]));
    });
}

// ── Public surface ───────────────────────────────────────────────────────────

/**
 * Install the hook. Call once at startup.
 *
 * DOMPurify hooks can't be removed individually without risking someone
 * else's, so the hook is installed for good and gated on `enabled()`.
 *
 * @param {{ enabled: () => boolean }} opts
 */
export function initImageCache({ enabled }) {
    isEnabled = enabled;
    const purify = globalThis.DOMPurify;
    if (!purify?.addHook) {
        console.warn(MODULE_NAME, 'DOMPurify unavailable; image caching disabled');
        return;
    }
    purify.addHook('beforeSanitizeElements', onBeforeSanitizeElement);

    // SillyTavern's own external-media check, with per-character overrides.
    // Same module URL ST itself imports, so this is the live instance. Built
    // at runtime because the file only exists inside a SillyTavern install.
    const chatsUrl = new URL('../../../chats.js', import.meta.url).href;
    import(/* @vite-ignore */ chatsUrl)
        .then((m) => {
            if (typeof m.isExternalMediaAllowed === 'function') stMediaAllowed = m.isExternalMediaAllowed;
        })
        .catch(() => { });

    if (isEnabled()) ensureLoaded().catch(e => console.warn(MODULE_NAME, 'image cache unavailable', e));
}

/** Call after the checkbox changes. */
export function setImageCacheEnabled(on) {
    if (on) {
        ensureLoaded().catch(e => console.warn(MODULE_NAME, 'image cache unavailable', e));
    } else {
        for (const url of queue.splice(0)) pending.delete(urlKey(url));
    }
}

/** Number of cached images, or null if the folder hasn't been read yet. */
export function cachedCount() {
    return loaded ? keys.size : null;
}

/** Subscribe to count changes. Returns an unsubscribe function. */
export function onCacheChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

/** How many files Clear Cache would delete. */
export async function countCacheFiles() {
    return (await listCacheFolder()).length;
}

/**
 * Delete every file in the cache folder. Images already on screen that point
 * at a deleted copy break until they're next rendered.
 *
 * @returns {Promise<{deleted: number, failed: number}>}
 */
export async function clearCache() {
    for (const url of queue.splice(0)) pending.delete(urlKey(url));
    const files = await listCacheFolder();
    let deleted = 0;
    let failed = 0;
    for (const file of files) {
        try {
            await postJson('/api/images/delete', { path: `user/images/${CACHE_FOLDER}/${file}` });
            deleted++;
        } catch (e) {
            failed++;
            console.warn(MODULE_NAME, `could not delete ${file}:`, e?.message ?? e);
        }
    }
    keys = keysFromListing(failed ? await listCacheFolder().catch(() => []) : []);
    loaded = Promise.resolve();
    skipped.clear();
    notify();
    return { deleted, failed };
}
