import { getContext } from '../../../extensions.js';
import { eventSource, event_types, isGenerating, saveSettingsDebounced, streamingProcessor } from '../../../../script.js';
import { user_avatar, getOrCreatePersonaDescriptor, setPersonaDescription } from '../../../personas.js';
import { power_user } from '../../../power-user.js';
import { getCurrentUserHandle } from '../../../user.js';
import { getChatCompletionModel } from '../../../openai.js';
import { getTextGenModel, getTextGenServer } from '../../../textgen-settings.js';
import { kai_settings } from '../../../kai-settings.js';
import { getStringHash } from '../../../utils.js';
import { ConnectionManagerRequestService } from '../../shared.js';
import { createWorldInfoEntry, reloadEditor, updateWorldInfoList, world_names, worldInfoCache } from '../../../world-info.js';
import { apiBase, assertCompletionAllowed } from './connections.mjs';
import { guesstimate } from '../../../tokenizers.js';
import { contextIdentity, messageAnchor, rangeCoverage, replyGenerationKey, selectSources, sourcesAreCurrent, unprocessedRanges } from './core.mjs';
import { CanonController } from './controller.mjs';
import { appendFailedReply, appendRun, loadState, onJournalChange, saveState, withBrowserLock } from './storage.mjs';
import { createInterface } from './ui.mjs';
import { CanonAutomation } from './automation.mjs';
import { createAndBindBook, personaBookName } from './create-book.mjs';
import { showAutomationNotice } from './notifications.mjs';

const NAME = 'Persona-Canon';
const PENDING_REPLY_KEY = 'persona-canon-pending-auto-reply';
const defaults = { mode: 'current', profileId: '', url: '', customApiKey: '', customKeyBase: '', allowHostTokenizer: false, model: '', timeout: 120, maxTokens: 4096, budget: 32000,
    prompt: '', compressionPrompt: '', saveEvents: false, entryOrderMode: 'manual', entryOrderValue: 100, entryReverseStart: 9999, entryConstant: false, entryVectorized: false, entryExcludeRecursion: false, entryPreventRecursion: false,
    autoEnabled: false, autoTrigger: 'messages', autoMessages: 20, autoTokens: 4000, autoBuffer: 0, autoSave: false, showScanBoundary: true };
// Match Enhance: persist the custom API key with the user's extension settings.
function keyBase(url) {
    try { return apiBase(url); } catch { return ''; }
}
function getKey(config = settings()) {
    return config.customKeyBase && config.customKeyBase === keyBase(config.url) ? config.customApiKey : '';
}
let refreshView = () => {};

function settings() {
    const ctx = getContext();
    const stored = ctx.extensionSettings[NAME] ?? {};
    const result = { ...defaults, ...stored };
    for (const [field, fallback] of Object.entries(defaults)) {
        if (typeof fallback === 'boolean' && typeof result[field] !== 'boolean') result[field] = fallback;
        if (typeof fallback === 'string' && typeof result[field] !== 'string') result[field] = fallback;
    }
    if (Object.hasOwn(stored, 'mode') && !['current', 'profile', 'custom'].includes(stored.mode)) result.autoEnabled = false;
    result.mode = ['current', 'profile', 'custom'].includes(result.mode) ? result.mode : 'current';
    result.entryOrderMode = ['auto', 'reverse', 'manual'].includes(result.entryOrderMode) ? result.entryOrderMode : 'manual';
    for (const key of ['entryOrderValue', 'entryReverseStart']) result[key] = Number.isFinite(Number(result[key])) ? Math.min(9999, Math.max(0, Math.trunc(Number(result[key])))) : defaults[key];
    for (const [key, min, max] of [['timeout', 15, 600], ['maxTokens', 256, 32000], ['budget', 1024, 2000000], ['autoMessages', 1, 1000], ['autoTokens', 100, 200000], ['autoBuffer', 0, 50]]) {
        result[key] = Math.min(max, Math.max(min, Math.floor(Number(result[key]) || defaults[key])));
    }
    // Older versions stored one key and URL together. Bind before any URL patch.
    if (!Object.hasOwn(stored, 'customKeyBase') && result.customApiKey) result.customKeyBase = keyBase(result.url);
    return result;
}

