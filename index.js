/**
 * Image Archiver for SillyTavern
 *
 * Finds remote images embedded in chat messages and character greetings
 * (catbox, imgchest, imagedelivery, charhub, ...), downloads them to the
 * user's image folder (data/<user>/user/images/<character>/) and rewrites
 * the embeds to point at the local copy, so they keep working after the
 * remote host deletes them.
 *
 * Downloads go through SillyTavern's own server (/api/search/visit), so the
 * browser's CORS rules don't get in the way and no config change is needed.
 */

const MODULE = 'image_archiver';
const LOG = '[Image Archiver]';

const DEFAULTS = Object.freeze({
    autoArchiveChats: false,
    autoArchiveNewMessages: false,
    autoArchiveCard: false,
    bareLinks: true,
    /** @type {Record<string, string>} remote URL -> local path */
    cache: {},
});

const CONCURRENCY = 3;

/** URLs that failed this session; not retried until reload or a manual run. */
const failedThisSession = new Map();
let busy = false;
let pendingAuto = null;

const ctx = () => SillyTavern.getContext();

function settings() {
    const all = ctx().extensionSettings;
    all[MODULE] ??= {};
    for (const [key, value] of Object.entries(DEFAULTS)) {
        if (all[MODULE][key] === undefined) {
            all[MODULE][key] = structuredClone(value);
        }
    }
    return all[MODULE];
}

// ---------------------------------------------------------------------------
// URL discovery
// ---------------------------------------------------------------------------

const URL_CHARS = '[^\\s"\'<>()\\[\\]`]+';
const PATTERNS = [
    // Markdown image: ![alt](url "title") or ![alt](<url>)
    new RegExp(`!\\[[^\\]]*\\]\\(\\s*<?(https?://${URL_CHARS})>?(?:\\s+["'][^"']*["'])?\\s*\\)`, 'gi'),
    // HTML media attributes: <img src=...>, <video poster=...>, <source src=...>
    new RegExp(`<(?:img|source|video|audio|image)\\b[^>]*?\\s(?:src|poster|href|xlink:href)\\s*=\\s*["']?(https?://${URL_CHARS})`, 'gi'),
    // CSS: url(...) inside style attributes / <style> blocks
    new RegExp(`url\\(\\s*["']?(https?://${URL_CHARS})["']?\\s*\\)`, 'gi'),
];
// Bare links that obviously point at a media file
const BARE_MEDIA = new RegExp(`(https?://${URL_CHARS}\\.(?:png|jpe?g|jfif|gif|webp|bmp|mp4|webm)(?:\\?${URL_CHARS})?)`, 'gi');

/**
 * @param {string} text
 * @returns {Set<string>} remote media URLs found in the text
 */
function extractUrls(text) {
    const found = new Set();
    if (typeof text !== 'string' || !text.includes('http')) {
        return found;
    }
    const patterns = settings().bareLinks ? [...PATTERNS, BARE_MEDIA] : PATTERNS;
    for (const pattern of patterns) {
        pattern.lastIndex = 0;
        for (const match of text.matchAll(pattern)) {
            // HTML-escaped ampersands are kept literally in the text, so keep them in the key too
            const url = match[1].replace(/[.,;:!?]+$/, '');
            found.add(url);
        }
    }
    return found;
}

/**
 * Replaces every remote URL with its local path.
 * Longest URLs first so a URL that prefixes another one can't break it.
 * @param {string} text
 * @param {Map<string, string>} map
 */
function replaceUrls(text, map) {
    if (typeof text !== 'string') return text;
    const keys = [...map.keys()].sort((a, b) => b.length - a.length);
    for (const remote of keys) {
        if (text.includes(remote)) {
            text = text.split(remote).join(map.get(remote));
        }
    }
    return text;
}

// ---------------------------------------------------------------------------
// Downloading
// ---------------------------------------------------------------------------

