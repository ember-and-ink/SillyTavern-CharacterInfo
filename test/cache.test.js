import { describe, it, expect } from 'vitest';
import {
    CACHE_FOLDER,
    urlKey,
    cachedPath,
    isRemoteUrl,
    keysFromListing,
    proxyPath,
    sniffImageType,
    planFor,
    isAnimatedWebp,
    scaledDimensions,
    cardText,
} from '../cache.js';

// 2x2 images written by Pillow: real encoder output, no third-party art in the
// repo. The detectors were also run out of tree over real card media from
// aspect-archive's galleries: 1,574 WebP (1,560 still -> fit, 14 animated ->
// store) and 11 GIF (all animated -> skip-animated); and over 4,633 card PNGs
// (all -> encode, none mistaken for APNG despite the large tEXt chunks ahead
// of IDAT).
const FIXTURES = {
    webp: 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=',
    animatedWebp: 'UklGRsQAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAAAAAAAAABBTk1GSgAAAAAAAAAAAAEAAAEAAGQAAAJWUDggMgAAADABAJ0BKgIAAgABQCYloAADcAD+8ut///mwP/bz/wR6Af//0uD//pcH//S4P/SkAAAAQU5NRkYAAAAAAAAAAAABAAABAABkAAAAVlA4IC4AAAA0AQCdASoCAAIAAAAmJaAAA3AA/vtV4///S4P/+lwf/9Lg/9Lg//rV5Vesq6AA',
    png: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==',
    apng: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAACAAAAAgAAAAAAAAAAAAEACgAA6FTcAAAAABBJREFUeJxj/M8AAkxgkgEADR0BA4LJcf8AAAAaZmNUTAAAAAEAAAACAAAAAgAAAAAAAAAAAAEACgAAcyc21AAAABZmZEFUAAAAAnicY2Rg+M/AwMDEAAYACx8BAyVgX34AAAAASUVORK5CYII=',
    gif: 'R0lGODdhAgACAIEAAP8AAAAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7',
    animatedGif: 'R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBCgABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7',
    jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z',
};
const bytes = name => new Uint8Array(Buffer.from(FIXTURES[name], 'base64'));

// URL shapes taken from the real card corpus.
const DATACAT_A = 'https://media.datacat.run/media/archive/v1/alpha/media-approved/pBE1NUhsNwQCZJK3XZA8s.webp/0501d0ff901a583e8ee59edb3ef1a76d48a8c9f891984b74f891bea708f672f3';
const DATACAT_B = 'https://media.datacat.run/media/archive/v1/alpha/media-approved/bK3DvisbKK9eMiv5nZZR-.webp/ba559546293bf40db01b5d1fc798db50cc5584f656026ea57f89593c9d900d53';
const POSTIMG_PARENS = 'https://i.postimg.cc/CLPDhrp9/(16).jpg';

describe('urlKey', () => {
    it('is 16 lowercase hex characters and stable', () => {
        expect(urlKey(DATACAT_A)).toMatch(/^[0-9a-f]{16}$/);
        expect(urlKey(DATACAT_A)).toBe(urlKey(DATACAT_A));
    });

    it('matches the published FNV-1a 64 vectors', () => {
        expect(urlKey('')).toBe('cbf29ce484222325');
        expect(urlKey('a')).toBe('af63dc4c8601ec8c');
        expect(urlKey('foobar')).toBe('85944171f73967e8');
    });

    it('keeps URLs apart that differ only after the extension', () => {
        // datacat puts a required hash segment after `.webp`; CharacterLibrary
        // once truncated it and fetched 404s. Exact-URL keys can't do that.
        expect(urlKey(DATACAT_A)).not.toBe(urlKey(DATACAT_A.replace(/\/[0-9a-f]{64}$/, '')));
        expect(urlKey(DATACAT_A)).not.toBe(urlKey(DATACAT_B));
    });

    it('hashes UTF-8 bytes, not UTF-16 code units', () => {
        expect(urlKey('https://example.com/é.png')).not.toBe(urlKey('https://example.com/e.png'));
    });
});