function capture() {
    const ctx = getContext();
    const persona = user_avatar;
    return {
        identity: contextIdentity({ persona, character: ctx.characters[ctx.characterId]?.avatar,
            group: ctx.groupId || null, integrity: ctx.chatMetadata.integrity }),
        persona, personaName: ctx.name1, chatName: String(ctx.getCurrentChatId() ?? ''),
        book: power_user.persona_description_lorebook || '', description: power_user.persona_description || '', chat: ctx.chat,
    };
}

const bookSnapshots = new WeakMap();
const normalizedBookName = name => name.normalize('NFC').toLowerCase();

async function bookListing(signal = AbortSignal.timeout(settings().timeout * 1000)) {
    const listing = await fetch('/api/worldinfo/list', { method: 'POST', signal, cache: 'no-store', headers: getContext().getRequestHeaders() });
    if (!listing.ok) throw new Error('Не удалось проверить наличие лорбука.');
    const books = await listing.json();
    if (!Array.isArray(books) || !books.every(book => typeof book?.file_id === 'string')) throw new Error('Некорректный список лорбуков.');
    return { names: books.map(book => book.file_id), conditional: listing.headers.get('X-World-Info-Conditional-Edit') === '1' };
}

async function listBookNames() {
    return (await bookListing()).names;
}

async function readBook(name, { forWrite = false, signal = AbortSignal.timeout(settings().timeout * 1000) } = {}) {
    // Stock /get also returns an empty book for a missing file.
    const { names, conditional } = await bookListing(signal);
    if (!names.includes(name)) throw new Error('Лорбук не найден. Возможно, он удалён или переименован. Обновите привязку.');
    const response = await fetch('/api/worldinfo/get', { method: 'POST', signal, cache: 'no-store',
        headers: getContext().getRequestHeaders(), body: JSON.stringify({ name }) });
    if (!response.ok) throw new Error(`Не удалось прочитать лорбук: HTTP ${response.status}.`);
    const data = await response.json();
    if (!data || typeof data.entries !== 'object' || Array.isArray(data.entries) || data.entries === null) throw new Error('Некорректный формат лорбука.');
    if (forWrite) {
        const revision = response.headers.get('X-World-Info-Revision');
        if (conditional && !/^[a-f0-9]{64}$/.test(revision ?? '')) throw new Error('Не удалось проверить версию лорбука. Сохранение остановлено.');
        bookSnapshots.set(data, { json: JSON.stringify(data), revision: conditional ? revision : undefined });
    }
    return data;
}

async function withBookWriteLock(name, work) {
    const key = JSON.stringify([getCurrentUserHandle(), normalizedBookName(name), 'book-write']);
    let acquired = false;
    const result = await withBrowserLock(key, () => {
        acquired = true;
        return work();
    });
    if (!acquired) throw new Error('Эта книга сохраняется в другой вкладке. Дождитесь завершения и повторите операцию.');
    return result;
}

async function writeBook(name, book, { create = false, assertCurrent } = {}) {
    const payload = { name, data: book };
    if (create) {
        const { names: books, conditional } = await bookListing();
        if (conditional) payload.expectedRevision = null;
        if (books.some(existing => normalizedBookName(existing) === normalizedBookName(name))) {
            throw new Error('Лорбук с таким названием уже существует. Выберите другое название или привяжите существующий.');
        }
    } else {
        const snapshot = bookSnapshots.get(book);
        const latest = bookSnapshots.get(await readBook(name, { forWrite: true }));
        if (!snapshot || snapshot.json !== latest.json || snapshot.revision !== latest.revision) {
            throw new Error('Лорбук изменился в другой вкладке или на другом устройстве. Проверьте операцию в истории перед повтором.');
        }
        if (snapshot.revision !== undefined) payload.expectedRevision = snapshot.revision;
    }
    assertCurrent?.();
    let response;
    try {
        response = await fetch('/api/worldinfo/edit', { method: 'POST', headers: getContext().getRequestHeaders(),
            body: JSON.stringify(payload) });
    } catch { throw new Error('Ответ сохранения не получен. Проверьте операцию в истории перед повтором.'); }
    if (response.status === 409) throw new Error(create ? 'Лорбук с таким названием уже создан. Обновите список книг.' : 'Лорбук изменился перед записью. Обновите книгу и проверьте операцию в истории.');
    if (!response.ok) throw new Error(`Лорбук не сохранён: HTTP ${response.status}. Операция осталась в истории.`);
    if ((await response.json()).ok !== true) throw new Error('Сервер не подтвердил запись. Проверьте операцию в истории.');
    worldInfoCache.set(name, book);
    // An unrelated UI listener failure must not turn a confirmed write into failure.
    try { await eventSource.emit(event_types.WORLDINFO_UPDATED, name, structuredClone(book)); reloadEditor(name); }
    catch { /* The persisted book and journal remain authoritative. */ }
}

