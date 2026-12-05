const DB_NAME = 'persona-canon-v1';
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
        request.onsuccess = () => {
            try {
                const current = request.result ?? emptyState();
                const next = { ...update(current), revision: (current.revision ?? 0) + 1 };
                // Check the merged journal before committing anything.
                if (JSON.stringify(next).length > 10000000) throw new Error('Журнал превысил 10 млн символов. Сохранение остановлено; данные не удалены.');
                records.put(next, identity);
            } catch (error) {
                failure = error;
                transaction.abort();
            }
        };
        transaction.oncomplete = () => {
            resolve();
            changes?.postMessage(identity);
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