/** cyrb53 string hash -> hex. Deterministic, so the same URL maps to the same file. */
function hash(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

/** Identify the file type from its first bytes. Returns an extension the upload endpoint accepts. */
function sniffFormat(bytes) {
    const b = (i) => bytes[i];
    const ascii = (start, len) => String.fromCharCode(...bytes.slice(start, start + len));
    if (b(0) === 0x89 && ascii(1, 3) === 'PNG') return 'png';
    if (b(0) === 0xFF && b(1) === 0xD8 && b(2) === 0xFF) return 'jpg';
    if (ascii(0, 4) === 'GIF8') return 'gif';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'webp';
    if (ascii(0, 2) === 'BM') return 'bmp';
    if (b(0) === 0x1A && b(1) === 0x45 && b(2) === 0xDF && b(3) === 0xA3) return 'webm';
    if (ascii(4, 4) === 'ftyp') {
        const brand = ascii(8, 4);
        if (brand.startsWith('avi') || brand.startsWith('hei') || brand.startsWith('mif')) return null; // AVIF/HEIC not storable
        return 'mp4';
    }
    return null;
}

function makeFileName(url) {
    let base = '';
    try {
        const segments = new URL(url).pathname.split('/').filter(Boolean);
        // imagedelivery.net style URLs end in a variant name ("public"); use the segment before it
        const generic = /^(public|original|full|image|file|download|raw|view|\d{1,4}x\d{1,4})$/i;
        while (segments.length && generic.test(segments[segments.length - 1].replace(/\.[^.]+$/, ''))) {
            segments.pop();
        }
        base = decodeURIComponent(segments.pop() ?? '');
    } catch { /* keep empty */ }
    base = base.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    return `${base || 'image'}_${hash(url).slice(0, 10)}`;
}

/**
 * Turns a character name into a folder name that is safe on every OS and in every URL.
 * Dots, spaces, %, #, accents and other special characters become "_",
 * e.g. "Dr. J.R. Test" -> "Dr_J_R_Test", "100% Girl" -> "100_Girl", "Élise" -> "Elise".
 * Names with no usable letters (e.g. only Japanese) get a stable hash so they stay separate.
 */
function safeFolderName(name) {
    const original = String(name ?? '').trim();
    const ascii = original.normalize('NFKD').replace(/[̀-ͯ]/g, '');
    const slug = ascii.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/_+/g, '_').replace(/^[_-]+|[_-]+$/g, '').slice(0, 60);
    if (!slug) {
        return original ? `character_${hash(original).slice(0, 8)}` : 'image-archive';
    }
    // Windows reserved device names can't be folder names
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(slug)) {
        return `${slug}_`;
    }
    return slug;
}

