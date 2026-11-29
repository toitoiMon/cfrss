/** Private reader data only: never Requests, headers, settings or credentials.
 * A random local login-session id owns the database. Logout invalidates pending
 * writes before clearing disk. IndexedDB failures degrade to bounded memory.
 */
export const READER_LIMITS = { metadata: 500, bodies: 100, translations: 100, pages: 40, bytes: 24 * 1024 * 1024, record: 512 * 1024 } as const;
type Kind = 'metadata' | 'bodies' | 'translations' | 'pages' | 'catalog' | 'history';
interface Entry {
    key: string;
    kind: Kind;
    scope: string;
    time: number;
    accessedAt?: number;
    bytes: number;
    value: unknown;
}
const SESSION = 'cfrss.reader_session.v1';
const DB_NAME = 'cfrss-reader-v1';
function copy<T>(value: T): T { return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value)) as T; }
function randomSessionId(): string { return Array.from(crypto.getRandomValues(new Uint8Array(16))).map(n => n.toString(16).padStart(2, '0')).join(''); }
const memory = new Map<string, Entry>();
const persisted = new Map<string, Entry>();
let persistence: 'unknown' | 'available' | 'unavailable' = 'unknown';
export function readerPersistenceState(): typeof persistence { return persistence; }
let scopePersistent = false;
let scope = '', epoch = 0, ready: Promise<void> = Promise.resolve(), disk: Promise<IDBDatabase | null> | undefined;
let writes: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();
export function onReaderReset(listener: () => void): () => void { listeners.add(listener); return () => listeners.delete(listener); }
function database(): Promise<IDBDatabase | null> {
    if (disk)
        return disk;
    disk = new Promise(resolve => {
        if (typeof indexedDB === 'undefined') {
            persistence = 'unavailable';
            resolve(null);
            return;
        }
        try {
            const request = indexedDB.open(DB_NAME, 1);
            request.onupgradeneeded = () => { request.result.createObjectStore('entries', { keyPath: 'key' }); };
            request.onsuccess = () => { persistence = 'available'; request.result.onversionchange = () => { request.result.close(); disk = undefined; }; resolve(request.result); };
            request.onerror = request.onblocked = () => { persistence = 'unavailable'; resolve(null); };
        }
        catch {
            persistence = 'unavailable';
            resolve(null);
        }
    });
    return disk;
}
export function currentReaderEpoch(): number { return epoch; }
export function readerSessionActive(): boolean { return !!scope; }
export function openReaderSession(): Promise<void> {
    if (scope)
        return ready;
    try {
        scope = localStorage.getItem(SESSION) || randomSessionId();
        localStorage.setItem(SESSION, scope);
        scopePersistent = true;
    }
    catch {
        scope = randomSessionId(); scopePersistent = false;
    }
    const own = scope, generation = epoch;
    ready = (async () => {
        if(!scopePersistent){persistence='unavailable';return;}
        const db = await database();
        if (!db)
            return;
        const rows = await new Promise<Entry[]>(resolve => {
            try {
                const r = db.transaction('entries').objectStore('entries').getAll();
                r.onsuccess = () => resolve(r.result);
                r.onerror = () => resolve([]);
            }
            catch {
                resolve([]);
            }
        });
        if (generation !== epoch || own !== scope)
            return;
        for(const row of rows)if(row && typeof row.key==='string')persisted.set(row.key,row);
        for (const row of rows)
            if (row.scope === own && validKind(row.kind) && typeof row.key === 'string'
                && Number.isFinite(row.bytes) && row.bytes > 0 && row.bytes <= READER_LIMITS.record
                && (row.kind !== 'history' || Array.isArray(row.value) && row.value.every(item => item && typeof item.id === 'string' && Number.isFinite(item.openedAt)))) {
                memory.set(row.key, row);
                persisted.set(row.key, row);
            }
        trim();
    })().catch(() => { memory.clear(); persisted.clear(); });
    return ready;
}
function validKind(kind: string): kind is Kind { return ['metadata', 'bodies', 'translations', 'pages', 'catalog', 'history'].includes(kind); }
export async function resetReaderSession(): Promise<void> {
    epoch++;
    scope = ''; scopePersistent = false;
    memory.clear();
    persisted.clear();
    ready = Promise.resolve();
    try {
        localStorage.removeItem(SESSION);
        localStorage.removeItem('cfrss.eudic_category.fr');
    }
    catch { /* Optional storage. */ }
    for (const listener of listeners)
        listener();
    const clear = async () => {
        const db = await database();
        if (!db)
            return;
        await new Promise<void>(resolve => { try {
            const tx = db.transaction('entries', 'readwrite');
            tx.objectStore('entries').clear();
            tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
        }
        catch {
            resolve();
        } });
    };
    writes = writes.then(clear, clear);
    await writes;
    try {
        if (typeof caches !== 'undefined' && typeof caches.keys === 'function')
            for (const key of await caches.keys())
                if (key.startsWith('rss-articles-'))
                    await caches.delete(key);
    }
    catch { /* CacheStorage may be disabled; the new SW also removes legacy API caches. */ }
}
export async function cachedReaderValue<T>(kind: Kind, id: string): Promise<{
    value: T;
    time: number;
} | null> {
    const own = epoch;
    await ready;
    if (own !== epoch || !scope)
        return null;
    const row = memory.get(`${kind}:${id}`);
    return row ? { value: copy(row.value) as T, time: row.time } : null;
}
function trim(): void {
    const protectedIds = new Set(((memory.get('history:recent')?.value || []) as HistoryEntry[]).map(row => row.id));
    for (const kind of ['metadata', 'bodies', 'translations', 'pages', 'catalog', 'history'] as Kind[]) {
        const limit = kind === 'catalog' ? 3 : kind === 'history' ? 1 : READER_LIMITS[kind];
        const items = [...memory.values()].filter(row => row.kind === kind).sort((a, b) => (kind === 'metadata' ? Number(protectedIds.has(b.key.slice(9))) - Number(protectedIds.has(a.key.slice(9))) : 0) || (b.accessedAt ?? b.time) - (a.accessedAt ?? a.time));
        for (const row of items.slice(limit))
            memory.delete(row.key);
    }
    // A translation is useful offline only while its body is retained.
    const bodies = new Set([...memory.values()].filter(row => row.kind === 'bodies').map(row => row.key.slice(7)));
    for (const row of memory.values())
        if (row.kind === 'translations' && !bodies.has(row.key.slice(13).split('|')[0]))
            memory.delete(row.key);
    let bytes = [...memory.values()].reduce((sum, row) => sum + row.bytes, 0);
    for (const row of [...memory.values()].sort((a, b) => (a.accessedAt ?? a.time) - (b.accessedAt ?? b.time))) {
        if (bytes <= READER_LIMITS.bytes)
            break;
        memory.delete(row.key);
        bytes -= row.bytes;
    }
    const remainingBodies=new Set([...memory.values()].filter(row=>row.kind==='bodies').map(row=>row.key.slice(7)));
    for(const row of memory.values())if(row.kind==='translations' && !remainingBodies.has(row.key.slice(13).split('|')[0]))memory.delete(row.key);
}
export async function saveReaderValue(kind: Kind, id: string, value: unknown, generation = epoch): Promise<void> {
    return saveReaderBatch([{ kind, id, value }], generation);
}
export async function saveReaderBatch(items: Array<{
    kind: Kind;
    id: string;
    value: unknown;
}>, generation = epoch): Promise<void> {
    await ready;
    if (!scope || generation !== epoch)
        return;
    for (const { kind, id, value } of items) {
        if (!validKind(kind))
            continue;
        const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
        if (bytes > READER_LIMITS.record)
            continue;
        const entry: Entry = { key: `${kind}:${id}`, kind, scope, value: copy(value), time: Date.now(), bytes };
        memory.set(entry.key, entry);
    }
    trim();
    const own = scope;
    const persist = async () => {
        if(!scopePersistent)return;
        const db = await database();
        if (!db || generation !== epoch || own !== scope)
            return;
        const rows = [...memory.values()];
        await new Promise<void>(resolve => {
            try {
                const tx = db.transaction('entries', 'readwrite'), store = tx.objectStore('entries');
                const keys = new Set(rows.map(row => row.key));
                for (const key of persisted.keys())
                    if (!keys.has(key))
                        store.delete(key);
                for (const row of rows)
                    if (persisted.get(row.key) !== row)
                        store.put(row);
                tx.oncomplete = () => { persistence = 'available'; persisted.clear(); for (const row of rows)
                    persisted.set(row.key, row); resolve(); };
                tx.onerror = tx.onabort = () => { persistence = 'unavailable'; resolve(); };
            }
            catch {
                resolve();
            }
        });
    };
    writes = writes.then(persist, persist);
    await writes;
}
export async function readerValues<T>(kind: Kind): Promise<T[]> { const own=epoch; await ready; if(own!==epoch || !scope)return []; return [...memory.values()].filter(row => row.kind === kind).sort((a, b) => b.time - a.time).map(row => copy(row.value) as T); }
export interface HistoryEntry {
    id: string;
    openedAt: number;
}
let historyWrites: Promise<void> = Promise.resolve();
export function recordOpenedArticle(id: string): Promise<void> {
    const generation = epoch, openedAt = Date.now();
    const task = async () => {
        if (generation !== epoch)
            return;
        const body = memory.get(`bodies:${id}`);
        if (body) memory.set(body.key, { ...body, accessedAt: openedAt });
        const history = (await cachedReaderValue<HistoryEntry[]>('history', 'recent'))?.value ?? [];
        await saveReaderValue('history', 'recent', [{ id, openedAt }, ...history.filter(row => row.id !== id)].slice(0, 100), generation);
    };
    historyWrites = historyWrites.then(task, task);
    return historyWrites;
}
export async function recentArticleIds(): Promise<string[]> { return ((await cachedReaderValue<HistoryEntry[]>('history', 'recent'))?.value ?? []).map(row => row.id); }