async function createBookFor(context, name, automatic = false) {
    const assertCurrent = () => controller.assertContext(context);
    const created = await createAndBindBook(name, {
        list: listBookNames,
        assertCurrent,
        write: (name, book) => withBookWriteLock(name, () => writeBook(name, book, { create: true, assertCurrent })),
        async bind(name) {
            if (!(await listBookNames()).includes(name)) throw new Error('Сервер не подтвердил имя созданной книги. Проверьте список лорбуков.');
            assertCurrent();
            getOrCreatePersonaDescriptor().lorebook = name;
            power_user.persona_description_lorebook = name;
            setPersonaDescription(); saveSettingsDebounced();
            await updateWorldInfoList();
        },
    }, { automatic });
    showAutomationNotice({ type: 'book_created', book: created }, globalThis.toastr, getKey());
    return created;
}

const journalKey = identity => JSON.stringify([getCurrentUserHandle(), identity]);
// Keep failure markers separate so recording a stopped stream cannot conflict with a journal edit.
const failureLogKey = identity => JSON.stringify([getCurrentUserHandle(), identity, 'failed-replies']);

let rawPending = false;
const host = {
    capture, readBook, writeBook, withBookWriteLock,
    notify: event => showAutomationNotice(event, globalThis.toastr, getKey()),
    async ensureBook(context) {
        return createBookFor(context, personaBookName(context.personaName), true);
    },
    loadState: identity => loadState(journalKey(identity)),
    saveState: (identity, state) => saveState(journalKey(identity), state),
    appendRun: (identity, run) => appendRun(journalKey(identity), run),
    fetch: (...args) => fetch(...args),
    profiles() { try { return ConnectionManagerRequestService.getSupportedProfiles(); } catch { return []; } },
    currentModel() {
        const ctx = getContext();
        return ctx.mainApi === 'openai' ? getChatCompletionModel() : ctx.mainApi === 'textgenerationwebui' ? getTextGenModel() : ctx.mainApi;
    },
    currentRoute() {
        const ctx = getContext();
        const chat = ctx.chatCompletionSettings;
        if (ctx.mainApi === 'openai') return [ctx.mainApi, chat?.chat_completion_source, chat?.custom_url, chat?.reverse_proxy];
        if (ctx.mainApi === 'textgenerationwebui') return [ctx.mainApi, ctx.textCompletionSettings?.type, getTextGenServer()];
        if (ctx.mainApi === 'kobold') return [ctx.mainApi, kai_settings.api_server];
        return [ctx.mainApi, ctx.onlineStatus];
    },
    countTokens(text, config = settings()) {
        if (config.mode !== 'current' && !(config.allowHostTokenizer && settings().allowHostTokenizer)) return guesstimate(text);
        return getContext().getTokenCountAsync(text);
    },
    contextLimit() { const config = settings(); return config.mode === 'current' ? Math.min(config.budget, getContext().maxContext || config.budget) : config.budget; },
    makeEntry: book => createWorldInfoEntry('', book),
    async profileRequest(id, messages, maxTokens, signal) {
        const literal = messages.map(message => ({ ...message, content: message.content.replace(/\{\{/g, '{\u200b{') }));
        const prompt = ConnectionManagerRequestService.constructPrompt(literal, id);
        const profile = ConnectionManagerRequestService.getProfile(id);
        const api = ConnectionManagerRequestService.validateProfile(profile).selected;
        const data = await ConnectionManagerRequestService.sendRequest(id, prompt, maxTokens, { stream: false, signal, extractData: false });
        assertCompletionAllowed(data);
        return getContext().extractMessageFromData(data, api);
    },
    async currentRequest(messages, maxTokens, signal) {
        const ctx = getContext();
        if (isGenerating()) throw new Error('Дождитесь ответа основного чата.');
        if (ctx.onlineStatus === 'no_connection') throw new Error('Нет подключения.');
        const api = ctx.mainApi;
        if (rawPending) throw Object.assign(new Error('Предыдущий запрос ST ещё завершается. Дождитесь его окончания или выберите другое подключение.'), { code: 'PERSONA_RAW_BUSY' });
        rawPending = true;
        try {
            signal.throwIfAborted();
            // Raw generation expands ST macros. Literal story macros must stay data.
            const prompt = messages.map(message => ({ ...message, content: message.content.replace(/\{\{/g, '{\u200b{') }));
            const data = await ctx.generateRawData({ prompt, api, responseLength: maxTokens });
            signal.throwIfAborted();
            assertCompletionAllowed(data);
            let content = ctx.extractMessageFromData(data, api);
            if (ctx.powerUserSettings.reasoning?.auto_parse) content = ctx.parseReasoningFromString(content)?.content ?? content;
            return content;
        } finally { rawPending = false; }
    },
};

const controller = new CanonController({ ...host, onStateChanged: scheduleScanBoundaries, onIdle: scheduleAutomation });
const uiHost = {
    ...host, settings, getKey, keyBase,
    setKey: key => uiHost.saveSettings({ customApiKey: key.trim(), customKeyBase: key ? keyBase(settings().url) : '' }),
    saveSettings(patch) {
        const next = { ...settings(), ...patch };
        getContext().extensionSettings[NAME] = Object.fromEntries(Object.keys(defaults).map(key => [key, next[key]]));
        saveSettingsDebounced();
        automation.resume();
        if (!next.autoEnabled) setPendingReply(null);
        if (Object.hasOwn(patch, 'showScanBoundary')) scheduleScanBoundaries();
    },
    async automationStatus(context) {
        const config = settings();
        if (!config.autoEnabled) return 'Выключено';
        if (!context) return 'Откройте чат для расчёта порога.';
        if (automation.blocked || automation.running) return automation.status;
        const plan = await automation.nextBatch(context, await controller.state(context), config);
        const queued = pendingReply && isCurrentReply(pendingReply);
        return (queued ? 'Проверка порога отложена. ' : '') + automation.describeBatch(plan, config);
    },
    automationActivity: () => automation.activity,
    async previewAutomaticRange(context, state) {
        const preview = await automation.preview(context, state);
        if (!preview.sources) return preview;
        return { ...preview, status: pendingReply?.identity === context.identity && isCurrentReply(pendingReply)
            ? 'В очереди · запустится после закрытия окна и завершения генерации.'
            : 'Диапазон готов · запуск после следующего ответа.' };
    },
    onClose: scheduleAutomation,
    books: () => [...(world_names ?? [])],
    refreshBooks: () => updateWorldInfoList(),
    createBook(name) { return controller.exclusive(() => createBookFor(capture(), name)); },
    async bindBook(name) {
        if (!(world_names ?? []).includes(name)) throw new Error('Выберите существующую книгу. Создать книгу можно в разделе World Info.');
        const context = capture();
        await readBook(name); controller.assertContext(context);
        getOrCreatePersonaDescriptor().lorebook = name;
        power_user.persona_description_lorebook = name;
        setPersonaDescription(); saveSettingsDebounced();
    },
    revealMessage(id) {
        const message = document.querySelector(`#chat .mes[mesid="${Number(id)}"]`);
        if (message) message.scrollIntoView({ block: 'center', behavior: 'smooth' });
        else throw new Error('Сообщение не загружено на экран. Найдите его по указанному номеру.');
    },
};

const open = createInterface(controller, uiHost, callback => { refreshView = callback; });
const automation = new CanonAutomation(controller, { ...host, settings, getKey,
    notify: event => showAutomationNotice(event, globalThis.toastr, getKey()),
    isChatGenerating: isGenerating,
    isFailedReply(message) {
        const failed = failedReplies.get(message);
        return failed && failed.text === message.mes && failed.swipe === (message.swipe_id ?? 0);
    },
    async failedReplyKeys(identity) {
        return new Set((await loadState(failureLogKey(identity))).failedReplies);
    },
    isGenerating: autoCheckUnavailable,
    onUpdate: () => {
        refreshView();
        if (!automation.running) scheduleAutomation();
    } });
let autoTimer;
let pendingReply;
let receivedReply;
let failedReply;
let checkingReply = false;
let pendingRestored = false;
let chatRevision = 0;
const failedReplies = new WeakMap();

function clearAutoTrigger() {
    clearTimeout(autoTimer);
    if (pendingReply) setPendingReply(null);
    receivedReply = undefined;
    failedReply = undefined;
    chatRevision++;
}

function autoReplyFingerprint(source, message) {
    return getStringHash(JSON.stringify([source.text, source.name, source.swipe ?? 0, messageAnchor(message), replyGenerationKey(message)]));
}

function setPendingReply(reply) {
    pendingReply = reply;
    pendingRestored = true;
    try {
        if (!reply) sessionStorage.removeItem(PENDING_REPLY_KEY);
        else sessionStorage.setItem(PENDING_REPLY_KEY, JSON.stringify({
            account: getCurrentUserHandle(), identity: reply.identity, id: reply.source.id,
            fingerprint: autoReplyFingerprint(reply.source, reply.message),
        }));
    } catch { /* The current tab can still use the in-memory queue. */ }
}

function restorePendingReply() {
    if (pendingRestored) return;
    let context;
    try { context = capture(); } catch { return; }
    if (!context.chat.length) return;
    pendingRestored = true;
    try {
        const saved = JSON.parse(sessionStorage.getItem(PENDING_REPLY_KEY));
        if (!saved) return;
        const { id } = saved;
        if (settings().autoEnabled && saved.account === getCurrentUserHandle() && saved.identity === context.identity
            && Number.isInteger(id) && id >= 0 && id < context.chat.length) {
            const message = context.chat[id];
            const [source] = selectSources(context.chat, id, id, { allowEmpty: true });
            if (source?.author === 'model' && autoReplyFingerprint(source, message) === saved.fingerprint) {
                setPendingReply({ identity: context.identity, source, message });
                scheduleAutomation();
                return;
            }
        }
        sessionStorage.removeItem(PENDING_REPLY_KEY);
    } catch { /* No usable pending check for this tab. */ }
}

function autoCheckUnavailable() {
    return isGenerating() || isWeaverOpen();
}

function isWeaverOpen() {
    return Boolean(document.querySelector('#persona-canon-dialog[open]'));
}

function isCurrentReply(reply) {
    try {
        const context = capture();
        if (context.identity !== reply.identity) return false;
        const id = context.chat[reply.source.id] === reply.message ? reply.source.id : context.chat.indexOf(reply.message);
        if (id < 0) return false;
        // SillyTavern initializes the first swipe after rendering a new reply.
        const source = reply.source.swipe === null && reply.message.swipe_id === 0
            ? { ...reply.source, swipe: 0 } : reply.source;
        if (!sourcesAreCurrent(context.chat, [{ ...source, id }])) return false;
        if (id !== reply.source.id) {
            reply.source = { ...source, id };
            if (pendingReply === reply) setPendingReply(reply);
        }
        return true;
    } catch { return false; }
}

async function checkPendingReply() {
    if (!pendingReply || controller.busy || autoCheckUnavailable()) return;
    const reply = pendingReply;
    const revision = chatRevision;
    setPendingReply(null);
    checkingReply = true;
    try {
        const key = JSON.stringify([getCurrentUserHandle(), reply.identity, 'auto-scan']);
        const result = await withBrowserLock(key, renewLease => {
            if (revision !== chatRevision || !isCurrentReply(reply)) return;
            controller.invalidateState(reply.identity);
            return automation.tick(renewLease, () => revision === chatRevision);
        });
        if (result === false && revision === chatRevision && !pendingReply && settings().autoEnabled) setPendingReply(reply);
    } catch (error) {
        if (revision === chatRevision) {
            automation.status = `Остановлено: ${error.message}`;
            automation.blocked = true;
            automation.notify({ type: 'failed', error: error.message });
        }
    } finally {
        checkingReply = false;
        scheduleAutomation();
    }
}

function scheduleAutomation() {
    clearTimeout(autoTimer);
    if (!pendingReply || checkingReply || controller.busy || isWeaverOpen()) return;
    autoTimer = setTimeout(() => {
        // A stopped generation can clear SillyTavern's busy flag after its last event.
        if (isGenerating()) scheduleAutomation();
        else void checkPendingReply();
    }, 1000);
}

let boundaryFrame;
let boundaryRevision = 0;
function scheduleScanBoundaries() {
    const revision = ++boundaryRevision;
    cancelAnimationFrame(boundaryFrame);
    boundaryFrame = requestAnimationFrame(() => { void renderScanBoundaries(revision); });
}

async function renderScanBoundaries(revision) {
    const chatElement = document.getElementById('chat');
    if (!chatElement) return;
    let targets = [];
    try {
        if (settings().showScanBoundary === true && getContext().chat.length) {
            const context = capture();
            const state = await controller.state(context);
            if (revision !== boundaryRevision) return;
            if (capture().identity === context.identity) {
                const sources = selectSources(context.chat, 0, context.chat.length - 1, { allowEmpty: true });
                const coverage = rangeCoverage(context.chat, sources, state.runs);
                const changed = new Set(coverage.changedIds);
                const covered = new Set(coverage.ids);
                const tail = context.chat.at(-1);
                if (changed.size) {
                    targets = unprocessedRanges(sources, covered).flatMap(gap => {
                        const firstChanged = gap.find(source => changed.has(source.id));
                        return firstChanged ? [[firstChanged.id, 'Участок для повторного анализа', false]] : [];
                    });
                }
                if (coverage.covered && !(tail?.swipes?.length && tail.swipe_id >= tail.swipes.length)) {
                    const lastCovered = sources.findLastIndex(source => covered.has(source.id));
                    const id = sources[lastCovered].id;
                    if (!coverage.changedIds.some(changedId => changedId > id)) {
                        const label = lastCovered + 1 === coverage.covered
                            ? 'Проверено до этого сообщения'
                            : 'Последнее проверенное сообщение';
                        targets.push([id, label, true]);
                    }
                }
            }
        }
    } catch { /* Chats without a persona or an available journal have no markers. */ }
    if (revision !== boundaryRevision) return;
    chatElement.querySelectorAll('.pc-scan-boundary').forEach(marker => marker.remove());
    for (const [id, label, after] of targets) {
        const block = chatElement.querySelector(`.mes[mesid="${id}"] > .mes_block`);
        if (!block) continue;
        const marker = document.createElement('div');
        marker.className = 'pc-scan-boundary';
        marker.textContent = `Persona Weaver · ${label}`;
        if (after) block.append(marker);
        else block.prepend(marker);
    }
}

for (const type of [event_types.MESSAGE_DELETED, event_types.MESSAGE_EDITED, event_types.MESSAGE_UPDATED, event_types.MESSAGE_SWIPED]) {
    if (type) eventSource.on(type, () => {
        if (type === event_types.MESSAGE_DELETED && pendingReply && !isCurrentReply(pendingReply)) setPendingReply(null);
        scheduleScanBoundaries(); refreshView();
    });
}
function refreshChatView() {
    scheduleScanBoundaries();
    refreshView();
}
function rememberStreamFailure() {
    if (!streamingProcessor?.isStopped && !streamingProcessor?.abortController?.signal.aborted) return;
    const message = getContext().chat[streamingProcessor.messageId];
    if (!message) return;
    failedReply = message;
    if (receivedReply?.message === message) receivedReply = undefined;
    if (pendingReply?.message === message) setPendingReply(null);
    const key = replyGenerationKey(message);
    const previous = failedReplies.get(message);
    failedReplies.set(message, { key, text: message.mes, swipe: message.swipe_id ?? 0 });
    if (!key || previous?.key === key) return;
    try {
        const { identity } = capture();
        void appendFailedReply(failureLogKey(identity), key).catch(() => { /* The in-memory marker remains available. */ });
    } catch { /* A stopped stream may outlive the selected chat. */ }
}

function completeReceivedReply(id) {
    const reply = receivedReply;
    if (!reply || reply.id !== id) return;
    receivedReply = undefined;
    try {
        const { identity, chat } = capture();
        if (identity !== reply.identity || chat[id] !== reply.message || reply.message === failedReply) return;
        const [source] = selectSources(chat, id, id, { allowEmpty: true });
        if (source?.author !== 'model') return;
        failedReplies.delete(reply.message);
        if (!settings().autoEnabled) return;
        setPendingReply({ identity, source, message: reply.message });
        scheduleAutomation();
        refreshView();
    } catch { /* The received reply has no active chat or persona. */ }
}

eventSource.makeFirst(event_types.MESSAGE_RECEIVED, (id, type) => {
    refreshChatView();
    if (type === 'first_message' || !Number.isInteger(id)) return;
    rememberStreamFailure();
    try {
        const { identity, chat } = capture();
        const message = chat[id];
        if (!message || message === failedReply || message.is_user || message.is_system) return;
        receivedReply = { identity, id, message };
        if (!event_types.CHARACTER_MESSAGE_RENDERED) completeReceivedReply(id);
    } catch { /* The received reply has no active chat or persona. */ }
});
if (event_types.CHARACTER_MESSAGE_RENDERED) {
    // Native reasoning parsing can rewrite message.mes during MESSAGE_RECEIVED.
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, completeReceivedReply);
}
eventSource.makeFirst(event_types.GENERATION_ENDED, () => {
    // Failed streams can emit MESSAGE_RECEIVED asynchronously, after the processor is cleared.
    rememberStreamFailure();
    refreshChatView();
    scheduleAutomation();
});
if (event_types.GROUP_WRAPPER_FINISHED) eventSource.on(event_types.GROUP_WRAPPER_FINISHED, scheduleAutomation);
if (event_types.GENERATION_STOPPED) eventSource.on(event_types.GENERATION_STOPPED, () => {
    rememberStreamFailure();
    scheduleAutomation();
});
if (event_types.GENERATION_STARTED) eventSource.on(event_types.GENERATION_STARTED, (_type, _options, dryRun) => {
    if (!dryRun) {
        failedReply = undefined;
        scheduleAutomation();
        scheduleScanBoundaries();
    }
});
for (const type of [event_types.MORE_MESSAGES_LOADED, event_types.USER_MESSAGE_RENDERED, event_types.CHARACTER_MESSAGE_RENDERED]) {
    if (type) eventSource.on(type, scheduleScanBoundaries);
}

function register() {
    document.getElementById('persona-canon-settings')?.remove();
    restorePendingReply();
    scheduleScanBoundaries();
    const menu = document.getElementById('extensionsMenu');
    if (menu && !document.getElementById('persona-canon-menu')) {
        const container = document.createElement('div'); container.className = 'extension_container';
        const item = document.createElement('div'); item.id = 'persona-canon-menu';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.setAttribute('role', 'button'); item.tabIndex = 0;
        const icon = document.createElement('i'); icon.className = 'fa-fw fa-solid fa-feather-pointed extensionsMenuExtensionButton'; icon.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span'); label.textContent = 'Persona Weaver';
        item.append(icon, label); item.onclick = open;
        item.onkeydown = event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); item.click(); }
        };
        container.append(item); menu.append(container);
        const trigger = document.getElementById('extensionsMenuButton'); if (trigger) trigger.style.display = 'flex';
    }
}

for (const type of [event_types.CHAT_CHANGED, event_types.PERSONA_CHANGED]) eventSource.on(type, () => {
    if (!pendingReply || !isCurrentReply(pendingReply)) clearAutoTrigger();
    restorePendingReply();
    controller.cancel(); automation.resume(); refreshView(); scheduleScanBoundaries();
});
eventSource.on(event_types.APP_READY, register);
jQuery(register);

onJournalChange(key => {
    try {
        const [account, identity, recordType] = JSON.parse(key);
        if (recordType || account !== getCurrentUserHandle() || typeof identity !== 'string') return;
        controller.invalidateState(identity);
        if (capture().identity !== identity) return;
        scheduleScanBoundaries();
        refreshView();
    } catch { /* A tab may be between chats or accounts. */ }
});
