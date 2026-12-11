// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CACHE_FOLDER, urlKey, cachedPath } from '../cache.js';

// Real DOMPurify, so the hook runs exactly where SillyTavern runs it. The
// server side is a small fake of the four endpoints the cache uses; the WebP
// bytes are Pillow output (see cache.test.js).
const WEBP = Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=', 'base64');
const ANIMATED_GIF = Buffer.from('R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBCgABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7', 'base64');

const CARD_IMG = 'https://media.datacat.run/media/archive/v1/alpha/media-approved/pBE1NUhsNwQCZJK3XZA8s.webp/0501d0ff901a583e8ee59edb3ef1a76d48a8c9f891984b74f891bea708f672f3';
const CARD_GIF = 'https://files.catbox.moe/anim.gif';
const OTHER_IMG = 'https://example.com/injected-by-a-reply.webp';

let DOMPurify;
let cache;
let server;
let settings;
let ctx;

function fakeServer() {
    const s = {
        files: [],
        remote: new Map([[CARD_IMG, WEBP], [CARD_GIF, ANIMATED_GIF]]),
        proxyEnabled: true,
        calls: [],
    };
    s.fetch = vi.fn(async (url, init = {}) => {
        s.calls.push(url);
        const body = init.body ? JSON.parse(init.body) : {};
        if (url === '/api/images/list') {
            return Response.json(body.folder === CACHE_FOLDER ? [...s.files] : []);
        }
        if (url === '/api/images/upload') {
            const name = `${body.filename}.${body.format}`;
            s.files.push(name);
            return Response.json({ path: `/user/images/${body.ch_name}/${name}` });
        }
        if (url === '/api/images/delete') {
            const name = body.path.split('/').pop();
            s.files = s.files.filter(f => f !== name);
            return new Response(null, { status: 200 });
        }
        if (url.startsWith('/proxy/')) {
            if (!s.proxyEnabled) {
                return new Response('CORS proxy is disabled. Enable it in config.yaml or use the --corsProxy flag.', { status: 404 });
            }
            const target = decodeURIComponent(url.slice('/proxy/'.length));
            const bytes = s.remote.get(target);
            return bytes ? new Response(bytes) : new Response('not found', { status: 404 });
        }
        return new Response('unexpected', { status: 500 });
    });
    return s;
}

function render(html) {
    return DOMPurify.sanitize(html);
}

function srcOf(html) {
    const t = document.createElement('template');
    t.innerHTML = html;
    return t.content.querySelector('img')?.getAttribute('src');
}

function proxied() {
    return server.calls.filter(u => u.startsWith('/proxy/'));
}

beforeEach(async () => {
    vi.resetModules();
    ({ default: DOMPurify } = await import('dompurify'));
    DOMPurify.removeAllHooks();
    globalThis.DOMPurify = DOMPurify;

    server = fakeServer();
    globalThis.fetch = server.fetch;
    globalThis.toastr = { warning: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() };

    settings = { enabled: true };
    ctx = {
        groupId: null,
        characterId: '0',
        characters: [{ data: { creator_notes: `![](${CARD_IMG})\n<img src="${CARD_GIF}">`, first_mes: 'Hello.' } }],
        powerUserSettings: { forbid_external_media: false },
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    };
    globalThis.SillyTavern = { getContext: () => ctx };

    await boot();
});

/** (Re)load the module as SillyTavern would at startup, with `files` already cached. */
async function boot(files = []) {
    DOMPurify.removeAllHooks();
    vi.resetModules();
    server.files.push(...files);
    cache = await import('../image-cache.js');
    cache.initImageCache({ enabled: () => settings.enabled });
    if (settings.enabled) await vi.waitFor(() => expect(cache.cachedCount()).toBe(files.length));
    server.calls.length = 0;
}

afterEach(() => {
    DOMPurify.removeAllHooks();
    delete globalThis.DOMPurify;
    delete globalThis.SillyTavern;
    delete globalThis.toastr;
});