/** True for "/user/images/<safe folder>/<file>" paths made by this version. */
function isSafeLocalPath(localPath) {
    const rest = String(localPath).replace(/^\//, '').split('/').slice(2);
    if (rest.length !== 2) return false;
    let folder;
    try { folder = decodeURIComponent(rest[0]); } catch { return false; }
    return folder === safeFolderName(folder);
}

/** Percent-encode each path segment so spaces/parentheses don't break Markdown. */
function encodeLocalPath(path) {
    return path.split('/').map(seg => encodeURIComponent(seg).replace(/[()'!*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');
}

async function localFileExists(localPath) {
    try {
        const res = await fetch(localPath, { method: 'HEAD', cache: 'no-store' });
        return res.ok;
    } catch {
        return false;
    }
}

function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

/**
 * Downloads one remote URL into the user's images folder.
 * @param {string} url
 * @param {string} folder character name used as sub-folder
 * @returns {Promise<string|null>} local path, or null on failure
 */
async function archiveUrl(url, folder) {
    const s = settings();
    const cached = s.cache[url];
    if (cached && isSafeLocalPath(cached) && await localFileExists(cached)) {
        return cached;
    }

    // fetch() decodes HTML entities in the text for us only when rendered; undo the common one here
    const fetchUrl = url.replace(/&amp;/g, '&');
    const { getRequestHeaders } = ctx();

    const res = await fetch('/api/search/visit', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ url: fetchUrl, html: false }),
    });
    if (!res.ok) {
        throw new Error(`remote fetch failed (HTTP ${res.status})`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const format = sniffFormat(bytes);
    if (!format) {
        throw new Error(`not a supported image/video (${res.headers.get('content-type') || 'unknown type'})`);
    }

    const local = await saveBytes(bytes, format, folder, makeFileName(url));
    s.cache[url] = local;
    ctx().saveSettingsDebounced();
    return local;
}

/**
 * Stores file bytes in user/images/<safe folder>/<fileName>.<format>.
 * @returns {Promise<string>} encoded local path
 */
async function saveBytes(bytes, format, folder, fileName) {
    const upload = await fetch('/api/images/upload', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({
            image: bytesToBase64(bytes),
            format,
            ch_name: safeFolderName(folder),
            filename: fileName,
        }),
    });
    if (!upload.ok) {
        throw new Error(`saving failed (HTTP ${upload.status})`);
    }
    const { path } = await upload.json();
    return encodeLocalPath(path);
}

/**
 * Downloads a batch of URLs with limited concurrency.
 * @param {Map<string, string>} urlToFolder
 * @param {{ retryFailed?: boolean, onProgress?: (done:number,total:number)=>void }} options
 * @returns {Promise<{ map: Map<string,string>, failed: {url:string, error:string}[] }>}
 */
async function archiveUrls(urlToFolder, { retryFailed = false, onProgress } = {}) {
    const map = new Map();
    const failed = [];
    const queue = [...urlToFolder.entries()].filter(([url]) => retryFailed || !failedThisSession.has(url));
    const total = queue.length;
    let done = 0;

    const worker = async () => {
        while (queue.length) {
            const [url, folder] = queue.shift();
            try {
                const local = await archiveUrl(url, folder);
                map.set(url, local);
                failedThisSession.delete(url);
            } catch (error) {
                const message = error?.message || String(error);
                failedThisSession.set(url, message);
                failed.push({ url, error: message });
                console.warn(LOG, 'Could not archive', url, '-', message);
            }
            onProgress?.(++done, total);
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));
    return { map, failed };
}

// ---------------------------------------------------------------------------
// Repairing local links that no longer resolve
// ---------------------------------------------------------------------------

// A local image link: "/user/images/..." or "user/images/..." that isn't part of a remote URL
const LOCAL_LINK = /(?<=^|[\s("'=])\/?user\/images\/[^\s"'<>()[\]`]+/g;

function safeDecode(value) {
    try { return decodeURIComponent(value); } catch { return value; }
}

/** filename -> folder for everything in user/images, built once per repair run. */
async function buildImageIndex() {
    const { getRequestHeaders } = ctx();
    const index = new Map();
    const res = await fetch('/api/images/folders', { method: 'POST', headers: getRequestHeaders() });
    if (!res.ok) return index;
    const folders = await res.json();
    for (const folder of folders) {
        const list = await fetch('/api/images/list', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ folder, type: 0b111 }),
        });
        if (!list.ok) continue;
        for (const file of await list.json()) {
            const name = typeof file === 'string' ? file : file?.name;
            if (name && !index.has(name)) index.set(name, folder);
        }
    }
    return index;
}

/**
 * Finds local image links that are broken or stored in a folder with an unsafe name, and moves
 * them into a safe folder. SillyTavern's text formatting rewrites "..." to "…" (and similar), so a
 * link into a folder like "Wait... what" points to a file that exists but can't be shown.
 *
 * For each such link the working file is found by, in order:
 *   1. the same file already present in the safe folder,
 *   2. copying the file from where the link points (it usually still exists on disk),
 *   3. the same file name found in any other images folder,
 *   4. downloading it again from the original address remembered in the cache.
 * @param {string[]} texts
 * @param {string} fallbackFolder folder used when a link has no folder of its own
 * @returns {Promise<Map<string,string>>} old link -> new link
 */
async function repairLocalLinks(texts, fallbackFolder) {
    const repair = new Map();
    const links = new Set();
    for (const text of texts) {
        if (typeof text !== 'string' || !text.includes('user/images/')) continue;
        for (const match of text.matchAll(LOCAL_LINK)) links.add(match[0]);
    }
    if (!links.size) return repair;

    const s = settings();
    let index = null;

    /** Copies an existing local file into the safe folder. */
    const copyInto = async (sourcePath, folder, fileName) => {
        const res = await fetch(sourcePath, { cache: 'no-store' });
        if (!res.ok) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        const format = sniffFormat(bytes);
        if (!format) return null;
        const baseName = fileName.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || `image_${hash(sourcePath).slice(0, 10)}`;
        return saveBytes(bytes, format, folder, baseName);
    };

    for (const link of links) {
        const absolute = link.startsWith('/') ? link : `/${link}`;
        const rest = absolute.split('/').slice(3); // after "", "user", "images"
        const hasFolder = rest.length >= 2;
        const folderName = hasFolder ? safeDecode(rest.slice(0, -1).join('/')) : fallbackFolder;
        const fileName = safeDecode(rest[rest.length - 1] ?? '');
        const safeFolder = safeFolderName(folderName);
        const folderIsSafe = hasFolder && rest.length === 2 && safeDecode(rest[0]) === safeFolder;

        if (!fileName) continue;
        if ((folderIsSafe || !hasFolder) && await localFileExists(absolute)) continue;

        let fixed = null;
        try {
            // 1) Already moved before
            const candidate = encodeLocalPath(`/user/images/${safeFolder}/${fileName}`);
            if (candidate !== absolute && await localFileExists(candidate)) fixed = candidate;

            // 2) Copy it from where the link points
            if (!fixed) fixed = await copyInto(absolute, folderName, fileName);

            // 3) Same file name in another folder
            if (!fixed) {
                index ??= await buildImageIndex();
                const foundIn = index.get(fileName);
                if (foundIn) fixed = await copyInto(encodeLocalPath(`/user/images/${foundIn}/${fileName}`), folderName, fileName);
            }

            // 4) Download again from the original address
            if (!fixed) {
                const remote = Object.keys(s.cache).find(url => s.cache[url] === absolute || s.cache[url] === link);
                if (remote) {
                    delete s.cache[remote];
                    fixed = await archiveUrl(remote, folderName);
                }
            }
        } catch (error) {
            console.warn(LOG, 'Could not repair', link, '-', error?.message || error);
        }

        if (fixed && fixed !== link) {
            repair.set(link, fixed);
            // Point remembered downloads at the new location too
            for (const [url, local] of Object.entries(s.cache)) {
                if (local === absolute || local === link) s.cache[url] = fixed;
            }
            ctx().saveSettingsDebounced();
        } else if (!fixed) {
            console.warn(LOG, 'Local image is missing and its original address is unknown:', link);
        }
    }
    return repair;
}

// ---------------------------------------------------------------------------
// Chat / card processing
// ---------------------------------------------------------------------------

/** All editable text slots of a chat message. */
function messageTexts(msg) {
    const out = [msg.mes];
    if (Array.isArray(msg.swipes)) out.push(...msg.swipes);
    if (msg.extra?.display_text) out.push(msg.extra.display_text);
    if (Array.isArray(msg.swipe_info)) {
        for (const info of msg.swipe_info) {
            if (info?.extra?.display_text) out.push(info.extra.display_text);
        }
    }
    return out;
}

/** Applies the URL map to every text slot of a message. Returns true if anything changed. */
function rewriteMessage(msg, map) {
    let changed = false;
    const apply = (value) => {
        const next = replaceUrls(value, map);
        if (next !== value) changed = true;
        return next;
    };
    msg.mes = apply(msg.mes);
    if (Array.isArray(msg.swipes)) msg.swipes = msg.swipes.map(apply);
    if (msg.extra?.display_text) msg.extra.display_text = apply(msg.extra.display_text);
    if (Array.isArray(msg.swipe_info)) {
        for (const info of msg.swipe_info) {
            if (info?.extra?.display_text) info.extra.display_text = apply(info.extra.display_text);
        }
    }
    return changed;
}

/** Collects URL -> folder for a list of messages. */
function collectFromMessages(messages, fallbackFolder) {
    const urlToFolder = new Map();
    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        const folder = (!msg.is_user && !msg.is_system && msg.name) ? msg.name : fallbackFolder;
        for (const text of messageTexts(msg)) {
            for (const url of extractUrls(text)) {
                if (!urlToFolder.has(url)) urlToFolder.set(url, folder);
            }
        }
    }
    return urlToFolder;
}

