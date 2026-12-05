import { getContext } from '../../../extensions.js';
import { eventSource, event_types, isGenerating, saveSettingsDebounced, streamingProcessor } from '../../../../script.js';
import { user_avatar, getOrCreatePersonaDescriptor, setPersonaDescription } from '../../../personas.js';
import { power_user } from '../../../power-user.js';
import { getCurrentUserHandle } from '../../../user.js';
import { getChatCompletionModel } from '../../../openai.js';
import { getTextGenModel } from '../../../textgen-settings.js';
import { ConnectionManagerRequestService } from '../../shared.js';
import { createWorldInfoEntry, reloadEditor, updateWorldInfoList, world_names, worldInfoCache } from '../../../world-info.js';
import { assertCompletionAllowed } from './connections.mjs';
import { contextIdentity, rangeCoverage, replyGenerationKey, selectSources, sourcesAreCurrent, unprocessedRanges } from './core.mjs';
import { CanonController } from './controller.mjs';
import { appendFailedReply, appendRun, loadState, onJournalChange, saveState } from './storage.mjs';
import { createInterface } from './ui.mjs';
import { CanonAutomation } from './automation.mjs';
import { createAndBindBook, personaBookName } from './create-book.mjs';
import { showAutomationNotice } from './notifications.mjs';

const NAME = 'Persona-Canon';
const defaults = { mode: 'current', profileId: '', url: '', customApiKey: '', model: '', timeout: 120, maxTokens: 4096, budget: 32000,
    prompt: '', compressionPrompt: '', saveEvents: false, entryOrderMode: 'manual', entryOrderValue: 100, entryReverseStart: 9999, entryConstant: false, entryVectorized: false, entryExcludeRecursion: false, entryPreventRecursion: false,
    autoEnabled: false, autoTrigger: 'messages', autoMessages: 20, autoTokens: 4000, autoSave: false, showScanBoundary: true };
// Match Enhance: persist the custom API key with the user's extension settings.
const getKey = () => settings().customApiKey;
let refreshView = () => {};