describe('image cache hook', () => {
    it('downloads a card image once on first render, then serves it locally', async () => {
        expect(srcOf(render(`<img src="${CARD_IMG}">`))).toBe(CARD_IMG);
        await vi.waitFor(() => expect(server.files).toContain(`${urlKey(CARD_IMG)}.webp`));

        expect(srcOf(render(`<img src="${CARD_IMG}">`))).toBe(cachedPath(urlKey(CARD_IMG)));
        expect(proxied()).toHaveLength(1);
    });

    it('swaps an image already in the folder without fetching it', async () => {
        await boot([`${urlKey(CARD_IMG)}.webp`]);

        expect(srcOf(render(`<img src="${CARD_IMG}" srcset="${CARD_IMG} 2x">`))).toBe(cachedPath(urlKey(CARD_IMG)));
        expect(render(`<img src="${CARD_IMG}" srcset="${CARD_IMG} 2x">`)).not.toContain('srcset');
        expect(proxied()).toHaveLength(0);
    });

    it('never fetches an image that is not in the card', async () => {
        render(`<img src="${OTHER_IMG}">`);
        await new Promise(r => setTimeout(r, 20));
        expect(proxied()).toHaveLength(0);
    });

    it('fetches only through the proxy', async () => {
        render(`<img src="${CARD_IMG}">`);
        await vi.waitFor(() => expect(proxied()).toHaveLength(1));
        expect(server.calls).not.toContain(CARD_IMG);
    });

    it('queues a repeated image once', async () => {
        render(`<img src="${CARD_IMG}"><img src="${CARD_IMG}">`);
        render(`<img src="${CARD_IMG}">`);
        await vi.waitFor(() => expect(server.files).toHaveLength(1));
        expect(proxied()).toHaveLength(1);
    });

    it('skips animated GIFs and does not retry them', async () => {
        render(`<img src="${CARD_GIF}">`);
        await vi.waitFor(() => expect(proxied()).toHaveLength(1));
        await new Promise(r => setTimeout(r, 20));
        render(`<img src="${CARD_GIF}">`);
        await new Promise(r => setTimeout(r, 20));
        expect(server.files).toHaveLength(0);
        expect(proxied()).toHaveLength(1);
    });

    it('turning it on reads the folder and serves what is there', async () => {
        settings.enabled = false;
        await boot([`${urlKey(CARD_IMG)}.webp`]);
        expect(cache.cachedCount()).toBeNull();
        settings.enabled = true;
        cache.setImageCacheEnabled(true);
        await vi.waitFor(() => expect(cache.cachedCount()).toBe(1));
        expect(srcOf(render(`<img src="${CARD_IMG}">`))).toBe(cachedPath(urlKey(CARD_IMG)));
    });

    it('does nothing when disabled', async () => {
        settings.enabled = false;
        await boot([`${urlKey(CARD_IMG)}.webp`]);
        expect(srcOf(render(`<img src="${CARD_IMG}">`))).toBe(CARD_IMG);
        await new Promise(r => setTimeout(r, 20));
        expect(server.calls).toHaveLength(0);
    });

    it('honours Forbid external media: no swap and no download', async () => {
        await boot([`${urlKey(CARD_IMG)}.webp`]);

        ctx.powerUserSettings.forbid_external_media = true;
        expect(srcOf(render(`<img src="${CARD_IMG}">`))).toBe(CARD_IMG);
        await new Promise(r => setTimeout(r, 20));
        expect(proxied()).toHaveLength(0);
    });

    it('stays out of group chats', async () => {
        ctx.groupId = 'g1';
        render(`<img src="${CARD_IMG}">`);
        await new Promise(r => setTimeout(r, 20));
        expect(proxied()).toHaveLength(0);
    });

    it('stops and warns once when the CORS proxy is off', async () => {
        server.proxyEnabled = false;
        render(`<img src="${CARD_IMG}">`);
        await vi.waitFor(() => expect(toastr.warning).toHaveBeenCalledTimes(1));
        render(`<img src="${CARD_GIF}">`);
        await new Promise(r => setTimeout(r, 20));
        expect(proxied()).toHaveLength(1);
        expect(server.files).toHaveLength(0);
    });

    it('leaves relative and data: images alone', () => {
        expect(srcOf(render('<img src="/user/images/x.webp">'))).toBe('/user/images/x.webp');
        expect(srcOf(render('<img src="data:image/webp;base64,AAAA">'))).toBe('data:image/webp;base64,AAAA');
        expect(server.calls).toHaveLength(0);
    });
});

describe('clearCache', () => {
    it('deletes every file in the folder and stops serving them', async () => {
        render(`<img src="${CARD_IMG}">`);
        await vi.waitFor(() => expect(cache.cachedCount()).toBe(1));
        server.files.push('stray.webp');

        const result = await cache.clearCache();
        expect(result).toEqual({ deleted: 2, failed: 0 });
        expect(server.files).toHaveLength(0);
        expect(cache.cachedCount()).toBe(0);

        // The next render shows the remote image and caches it afresh.
        expect(srcOf(render(`<img src="${CARD_IMG}">`))).toBe(CARD_IMG);
        await vi.waitFor(() => expect(cache.cachedCount()).toBe(1));
    });

    it('reports changes to subscribers', async () => {
        const seen = [];
        cache.onCacheChange(n => seen.push(n));
        render(`<img src="${CARD_IMG}">`);
        await vi.waitFor(() => expect(seen).toContain(1));
        await cache.clearCache();
        expect(seen.at(-1)).toBe(0);
    });
});