/**
 * Downloads remote images and repairs broken local links for a list of messages.
 * Fills result.found / archived / repaired / failed and returns old text -> new text map.
 */
async function processMessages(messages, fallbackFolder, result, { retryFailed, onProgress }) {
    const urlToFolder = collectFromMessages(messages, fallbackFolder);
    result.found = urlToFolder.size;
    const map = new Map();
    if (urlToFolder.size) {
        const archived = await archiveUrls(urlToFolder, { retryFailed, onProgress });
        result.failed = archived.failed;
        result.archived = archived.map.size;
        for (const [k, v] of archived.map) map.set(k, v);
    }
    const texts = messages.filter(m => m && typeof m === 'object').flatMap(messageTexts);
    const repaired = await repairLocalLinks(texts, fallbackFolder);
    result.repaired = repaired.size;
    for (const [k, v] of repaired) map.set(k, v);
    return map;
}

function currentFolderName() {
    const c = ctx();
    if (c.groupId) {
        return c.groups.find(g => g.id === c.groupId)?.name || 'group';
    }
    return c.name2 || 'image-archive';
}

/**
 * Archives every remote image in the open chat.
 * @returns {Promise<{found:number, archived:number, failed:{url:string,error:string}[], messages:number}>}
 */
async function archiveCurrentChat({ retryFailed = false, onProgress } = {}) {
    const c = ctx();
    const chatId = c.getCurrentChatId();
    const result = { found: 0, archived: 0, repaired: 0, failed: [], messages: 0 };
    if (!chatId || !Array.isArray(c.chat) || !c.chat.length) return result;

    const map = await processMessages(c.chat, currentFolderName(), result, { retryFailed, onProgress });
    if (!map.size) return result;

    // The user may have switched chats while we were downloading
    if (ctx().getCurrentChatId() !== chatId) {
        console.info(LOG, 'Chat changed during download; files are saved and will be linked next time this chat opens.');
        return result;
    }

    const chat = ctx().chat;
    for (let i = 0; i < chat.length; i++) {
        if (rewriteMessage(chat[i], map)) {
            result.messages++;
            if (document.querySelector(`#chat .mes[mesid="${i}"]`)) {
                ctx().updateMessageBlock(i, chat[i]);
            }
        }
    }
    if (result.messages) {
        await ctx().saveChat();
    }
    return result;
}