function settings() {
    const ctx = getContext();
    const stored = ctx.extensionSettings[NAME] ?? {};
    const result = { ...defaults, ...stored };
    result.mode = ['current', 'profile', 'custom'].includes(result.mode) ? result.mode : 'current';
    result.entryOrderMode = ['auto', 'reverse', 'manual'].includes(result.entryOrderMode) ? result.entryOrderMode : 'manual';
    for (const key of ['entryOrderValue', 'entryReverseStart']) result[key] = Number.isFinite(Number(result[key])) ? Math.min(9999, Math.max(0, Math.trunc(Number(result[key])))) : defaults[key];
    for (const [key, min, max] of [['timeout', 15, 600], ['maxTokens', 256, 32000], ['budget', 1024, 2000000], ['autoMessages', 1, 1000], ['autoTokens', 100, 200000]]) {
        result[key] = Math.min(max, Math.max(min, Math.floor(Number(result[key]) || defaults[key])));
    }
    result.customApiKey = typeof result.customApiKey === 'string' ? result.customApiKey : '';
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

const bookRevisions = new WeakMap();

async function readBook(name) {
    // /get returns {entries:{}} even for a missing file. Check existence first
    // so a deleted/renamed book cannot be silently recreated by an edit.
    const listing = await fetch('/api/worldinfo/list', { method: 'POST', cache: 'no-store', headers: getContext().getRequestHeaders() });
    if (!listing.ok) throw new Error('Не удалось проверить наличие лорбука.');
    const books = await listing.json();
    if (!Array.isArray(books) || !books.some(book => book.file_id === name)) throw new Error('Лорбук не найден. Возможно, он удалён или переименован. Обновите привязку.');
    const response = await fetch('/api/worldinfo/get', { method: 'POST', cache: 'no-store',
        headers: getContext().getRequestHeaders(), body: JSON.stringify({ name }) });
    if (!response.ok) throw new Error(`Не удалось прочитать лорбук: HTTP ${response.status}.`);
    const data = await response.json();
    if (!data || typeof data.entries !== 'object' || Array.isArray(data.entries) || data.entries === null) throw new Error('Некорректный формат лорбука.');
    const revision = response.headers.get('X-World-Info-Revision');
    if (revision) bookRevisions.set(data, revision);
    else if (listing.headers.get('X-World-Info-Conditional-Edit') === '1') throw new Error('Лорбук исчез во время загрузки. Обновите привязку.');
    return data;
}

async function writeBook(name, book, expectedRevision = bookRevisions.get(book)) {
    if (expectedRevision === undefined) throw new Error('Для безопасной записи нужна поддержка проверки версии лорбука на сервере SillyTavern.');
    let response;
    try {
        response = await fetch('/api/worldinfo/edit', { method: 'POST', headers: getContext().getRequestHeaders(),
            body: JSON.stringify({ name, data: book, expectedRevision }) });
    } catch { throw new Error('Ответ сохранения не получен. Проверьте операцию в истории перед повтором.'); }
    if (response.status === 409) throw new Error('Лорбук изменился в другой вкладке или на другом устройстве. Проверьте операцию в истории перед повтором.');
    if (!response.ok) throw new Error(`Лорбук не сохранён: HTTP ${response.status}. Операция осталась в истории.`);
    if ((await response.json()).ok !== true) throw new Error('Сервер не подтвердил запись. Проверьте операцию в истории.');
    worldInfoCache.set(name, book);
    // An unrelated UI listener failure must not turn a confirmed write into failure.
    try { await eventSource.emit(event_types.WORLDINFO_UPDATED, name, structuredClone(book)); reloadEditor(name); }
    catch { /* The persisted book and journal remain authoritative. */ }
}

async function createBookFor(context, name, automatic = false) {
    const created = await createAndBindBook(name, {
        async list() {
            const response = await fetch('/api/worldinfo/list', { method: 'POST', cache: 'no-store', headers: getContext().getRequestHeaders() });
            if (!response.ok) throw new Error('Не удалось проверить список лорбуков.');
            if (response.headers.get('X-World-Info-Conditional-Edit') !== '1') throw new Error('Для безопасного создания лорбука обновите сервер SillyTavern с поддержкой проверки версии.');
            const books = await response.json();
            if (!Array.isArray(books) || !books.every(book => typeof book.file_id === 'string')) throw new Error('Некорректный список лорбуков.');
            return books.map(book => book.file_id);
        },
        assertCurrent: () => controller.assertContext(context),
        write: (name, book) => writeBook(name, book, null),
        async bind(name) {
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

const host = {
    capture, readBook, writeBook,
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
    countTokens: text => getContext().getTokenCountAsync(text),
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
        const cancel = () => { if (!isGenerating()) void eventSource.emit(event_types.GENERATION_STOPPED); };
        signal.addEventListener('abort', cancel, { once: true });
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
        } finally { signal.removeEventListener('abort', cancel); }
    },
};

const controller = new CanonController({ ...host, onStateChanged: scheduleScanBoundaries });
const uiHost = {
    ...host, settings, getKey, setKey: key => uiHost.saveSettings({ customApiKey: key.trim() }),
    saveSettings(patch) {
        const next = { ...settings(), ...patch };
        getContext().extensionSettings[NAME] = Object.fromEntries(Object.keys(defaults).map(key => [key, next[key]]));
        saveSettingsDebounced();
        automation.resume();
        scheduleScanBoundaries();
    },
    automationStatus: () => automation.status,
    automationActivity: () => automation.activity,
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
    isGenerating: () => isGenerating() || Boolean(document.querySelector('#persona-canon-dialog[open]')),
    onUpdate: () => {
        refreshView();
        if (!automation.running) scheduleAutomation();
    } });
let autoTimer;
let pendingReply;
let failedReply;
const failedReplies = new WeakMap();

function clearAutoTrigger() {
    clearTimeout(autoTimer);
    pendingReply = null;
    failedReply = undefined;
}

function scheduleAutomation() {
    clearTimeout(autoTimer);
    if (!pendingReply) return;
    autoTimer = setTimeout(() => {
        if (automation.running || isGenerating()) return;
        const reply = pendingReply;
        pendingReply = null;
        if (!reply) return;
        try {
            const context = capture();
            if (context.identity !== reply.identity || context.chat[reply.source.id] !== reply.message) return;
            // SillyTavern initializes the first swipe after emitting MESSAGE_RECEIVED.
            const source = reply.source.swipe === null && reply.message.swipe_id === 0
                ? { ...reply.source, swipe: 0 } : reply.source;
            if (sourcesAreCurrent(context.chat, [source])) void automation.tick();
        } catch { /* The original chat may no longer be open. */ }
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
    if (type) eventSource.on(type, () => { scheduleScanBoundaries(); refreshView(); });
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
    if (pendingReply?.message === message) pendingReply = null;
    const key = replyGenerationKey(message);
    const previous = failedReplies.get(message);
    failedReplies.set(message, { key, text: message.mes, swipe: message.swipe_id ?? 0 });
    if (!key || previous?.key === key) return;
    try {
        const { identity } = capture();
        void appendFailedReply(failureLogKey(identity), key).catch(() => { /* The in-memory marker remains available. */ });
    } catch { /* A stopped stream may outlive the selected chat. */ }
}

eventSource.makeFirst(event_types.MESSAGE_RECEIVED, (id, type) => {
    refreshChatView();
    if (type === 'first_message' || !Number.isInteger(id)) return;
    rememberStreamFailure();
    try {
        const { identity, chat } = capture();
        const message = chat[id];
        if (!message || message === failedReply) return;
        const [source] = selectSources(chat, id, id, { allowEmpty: true });
        if (source?.author !== 'model') return;
        failedReplies.delete(message);
        pendingReply = { identity, source, message };
        scheduleAutomation();
    } catch { /* The received reply has no active chat or persona. */ }
});
eventSource.makeFirst(event_types.GENERATION_ENDED, () => {
    // Failed streams can emit MESSAGE_RECEIVED asynchronously, after the processor is cleared.
    rememberStreamFailure();
    refreshChatView();
    scheduleAutomation();
});
if (event_types.GROUP_WRAPPER_FINISHED) eventSource.on(event_types.GROUP_WRAPPER_FINISHED, scheduleAutomation);
if (event_types.GENERATION_STOPPED) eventSource.on(event_types.GENERATION_STOPPED, () => {
    pendingReply = null;
    clearTimeout(autoTimer);
    rememberStreamFailure();
});
if (event_types.GENERATION_STARTED) eventSource.on(event_types.GENERATION_STARTED, (_type, _options, dryRun) => {
    if (!dryRun) {
        clearAutoTrigger();
        scheduleScanBoundaries();
    }
});
for (const type of [event_types.MORE_MESSAGES_LOADED, event_types.USER_MESSAGE_RENDERED, event_types.CHARACTER_MESSAGE_RENDERED]) {
    if (type) eventSource.on(type, scheduleScanBoundaries);
}

function register() {
    document.getElementById('persona-canon-settings')?.remove();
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
    clearAutoTrigger();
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
