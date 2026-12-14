import { createId } from './ids.mjs';

const DB_NAME = 'persona-canon-v1';
export const JOURNAL_LIMIT = 10000000;
const journalSizes = new WeakMap();

// Only cache the immutable snapshots returned by loadState.
export function journalSize(snapshot) {
    if (!journalSizes.has(snapshot)) journalSizes.set(snapshot, JSON.stringify(snapshot).length);
    return journalSizes.get(snapshot);
}

export function checkJournalRoom(snapshot, minimum) {
    // Leave room for status updates near the limit.
    if (journalSize(snapshot) + JSON.stringify(minimum).length + 1024 > JOURNAL_LIMIT) {
        throw new Error('В журнале мало места для результата. Запрос не отправлен. Экспортируйте журнал в «Истории».');
    }
}
// Plain HTTP can lack Web Locks. Cover the maximum 10-minute model timeout with room for preparation.
const LOCK_LEASE_MS = 15 * 60 * 1000;
let database;
const changes = typeof window !== 'undefined' && typeof BroadcastChannel === 'function' ? new BroadcastChannel(DB_NAME) : null;

export function onJournalChange(listener) {
    changes?.addEventListener('message', event => listener(event.data));
}

function emptyState() {
    return { version: 1, runs: [], history: [] };
}

function openDatabase() {
    if (!database) database = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('contexts');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => { database = null; reject(new Error('Не удалось открыть локальный журнал Persona Weaver.')); };
        request.onblocked = () => { database = null; reject(new Error('Закройте другие вкладки Persona Weaver и повторите.')); };
    });
    return database;
}

export async function loadState(identity) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
        const request = db.transaction('contexts').objectStore('contexts').get(identity);
        request.onsuccess = () => resolve(request.result ?? emptyState());
        request.onerror = () => reject(new Error('Не удалось прочитать журнал.'));
    });
}

async function updateState(identity, update) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction('contexts', 'readwrite');
        const records = transaction.objectStore('contexts');
        const request = records.get(identity);
        let failure;
        let changed = false;
        request.onsuccess = () => {
            try {
                const current = request.result ?? emptyState();
                const updated = update(current);
                if (updated === null) return;
                const next = { ...updated, revision: (current.revision ?? 0) + 1 };
                // Check the merged journal before committing anything.
                if (JSON.stringify(next).length > JOURNAL_LIMIT) throw new Error('Журнал превысил 10 млн символов. Сохранение остановлено; данные не удалены.');
                records.put(next, identity);
                changed = true;
            } catch (error) {
                failure = error;
                transaction.abort();
            }
        };
        transaction.oncomplete = () => {
            resolve(changed);
            if (changed) changes?.postMessage(identity);
        };
        transaction.onabort = () => reject(failure ?? new Error('Не удалось сохранить журнал. Проверьте свободное место в браузере.'));
    });
}

export function saveState(identity, state) {
    return updateState(identity, current => {
        if ((state.revision ?? 0) !== (current.revision ?? 0)) {
            throw new Error('Журнал изменился в другой вкладке. Повторите операцию.');
        }
        return state;
    });
}

export function appendRun(identity, run) {
    return updateState(identity, current => ({ ...current, runs: [...current.runs, run] }));
}

export function appendFailedReply(identity, key) {
    return updateState(identity, current => ({ ...current, failedReplies: [...new Set([...(current.failedReplies ?? []), key])] }));
}

export async function withBrowserLock(identity, work) {
    const locks = globalThis.navigator?.locks;
    if (locks) return locks.request(`${DB_NAME}:${identity}`, { ifAvailable: true }, lock => lock ? work() : undefined);

    const owner = createId();
    const updateLease = renew => updateState(identity, current => {
        const now = Date.now();
        if (renew ? current.lease?.owner !== owner : current.lease?.expires > now) return null;
        return { ...current, lease: { owner, expires: now + LOCK_LEASE_MS } };
    });
    if (!await updateLease(false)) return;
    try { return await work(() => updateLease(true)); }
    finally {
        await updateState(identity, current => current.lease?.owner === owner ? { ...current, lease: null } : null);
    }
}