/** Archives images in the greetings and creator notes of a character card. */
async function archiveCharacterCard(chid, { retryFailed = false, onProgress } = {}) {
    const c = ctx();
    const result = { found: 0, archived: 0, repaired: 0, failed: [], fields: 0 };
    if (chid === undefined || chid === null || !c.characters[chid]) return result;

    await c.unshallowCharacter(chid);
    const char = c.characters[chid];
    const folder = char.name;

    const fields = {
        first_mes: char.first_mes ?? char.data?.first_mes ?? '',
        alternate_greetings: [...(char.data?.alternate_greetings ?? [])],
        creator_notes: char.data?.creator_notes ?? char.creatorcomment ?? '',
    };
    const allTexts = [fields.first_mes, ...fields.alternate_greetings, fields.creator_notes];
    const urlToFolder = new Map();
    for (const text of allTexts) {
        for (const url of extractUrls(text)) urlToFolder.set(url, folder);
    }
    result.found = urlToFolder.size;

    const map = new Map();
    if (urlToFolder.size) {
        const archived = await archiveUrls(urlToFolder, { retryFailed, onProgress });
        result.failed = archived.failed;
        result.archived = archived.map.size;
        for (const [k, v] of archived.map) map.set(k, v);
    }
    const repaired = await repairLocalLinks(allTexts, folder);
    result.repaired = repaired.size;
    for (const [k, v] of repaired) map.set(k, v);
    if (!map.size) return result;

    const next = {
        first_mes: replaceUrls(fields.first_mes, map),
        alternate_greetings: fields.alternate_greetings.map(g => replaceUrls(g, map)),
        creator_notes: replaceUrls(fields.creator_notes, map),
    };
    result.fields = Number(next.first_mes !== fields.first_mes)
        + next.alternate_greetings.filter((g, i) => g !== fields.alternate_greetings[i]).length
        + Number(next.creator_notes !== fields.creator_notes);
    if (!result.fields) return result;

    const res = await fetch('/api/characters/merge-attributes', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body: JSON.stringify({
            avatar: char.avatar,
            first_mes: next.first_mes,
            creatorcomment: next.creator_notes,
            data: next,
        }),
    });
    if (!res.ok) {
        throw new Error(`Saving the character card failed (HTTP ${res.status})`);
    }

    // Keep the in-memory copy in sync
    char.first_mes = next.first_mes;
    char.creatorcomment = next.creator_notes;
    if (char.data) Object.assign(char.data, next);
    if (String(c.characterId) === String(chid)) {
        $('#firstmessage_textarea').val(next.first_mes);
        $('#creator_notes_textarea').val(next.creator_notes);
    }
    return result;
}