describe('cachedPath / keysFromListing', () => {
    it('builds the served path inside the cache folder', () => {
        expect(cachedPath('0123456789abcdef')).toBe(`/user/images/${CACHE_FOLDER}/0123456789abcdef.webp`);
    });

    it('reads only well-formed cache names from a folder listing', () => {
        const keys = keysFromListing([
            '0123456789abcdef.webp',
            'fedcba9876543210.webp',
            'notakey.webp',
            '0123456789abcdef.png',
            '0123456789ABCDEF.webp',
        ]);
        expect([...keys].sort()).toEqual(['0123456789abcdef', 'fedcba9876543210']);
    });

    it('tolerates a non-array listing', () => {
        expect(keysFromListing(undefined).size).toBe(0);
    });
});

describe('isRemoteUrl', () => {
    it('accepts absolute http(s) only', () => {
        expect(isRemoteUrl(DATACAT_A)).toBe(true);
        expect(isRemoteUrl('HTTP://EXAMPLE.COM/x.png')).toBe(true);
        expect(isRemoteUrl('/user/images/x.webp')).toBe(false);
        expect(isRemoteUrl('data:image/png;base64,AAAA')).toBe(false);
        expect(isRemoteUrl('//cdn.example.com/x.png')).toBe(false);
        expect(isRemoteUrl(null)).toBe(false);
    });
});

describe('proxyPath', () => {
    it('encodes the whole URL into one path segment', () => {
        expect(proxyPath('https://a.com/b c.png?x=1&y=2'))
            .toBe('/proxy/https%3A%2F%2Fa.com%2Fb%20c.png%3Fx%3D1%26y%3D2');
    });

    it('escapes parentheses, which some proxies refuse literally', () => {
        expect(proxyPath(POSTIMG_PARENS)).toBe('/proxy/https%3A%2F%2Fi.postimg.cc%2FCLPDhrp9%2F%2816%29.jpg');
    });
});

describe('sniffImageType / planFor', () => {
    it('identifies formats by magic bytes', () => {
        expect(sniffImageType(bytes('webp'))).toBe('webp');
        expect(sniffImageType(bytes('png'))).toBe('png');
        expect(sniffImageType(bytes('gif'))).toBe('gif');
        expect(sniffImageType(bytes('jpeg'))).toBe('jpeg');
        expect(sniffImageType(new TextEncoder().encode('<!DOCTYPE html><html>'))).toBe('unknown');
        expect(sniffImageType(new Uint8Array(4))).toBe('unknown');
    });

    it('stores animated WebP as downloaded', () => {
        expect(isAnimatedWebp(bytes('animatedWebp'))).toBe(true);
        expect(planFor(bytes('animatedWebp'))).toBe('store');
    });

    it('fits a still WebP (kept as-is unless oversized)', () => {
        expect(isAnimatedWebp(bytes('webp'))).toBe(false);
        expect(planFor(bytes('webp'))).toBe('fit');
    });

    it('re-encodes stills', () => {
        expect(planFor(bytes('png'))).toBe('encode');
        expect(planFor(bytes('gif'))).toBe('encode');
        expect(planFor(bytes('jpeg'))).toBe('encode');
    });

    it('skips animations a canvas would freeze', () => {
        expect(planFor(bytes('animatedGif'))).toBe('skip-animated');
        expect(planFor(bytes('apng'))).toBe('skip-animated');
    });

    it('skips anything that is not an image, such as an error page', () => {
        expect(planFor(new TextEncoder().encode('Circular requests are not allowed'))).toBe('skip-unknown');
    });
});

describe('scaledDimensions', () => {
    it('leaves images that fit alone', () => {
        expect(scaledDimensions(2048, 1000)).toBeNull();
    });

    it('fits the longest side to 2048', () => {
        expect(scaledDimensions(4096, 2048)).toEqual({ w: 2048, h: 1024 });
    });

    it('keeps the shortest side at least 512', () => {
        expect(scaledDimensions(8192, 600)).toEqual({ w: 6991, h: 512 });
    });
});

describe('cardText', () => {
    it('joins every field that can carry an image, alternate greetings included', () => {
        const text = cardText({
            data: {
                creator_notes: 'notes',
                description: 'desc',
                first_mes: 'hi',
                alternate_greetings: ['alt one', '', 'alt three'],
            },
        });
        for (const part of ['notes', 'desc', 'hi', 'alt one', 'alt three']) expect(text).toContain(part);
    });

    it('falls back to the top-level mirror for shallow characters', () => {
        expect(cardText({ creatorcomment: 'top-level notes', first_mes: 'top hi' })).toContain('top-level notes');
    });

    it('is empty for nothing', () => {
        expect(cardText(undefined)).toBe('');
    });
});