/** Archives every chat file of a character, including ones not currently open. */
async function archiveAllCharacterChats(chid, { retryFailed = false, onProgress } = {}) {
    const c = ctx();
    const char = c.characters[chid];
    const result = { chats: 0, found: 0, archived: 0, repaired: 0, failed: [], messages: 0 };
    if (!char) return result;

    const listRes = await fetch('/api/characters/chats', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body: JSON.stringify({ avatar_url: char.avatar, simple: true }),
    });
    if (!listRes.ok) throw new Error(`Could not list chats (HTTP ${listRes.status})`);
    const list = await listRes.json();
    if (!Array.isArray(list)) return result;

    const currentId = c.getCurrentChatId();
    const isCurrentChar = String(c.characterId) === String(chid) && !c.groupId;
    const failedUrls = new Set();

    for (const [index, entry] of list.entries()) {
        const fileId = entry.file_id ?? String(entry.file_name).replace(/\.jsonl$/, '');
        const progress = (d, t) => onProgress?.(`chat ${index + 1}/${list.length}: ${d}/${t}`);
        let r;
        if (isCurrentChar && fileId === currentId) {
            r = await archiveCurrentChat({ retryFailed, onProgress: progress });
        } else {
            r = await archiveChatFile(char, fileId, { retryFailed, onProgress: progress });
        }
        result.chats++;
        result.found += r.found;
        result.archived += r.archived;
        result.messages += r.messages;
        result.repaired += r.repaired ?? 0;
        for (const f of r.failed) {
            if (!failedUrls.has(f.url)) { failedUrls.add(f.url); result.failed.push(f); }
        }
        // Don't keep hammering a dead URL across every chat in this run
        retryFailed = false;
    }
    return result;
}

async function archiveChatFile(char, fileId, { retryFailed, onProgress }) {
    const c = ctx();
    const result = { found: 0, archived: 0, repaired: 0, failed: [], messages: 0 };
    const getRes = await fetch('/api/chats/get', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body: JSON.stringify({ ch_name: char.name, file_name: fileId, avatar_url: char.avatar }),
    });
    if (!getRes.ok) throw new Error(`Could not load chat ${fileId}`);
    const data = await getRes.json();
    if (!Array.isArray(data) || data.length < 2) return result;

    const messages = data.slice(1);
    const map = await processMessages(messages, char.name, result, { retryFailed, onProgress });
    if (!map.size) return result;

    for (const msg of messages) {
        if (rewriteMessage(msg, map)) result.messages++;
    }
    if (!result.messages) return result;

    const saveRes = await fetch('/api/chats/save', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body: JSON.stringify({ ch_name: char.name, file_name: fileId, chat: data, avatar_url: char.avatar }),
    });
    if (!saveRes.ok) throw new Error(`Could not save chat ${fileId} (HTTP ${saveRes.status})`);
    return result;
}

// ---------------------------------------------------------------------------
// Running jobs, UI, events
// ---------------------------------------------------------------------------

function setStatus(text) {
    $('#image_archiver_status').text(text);
}

function describe(r, what) {
    if (!r.found && !r.repaired) return `No remote images found in ${what}.`;
    let text = `${what}: ${r.archived}/${r.found} image(s) archived locally`;
    if (r.repaired) text += `, ${r.repaired} local link(s) repaired`;
    if (r.messages !== undefined) text += `, ${r.messages} message(s) updated`;
    if (r.fields !== undefined) text += `, ${r.fields} field(s) updated`;
    if (r.failed.length) text += `. ${r.failed.length} failed (dead or not an image)`;
    return text + '.';
}

/**
 * Runs a job exclusively; reports to the status line and optionally a toast.
 * @param {() => Promise<any>} job
 */
async function runExclusive(job, { quiet = false } = {}) {
    if (busy) {
        if (!quiet) toastr.info('Image Archiver is already working, please wait.');
        return null;
    }
    busy = true;
    $('.image_archiver_button').addClass('image-archiver-disabled');
    try {
        return await job();
    } catch (error) {
        console.error(LOG, error);
        setStatus(`Error: ${error.message}`);
        if (!quiet) toastr.error(error.message, 'Image Archiver');
        return null;
    } finally {
        busy = false;
        $('.image_archiver_button').removeClass('image-archiver-disabled');
    }
}

async function runChat({ quiet = false, retryFailed = !quiet } = {}) {
    return runExclusive(async () => {
        const r = await archiveCurrentChat({ retryFailed, onProgress: (d, t) => setStatus(`Archiving chat images ${d}/${t}…`) });
        const text = describe(r, 'Current chat');
        setStatus(text);
        if (!quiet || r.messages) {
            if (r.messages || !quiet) (r.failed.length ? toastr.warning : toastr.success)(text, 'Image Archiver', { timeOut: quiet ? 3000 : 6000 });
        }
        return r;
    }, { quiet });
}

async function runCard({ quiet = false, retryFailed = !quiet } = {}) {
    return runExclusive(async () => {
        const c = ctx();
        if (c.characterId === undefined || c.groupId) {
            if (!quiet) toastr.info('Open a character chat first.');
            return null;
        }
        const r = await archiveCharacterCard(c.characterId, { retryFailed, onProgress: (d, t) => setStatus(`Archiving card images ${d}/${t}…`) });
        const text = describe(r, 'Character card');
        setStatus(text);
        if (!quiet || r.fields) (r.failed.length ? toastr.warning : toastr.success)(text, 'Image Archiver');
        return r;
    }, { quiet });
}

async function runAllChats() {
    return runExclusive(async () => {
        const c = ctx();
        if (c.characterId === undefined || c.groupId) {
            toastr.info('Open a character chat first.');
            return null;
        }
        const r = await archiveAllCharacterChats(c.characterId, { retryFailed: true, onProgress: (p) => setStatus(`Archiving ${p}…`) });
        const text = describe(r, `${r.chats} chat(s)`);
        setStatus(text);
        (r.failed.length ? toastr.warning : toastr.success)(text, 'Image Archiver');
        return r;
    });
}

/** Debounced automatic run after chat open / new messages. */
function scheduleAuto({ card = false } = {}) {
    clearTimeout(pendingAuto?.timer);
    const wantCard = card || pendingAuto?.card;
    pendingAuto = {
        card: wantCard,
        timer: setTimeout(async () => {
            const job = pendingAuto;
            // Never touch the chat while a reply is still streaming in
            const sp = ctx().streamingProcessor;
            if (sp && !sp.isFinished) {
                pendingAuto = null;
                return scheduleAuto({ card: job?.card });
            }
            pendingAuto = null;
            if (job?.card && settings().autoArchiveCard) await runCard({ quiet: true });
            await runChat({ quiet: true });
        }, 1000),
    };
}

function buildSettingsUi() {
    const s = settings();
    const html = `
    <div id="image_archiver_settings" class="image-archiver-settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Image Archiver</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <small>Downloads images embedded from external hosts (catbox, imgchest, …) into
                <code>user/images/&lt;character&gt;/</code> and rewrites the embeds to the local copy.</small>
                <label class="checkbox_label"><input type="checkbox" id="image_archiver_auto_chats"> Archive automatically when a chat is opened</label>
                <label class="checkbox_label"><input type="checkbox" id="image_archiver_auto_new"> Archive images in new / edited messages</label>
                <label class="checkbox_label"><input type="checkbox" id="image_archiver_auto_card"> Also rewrite the character card's greetings &amp; creator notes automatically</label>
                <label class="checkbox_label"><input type="checkbox" id="image_archiver_bare"> Include bare links ending in .png/.jpg/.gif/… (not only embeds)</label>
                <div class="image-archiver-buttons">
                    <div class="menu_button image_archiver_button" id="image_archiver_run_chat" title="Archive every remote image in the open chat">
                        <i class="fa-solid fa-box-archive"></i> This chat
                    </div>
                    <div class="menu_button image_archiver_button" id="image_archiver_run_all" title="Archive images in every saved chat of this character">
                        <i class="fa-solid fa-boxes-stacked"></i> All chats of character
                    </div>
                    <div class="menu_button image_archiver_button" id="image_archiver_run_card" title="Rewrite the first message, alternate greetings and creator notes of this character card">
                        <i class="fa-solid fa-id-card"></i> Character card
                    </div>
                </div>
                <small id="image_archiver_status" class="image-archiver-status">Idle. ${Object.keys(s.cache).length} image(s) archived so far.</small>
            </div>
        </div>
    </div>`;
    $('#extensions_settings2').append(html);

    const bind = (id, key) => {
        $(id).prop('checked', !!s[key]).on('change', function () {
            s[key] = !!$(this).prop('checked');
            ctx().saveSettingsDebounced();
        });
    };
    bind('#image_archiver_auto_chats', 'autoArchiveChats');
    bind('#image_archiver_auto_new', 'autoArchiveNewMessages');
    bind('#image_archiver_auto_card', 'autoArchiveCard');
    bind('#image_archiver_bare', 'bareLinks');

    $('#image_archiver_run_chat').on('click', () => runChat());
    $('#image_archiver_run_all').on('click', () => runAllChats());
    $('#image_archiver_run_card').on('click', () => runCard());
}

function registerSlashCommand() {
    const { SlashCommandParser, SlashCommand, SlashCommandNamedArgument, ARGUMENT_TYPE } = ctx();
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'archive-images',
        helpString: 'Downloads remote images embedded in chats/cards and points the embeds at the local copy. scope=chat (default), all (every chat of the current character) or card (greetings & creator notes).',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'scope',
                description: 'What to archive',
                typeList: [ARGUMENT_TYPE.STRING],
                defaultValue: 'chat',
                enumList: ['chat', 'all', 'card'],
            }),
        ],
        callback: async (args) => {
            const scope = String(args.scope || 'chat');
            const r = scope === 'all' ? await runAllChats() : scope === 'card' ? await runCard() : await runChat();
            return r ? String(r.archived) : '0';
        },
        returns: 'number of images archived',
    }));
}

jQuery(() => {
    settings();
    buildSettingsUi();
    registerSlashCommand();

    const { eventSource, eventTypes } = ctx();
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        if (settings().autoArchiveChats) scheduleAuto({ card: true });
    });
    const onNew = () => {
        if (settings().autoArchiveNewMessages) scheduleAuto();
    };
    eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, onNew);
    eventSource.on(eventTypes.USER_MESSAGE_RENDERED, onNew);
    eventSource.on(eventTypes.MESSAGE_EDITED, onNew);
});
