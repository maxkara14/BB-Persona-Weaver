import { CATEGORIES, entryLabels, hasCurrentScene, managedEntries, nextRangeForAnalysis, rangeCoverage, sceneSourcesAreCurrent, selectSources } from './core.mjs';
import { listModels, safeConnection } from './connections.mjs';
import { defaultPrompt } from './prompt.mjs';
import { SECTION_NAMES } from './sections.mjs';
import { historyStatus, resultPage } from './view-state.mjs';
import { DEFAULT_COMPRESSION_PROMPT } from './compression.mjs';
import { personaBookName } from './create-book.mjs';
import { normalizeSpaces } from './unicode.mjs';
import { journalSize, JOURNAL_LIMIT } from './storage.mjs';

function staleReason(context, run) {
    if (!sceneSourcesAreCurrent(context.chat, run)) return 'Сообщения этой сцены изменились или были удалены.';
    if (run.sectionVersion !== 1) return 'Находки созданы до перехода на разделы.';
    if (run.book !== context.book) return 'Привязан другой лорбук. Можно вернуть прежнюю книгу.';
    if (run.description !== context.description) return 'Изменилось описание персоны.';
    return '';
}

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = normalizeSpaces(text);
    if (className) node.className = className;
    return node;
}
function button(text, action, primary = false) {
    const node = el('button', text, `pc-button${primary ? ' pc-primary' : ''}`);
    node.type = 'button'; node.onclick = action; return node;
}
let fieldId = 0;
function field(label, node) {
    const wrapper = el('label', undefined, 'pc-field');
    const caption = el('span', label); caption.id = `pc-label-${++fieldId}`;
    node.setAttribute('aria-labelledby', caption.id);
    wrapper.append(caption, node); return wrapper;
}
function select(options, value) {
    const node = el('select');
    for (const [id, name] of options) { const option = el('option', name); option.value = id; node.append(option); }
    node.value = value; return node;
}
function input(value, type = 'text') { const node = el('input'); node.type = type; node.value = value; return node; }
const statusNames = { pending: 'Ожидает решения', rejected: 'Отклонено', applied: 'Сохранено', reverted: 'Отменено' };
const coverageNames = { new: 'Не анализировался', done: 'Проанализирован', partial: 'Частично проанализирован', changed: 'Изменён после анализа' };

export function createInterface(controller, host, subscribe) {
    let dialog, body, status, cancelControl, settingsControl, activityRow, activityText, working = false, cancellableWork = false, draftTimer, selectedRun, selectedSuggestion;
    let tab = 'suggestions', labelFilter = 'all', from = 0, to = null, hidden = false, identity;
    let screen = 'analysis', advancedOpen = false, bookOpen = false, previewOpen = false;
    let newBookName = '', createOpen = false;
    let entrySettingsOpen = false, renderRevision = 0;
    let flushPromise = Promise.resolve();
    const drafts = new Map();
    let resultsFilter = 'all', resultsPage = 0;
    const compressionSelection = new Set(); let selectionBook;

    // Closing the view never owns the lifetime of a background request.
    function syncActivity() {
        if (!dialog?.open) return;
        const auto = host.automationActivity?.();
        const activity = controller.activity ?? auto;
        activityRow.hidden = !activity;
        activityText.textContent = activity ? `${activity.label ?? `${auto ? 'Автоанализ' : 'Анализ'} · №${activity.start}–${activity.end}`} · ${activity.stage}` : '';
        if (activity || working) dialog.setAttribute('aria-busy', 'true');
        else dialog.removeAttribute('aria-busy');
        cancelControl.hidden = !(controller.abort || cancellableWork);
        if (activity || working) for (const control of body.querySelectorAll('button,input,select,textarea')) control.disabled = true;
    }

    function say(message, error = false) {
        if (!status) return;
        status.textContent = message; status.classList.toggle('pc-error', error);
    }

    function flush() {
        clearTimeout(draftTimer);
        const work = async () => {
            for (const [id, draft] of drafts) {
                if (draft.compression) await controller.editCompression(id, draft.patch, draft.context);
                else await controller.edit(draft.run, id, draft.patch, draft.context);
                // Do not erase a newer keystroke that arrived during the save.
                if (drafts.get(id) === draft) drafts.delete(id);
            }
        };
        flushPromise = flushPromise.then(work, work);
        return flushPromise;
    }

    function draft(context, run, suggestion, patch, compression = false) {
        const previous = drafts.get(suggestion.id)?.patch ?? {};
        drafts.set(suggestion.id, { context, run: run?.id, compression, patch: { ...previous, ...patch } });
        clearTimeout(draftTimer);
        draftTimer = setTimeout(() => { if (!working) flush().catch(error => say(error.message, true)); }, 450);
    }

    async function act(work, done, cancellable = false) {
        if (working || controller.busy || host.automationActivity?.()) return;
        working = true;
        cancellableWork = cancellable;
        if (cancelControl) cancelControl.hidden = !cancellable;
        dialog?.setAttribute('aria-busy', 'true');
        for (const control of body?.querySelectorAll('button,input,select,textarea') ?? []) control.disabled = true;
        try { await flush(); await work(); if (done) say(done); }
        catch (error) { say(error instanceof Error ? error.message : 'Операция не выполнена.', true); }
        finally { working = false; cancellableWork = false; await render(); syncActivity(); }
    }

    async function close() {
        try { await flush(); } catch (error) {
            say(error.message, true);
            if (!confirm('Черновик не сохранён. Закрыть окно и отбросить несохранённые правки? Отмените закрытие, чтобы скопировать текст.')) return;
            drafts.clear();
        }
        dialog?.close(); dialog?.remove(); dialog = null;
        host.onClose?.();
    }

    function showSettings(openBook = false) {
        if (working) return;
        screen = 'settings'; bookOpen = openBook;
        say('Настройки сохраняются автоматически.'); void render();
    }

    function showAnalysis() {
        if (working) return;
        screen = 'analysis'; say('Изменения сохраняются после подтверждения.'); void render();
    }

    function iconButton(symbol, label, action) {
        const control = button(symbol, action);
        control.classList.add('pc-icon-button'); control.setAttribute('aria-label', label); control.title = label;
        return control;
    }

    function settingsPanel(context) {
        const config = host.settings();
        const section = el('section', undefined, 'pc-settings-screen');
        const back = button('← К анализу', showAnalysis); back.classList.add('pc-text-button');
        section.append(back, el('h2', 'Подключение'));
        const source = select([['current', 'Текущее подключение'], ['profile', 'Профиль подключения'], ['custom', 'Отдельный API']], config.mode);
        source.onchange = () => { host.saveSettings({ mode: source.value }); void render(); };
        section.append(field('Тип подключения', source));
        const form = el('div', undefined, 'pc-provider-form'); section.append(form);
        if (config.mode === 'current') {
            form.append(el('p', 'Используется подключение основного чата.', 'pc-muted'), el('p', host.currentModel(), 'pc-current-model'));
        }
        if (config.mode === 'profile') {
            const profiles = select([['', 'Выберите профиль'], ...host.profiles().map(item => [item.id, `${item.name} · ${item.model || 'модель не указана'}`])], config.profileId);
            profiles.onchange = () => { host.saveSettings({ profileId: profiles.value }); void render(); };
            const row = el('div', undefined, 'pc-input-action');
            row.append(field('Connection Manager', profiles), iconButton('↻', 'Обновить профили', () => void render())); form.append(row);
        }
        if (config.mode === 'custom') {
            const url = input(config.url, 'url'); url.placeholder = 'https://example.com/v1';
            const key = input(host.getKey(), 'password'); key.autocomplete = 'off'; key.oninput = () => host.setKey(key.value);
            key.readOnly = !host.keyBase(config.url);
            url.oninput = () => { key.readOnly = !host.keyBase(url.value.trim()); };
            const model = input(config.model); model.setAttribute('list', 'pc-models');
            url.onchange = () => {
                const next = url.value.trim();
                const changed = host.keyBase(next) !== host.keyBase(host.settings().url);
                host.saveSettings(changed ? { url: next, model: '' } : { url: next });
                if (changed) {
                    loadedModels = []; models.replaceChildren(); picker?.remove();
                    model.value = ''; key.value = host.getKey();
                    say('Адрес изменён. Проверьте модель и ключ для этого адреса.');
                }
            };
            key.onfocus = () => { if (!host.keyBase(url.value.trim())) say('Сначала укажите корректный URL API.', true); };
            model.onchange = () => { host.saveSettings({ model: model.value.trim() }); void render(); };
            const models = el('datalist'); models.id = 'pc-models';
            form.append(field('URL API', url), field('API-ключ', key), el('p', 'Ключ сохраняется для одного адреса. Ввод нового заменит прежний. Используйте HTTPS вне локального компьютера.', 'pc-muted'));
            const modelRow = el('div', undefined, 'pc-input-action'); modelRow.append(field('Модель', model));
            modelRow.append(iconButton('↻', 'Загрузить модели', () => {
                // Snapshot changed fields before disabling controls.
                host.saveSettings({ url: url.value.trim(), model: model.value.trim() });
                const abort = new AbortController();
                const timer = setTimeout(() => abort.abort(new Error('Время ожидания списка моделей истекло.')), host.settings().timeout * 1000);
                void act(async () => {
                    controller.abort = abort;
                    try {
                        const ids = await listModels(host.settings(), host.getKey(), abort.signal, host.fetch);
                        // Render after act, keeping loaded IDs for the next settings panel.
                        loadedModels = ids;
                    } finally { clearTimeout(timer); controller.abort = null; }
                }, 'Список моделей загружен. Это не проверка генерации.', true);
            })); form.append(modelRow, models);
            for (const id of loadedModels) { const option = el('option'); option.value = id; models.append(option); }
            let picker;
            if (loadedModels.length) {
                const choices = select([['', 'Выберите модель'], ...loadedModels.map(id => [id, id])], config.model);
                choices.onchange = () => { host.saveSettings({ model: choices.value }); void render(); };
                picker = field('Доступные модели', choices);
                form.append(picker);
            }
            const help = el('details', undefined, 'pc-api-help');
            help.append(el('summary', 'О подключении'), el('p', 'OpenAI-совместимый API с разрешённым CORS. Если список моделей недоступен, введите модель вручную. Ключ хранится в настройках в открытом виде, как в Enhance; в промпт и журнал не передаётся.', 'pc-muted'));
            form.append(help);
        }
        const advanced = el('details', undefined, 'pc-settings-section');
        advanced.open = advancedOpen; advanced.ontoggle = () => { if (advanced.isConnected) advancedOpen = advanced.open; };
        advanced.append(el('summary', 'Дополнительно'));
        const limits = el('div', undefined, 'pc-limits'); advanced.append(limits);
        for (const [name, title, min, max] of [['timeout', 'Тайм-аут, с', 15, 600], ['maxTokens', 'Ответ, токены', 256, 32000], ['budget', 'Контекст, токены', 1024, 2000000]]) {
            const value = input(config[name], 'number'); value.min = min; value.max = max;
            value.onchange = () => { host.saveSettings({ [name]: value.value }); void render(); };
            limits.append(field(title, value));
        }
        advanced.append(el('p', 'Контекст — общий бюджет входа и ответа. Для другой модели бюджет задаётся вручную.', 'pc-muted'));
        if (config.mode !== 'current') {
            const tokenizer = input('', 'checkbox'); tokenizer.checked = config.allowHostTokenizer;
            tokenizer.onchange = () => host.saveSettings({ allowHostTokenizer: tokenizer.checked });
            const label = el('label', undefined, 'pc-check');
            label.append(tokenizer, el('span', 'Разрешить токенизатор ST для профилей и отдельного API'));
            advanced.append(label, el('p', 'По умолчанию оценка локальная и приблизительная. При включении ST может передать тексты серверу основного чата даже при превью.', 'pc-muted'));
        }
        section.append(advanced);
        const block = title => {
            const details = el('details', undefined, 'pc-settings-section'); details.append(el('summary', title)); section.append(details);
            const content = el('div', undefined, 'pc-provider-form'); details.append(content); return content;
        };
        const entries = block('Параметры записей');
        const orderMode = select([['manual', 'Вручную'], ['auto', 'Автоматически по номеру раздела'], ['reverse', 'Обратный порядок']], config.entryOrderMode ?? 'manual');
        orderMode.onchange = () => { host.saveSettings({ entryOrderMode: orderMode.value }); void render(); };
        entries.parentElement.open = entrySettingsOpen;
        entries.parentElement.ontoggle = () => { if (entries.isConnected) entrySettingsOpen = entries.parentElement.open; };
        entries.append(field('Приоритет новых записей', orderMode));
        if (config.entryOrderMode !== 'auto') {
            const reverse = config.entryOrderMode === 'reverse';
            const value = input(reverse ? config.entryReverseStart ?? 9999 : config.entryOrderValue ?? 100, 'number'); value.min = 0; value.max = 9999; value.step = 1;
            value.onchange = () => host.saveSettings({ [reverse ? 'entryReverseStart' : 'entryOrderValue']: value.value });
            entries.append(field(reverse ? 'Начальное значение приоритета' : 'Приоритет', value));
        }
        entries.append(el('p', 'Автоматически: 1, 2, 3… по числу разделов персоны в книге. Обратный порядок: от заданного числа вниз. При обновлении приоритет раздела сохраняется.', 'pc-muted'));
        const events = input('', 'checkbox'); events.checked = config.saveEvents === true;
        events.onchange = () => host.saveSettings({ saveEvents: events.checked });
        const eventsLabel = el('label', undefined, 'pc-check'); eventsLabel.append(events, el('span', 'Сохранять значимые события персоны')); entries.append(eventsLabel);
        entries.append(el('p', 'Выключено: сохраняются новые факты и изменения персоны, без хроники сюжета. Включено: также важные события её личной истории.', 'pc-muted'));
        for (const [name, title] of [['entryConstant', 'Постоянная активация'], ['entryVectorized', 'Векторизация'], ['entryExcludeRecursion', 'Не активировать при рекурсивном сканировании'], ['entryPreventRecursion', 'Не запускать рекурсию из записи']]) {
            const check = input('', 'checkbox'); check.checked = Boolean(config[name]); check.onchange = () => host.saveSettings({ [name]: check.checked });
            const label = el('label', undefined, 'pc-check'); label.append(check, el('span', title)); entries.append(label);
        }
        entries.append(el('p', 'Обычная активация — постоянная и векторизация выключены. Эти значения применяются к новым записям; у существующих сохраняются свои.', 'pc-muted'));
        const prompts = block('Промпт сборки и ключей');
        const prompt = el('textarea'); prompt.value = config.prompt || defaultPrompt(); prompt.rows = 10;
        prompt.onchange = () => host.saveSettings({ prompt: prompt.value });
        prompts.append(field('Инструкции модели', prompt), el('p', 'Текст записи — на языке описания персоны; ключи активации — на русском и английском.', 'pc-muted'), button('Восстановить промпт', () => { host.saveSettings({ prompt: '' }); prompt.value = defaultPrompt(); }));
        const compression = block('Промпт сжатия записей');
        const compressionPrompt = el('textarea'); compressionPrompt.value = config.compressionPrompt || DEFAULT_COMPRESSION_PROMPT; compressionPrompt.rows = 8;
        compressionPrompt.onchange = () => host.saveSettings({ compressionPrompt: compressionPrompt.value });
        compression.append(field('Инструкции сжатия', compressionPrompt), el('p', 'Сокращает формулировки и повторы, сохраняя факты. Используется выбранное подключение; ключи и параметры записи не меняются.', 'pc-muted'), button('Восстановить промпт сжатия', () => { host.saveSettings({ compressionPrompt: '' }); compressionPrompt.value = DEFAULT_COMPRESSION_PROMPT; }));
        const display = block('Отображение в чате');
        const boundary = input('', 'checkbox'); boundary.checked = config.showScanBoundary === true;
        boundary.onchange = () => host.saveSettings({ showScanBoundary: boundary.checked });
        const boundaryLabel = el('label', undefined, 'pc-check');
        boundaryLabel.append(boundary, el('span', 'Показывать границы анализа Persona Weaver'));
        display.append(boundaryLabel);
        const auto = block('Автосоздание записей');
        const enabled = input('', 'checkbox'); enabled.checked = Boolean(config.autoEnabled); enabled.disabled = !context;
        enabled.onchange = () => host.saveSettings({ autoEnabled: enabled.checked });
        const enableLabel = el('label', undefined, 'pc-check'); enableLabel.append(enabled, el('span', 'Автоматический анализ')); auto.append(enableLabel);
        const trigger = select([['messages', 'По числу сообщений'], ['tokens', 'По числу токенов']], config.autoTrigger);
        trigger.onchange = () => host.saveSettings({ autoTrigger: trigger.value }); auto.append(field('Условие запуска', trigger));
        for (const [key, title] of [['autoMessages', 'Интервал сообщений'], ['autoTokens', 'Интервал токенов']]) {
            const value = input(config[key], 'number'); value.min = key === 'autoMessages' ? 1 : 100;
            value.onchange = () => host.saveSettings({ [key]: value.value }); auto.append(field(title, value));
        }
        const buffer = input(config.autoBuffer, 'number'); buffer.min = 0; buffer.max = 50;
        buffer.onchange = () => { host.saveSettings({ autoBuffer: buffer.value }); buffer.value = host.settings().autoBuffer; };
        auto.append(field('Свежих сообщений оставлять в буфере', buffer));
        const save = input('', 'checkbox'); save.checked = Boolean(config.autoSave); save.onchange = () => host.saveSettings({ autoSave: save.checked });
        const saveLabel = el('label', undefined, 'pc-check'); saveLabel.append(save, el('span', 'Автоматически сохранять проверенные находки')); auto.append(saveLabel);
        const progress = el('p', '', 'pc-muted');
        let check = 0;
        async function refreshProgress() {
            const version = ++check;
            if (!auto.parentElement.open) return;
            progress.textContent = 'Расчёт порога…';
            try {
                const message = await host.automationStatus(context);
                if (version === check && progress.isConnected) progress.textContent = message;
            } catch (error) { if (version === check) progress.textContent = error.message; }
        }
        auto.parentElement.ontoggle = refreshProgress;
        auto.addEventListener('change', refreshProgress);
        auto.append(el('p', 'Настройки общие для всех чатов. Анализ запускается после ответов, когда окно закрыто. Каждый непрерывный участок считается отдельно, без буфера. Противоречия и детали модели требуют ручной проверки.', 'pc-muted'), progress, button('Сбросить ошибку автоматизации', () => { host.saveSettings({}); void refreshProgress(); say('Автоматизация продолжится после следующего ответа.'); }));
        if (context) {
            const names = [...new Set([...host.books(), context.book].filter(Boolean))];
            const books = select([['', 'Выберите лорбук'], ...names.map(name => [name, name])], context.book);
            const binding = el('div', undefined, 'pc-binding');
            binding.append(field('Лорбук персоны', books), iconButton('↻', 'Обновить книги', () => void act(() => host.refreshBooks())),
                button('Привязать', () => void act(() => host.bindBook(books.value), 'Лорбук привязан к персоне.')));
            const details = el('details', undefined, 'pc-settings-section'); details.open = bookOpen || !context.book;
            details.ontoggle = () => { if (details.isConnected) bookOpen = details.open; };
            const create = el('details', undefined, 'pc-create-book'); create.open = createOpen;
            create.ontoggle = () => { if (create.isConnected) createOpen = create.open; };
            const suggested = personaBookName(context.personaName);
            const name = input(newBookName || suggested); name.maxLength = 120;
            name.oninput = () => { newBookName = name.value; };
            const row = el('div', undefined, 'pc-create-book-row');
            row.append(field('Название нового лорбука', name), button('Создать и привязать', () => void act(async () => {
                await host.createBook(name.value);
                newBookName = ''; createOpen = false; bookOpen = true;
            }, 'Лорбук создан и привязан к персоне.')));
            create.append(el('summary', 'Создать лорбук'), row);
            details.append(el('summary', 'Лорбук персоны'), binding, create); section.append(details);
        }
        const actions = el('div', undefined, 'pc-settings-actions'); actions.append(button('Готово', showAnalysis, true)); section.append(actions);
        return section;
    }
    let loadedModels = [];

    async function analyze(force = false) {
        const result = await controller.analyze({ start: from, end: to, includeHidden: hidden, force,
            config: host.settings(), key: host.getKey() });
        if (result.repeated) {
            say(`${coverageNames[result.coverage.status]}: ${result.coverage.covered} из ${result.coverage.total} сообщений. Откройте прежние находки или нажмите «Повторить».`);
        } else {
            host.notify?.({ type: 'manual_completed', found: result.run.suggestions.length });
            selectedRun = result.run.id; selectedSuggestion = null; tab = 'suggestions';
            resultsFilter = 'all'; resultsPage = 0;
            say(result.run.validationIssues?.length
                ? `Корректных находок: ${result.run.suggestions.length}. Не прошли проверку источников: ${result.run.validationIssues.length}. Подробности ниже; сцена не отмечена обработанной.`
                : result.run.suggestions.length ? `Найдено предложений: ${result.run.suggestions.length}. Проверьте перед сохранением.` : 'Новых устойчивых деталей нет. Сцена отмечена проанализированной.', Boolean(result.run.validationIssues?.length));
        }
    }

    function showRangeEdges(target, sources) {
        const edges = sources.length === 1
            ? [['Сообщение', sources[0]]]
            : [['Начало', sources[0]], ['Конец', sources.at(-1)]];
        const rows = el('div', undefined, 'pc-preview-edges');
        for (const [label, source] of edges) {
            const edge = el('div', undefined, 'pc-preview-edge');
            const jump = button(`${label} · №${source.id}`, () => {
                try { host.revealMessage(source.id); void close(); }
                catch (error) { say(error.message, true); }
            });
            jump.classList.add('pc-text-button');
            jump.title = 'Перейти к сообщению в чате';
            const text = source.text.trim().replace(/\s+/gu, ' ');
            const excerpt = text.length > 120 ? `${text.slice(0, 120).trimEnd()}…` : text;
            edge.append(jump, el('p', excerpt));
            rows.append(edge);
        }
        target.replaceChildren(rows);
    }

    function rangePreview(context, state, sources) {
        const details = el('details', undefined, 'pc-range-preview');
        details.open = previewOpen;
        const manual = el('div');
        if (sources.length) showRangeEdges(manual, sources);
        else manual.append(el('p', 'Выберите диапазон с доступными сообщениями.', 'pc-muted'));
        const automatic = el('div');
        automatic.setAttribute('aria-live', 'polite');
        details.append(el('summary', 'Превью сканирования'),
            el('h3', 'Ручной диапазон'), manual, el('h3', 'Текущий диапазон автоанализа'), automatic);
        let requested = false;
        async function updateAutomatic() {
            if (requested) return;
            requested = true;
            automatic.append(el('p', 'Расчёт диапазона…', 'pc-muted'));
            try {
                const preview = await host.previewAutomaticRange(context, state);
                if (!details.isConnected) return;
                if (preview.sources) {
                    showRangeEdges(automatic, preview.sources);
                    automatic.prepend(el('p', preview.status, 'pc-muted'));
                    if (preview.progress) automatic.append(el('p', preview.progress, 'pc-muted'));
                } else automatic.replaceChildren(el('p', preview.status, 'pc-muted'));
            } catch (error) {
                if (details.isConnected) automatic.replaceChildren(el('p', error.message, 'pc-muted'));
            }
        }
        details.ontoggle = () => {
            if (!details.isConnected) return;
            previewOpen = details.open;
            if (previewOpen) void updateAutomatic();
        };
        if (previewOpen) void updateAutomatic();
        return details;
    }

    async function render() {
        if (!dialog?.open) return;
        const revision = ++renderRevision;
        syncActivity();
        let noChat = false;
        try {
            await flush();
            if (!dialog?.open) return;
            const scroll = body.dataset.screen === screen ? body.scrollTop : 0;
            body.dataset.screen = screen;
            settingsControl?.setAttribute('aria-pressed', String(screen === 'settings'));
            let context;
            try { context = host.capture(); }
            catch (error) {
                if (screen !== 'settings') { noChat = true; throw error; }
                // Connection settings do not depend on a saved chat being open.
            }
            if (screen === 'settings') {
                body.replaceChildren(settingsPanel(context)); body.scrollTop = scroll; syncActivity(); return;
            }
            const state = await controller.state(context);
            if (revision !== renderRevision || !dialog?.open) return;
            // Keep the complete old screen visible during the asynchronous book read.
            const requestedTab = tab;
            let entryBook, bookError;
            if (requestedTab === 'entries' && context.book) {
                try { entryBook = await host.readBook(context.book); }
                catch (error) { bookError = error; }
            }
            if (revision !== renderRevision || !dialog?.open) return;
            if (host.capture().identity !== context.identity || host.capture().book !== context.book || tab !== requestedTab || screen !== 'analysis') return;
            if (identity !== context.identity) { identity = context.identity; hidden = false; from = 0; to = Math.max(0, context.chat.length - 1); selectedRun = null; selectedSuggestion = null; resultsFilter = 'all'; resultsPage = 0; compressionSelection.clear(); }
            body.replaceChildren();
            const heading = el('div', undefined, 'pc-heading');
            heading.append(el('h2', context.personaName), el('p', `Чат: ${context.chatName}`, 'pc-muted'));
            body.append(heading);
            const bookLine = el('div', undefined, 'pc-book-line');
            const bookLink = button(context.book || 'Выбрать', () => showSettings(true)); bookLink.classList.add('pc-text-button'); bookLink.title = context.book || 'Выбрать лорбук персоны';
            bookLine.append(el('span', 'Лорбук персоны', 'pc-muted'), bookLink); body.append(bookLine);
            const connection = safeConnection(host.settings(), host);
            const connectionButton = button('', () => showSettings()); connectionButton.classList.add('pc-connection');
            const connectionName = `${{ current: 'Текущее подключение', profile: connection.profile || 'Профиль', custom: 'Отдельный API' }[connection.mode]} · ${connection.model}`;
            connectionButton.append(el('span', connectionName), el('span', 'Настроить ›', 'pc-connection-action'));
            connectionButton.title = connectionName; body.append(connectionButton);
            const scene = el('section', undefined, 'pc-scene'); scene.setAttribute('aria-label', 'Выбор сцены');
            const sceneHeading = el('div', undefined, 'pc-scene-heading');
            sceneHeading.append(el('strong', 'Сцена'), el('span', Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to >= from && to < context.chat.length ? `${to - from + 1} сообщ.` : 'Выберите диапазон', 'pc-muted'));
            scene.append(sceneHeading);
            const toolbar = el('div', undefined, 'pc-range-row'); toolbar.title = 'Номера сообщений начинаются с нуля. Обе границы включены.';
            const start = input(from, 'number'), end = input(to ?? Math.max(0, context.chat.length - 1), 'number');
            start.min = end.min = 0; start.max = end.max = Math.max(0, context.chat.length - 1);
            start.onchange = () => { from = Number(start.value); void render(); };
            end.onchange = () => { to = Number(end.value); void render(); };
            toolbar.append(field('От', start), el('span', '—', 'pc-range-divider'), field('До', end),
                button('Анализировать', () => void act(() => analyze(false), null, true), true));
            const include = input('', 'checkbox'); include.checked = hidden; include.onchange = () => { hidden = include.checked; void render(); };
            const includeLabel = el('label', undefined, 'pc-check'); includeLabel.append(include, el('span', 'Скрытые сообщения'));
            scene.append(toolbar);
            let coverage, sources = [];
            let currentScene = false;
            try {
                sources = selectSources(context.chat, from, to, { includeHidden: hidden });
                coverage = rangeCoverage(context.chat, sources, state.runs);
                currentScene = hasCurrentScene(context.chat, sources, state.runs);
            }
            catch { /* Invalid/empty selection is explained when starting analysis. */ }
            const options = el('div', undefined, 'pc-scene-options');
            const coverageLabel = coverage?.status === 'done' && !currentScene ? 'Нужен анализ сообщений вместе' : coverageNames[coverage?.status];
            options.append(includeLabel, el('span', coverage ? `${coverageLabel}${coverage.covered ? ` · ${coverage.covered}/${coverage.total}` : ''}` : 'Диапазон не выбран', 'pc-coverage-status'));
            scene.append(options);
            const coverageBar = el('div', undefined, 'pc-coverage');
            const next = button('Следующий участок для анализа →', () => {
                try {
                    const range = nextRangeForAnalysis(context.chat, state.runs, hidden);
                    if (!range) { say('Все доступные сообщения проанализированы.'); return; }
                    from = range.start; to = range.end;
                    if (range.refresh) say('Выбрана сцена с устаревшими находками. Нажмите «Анализировать», чтобы получить актуальный результат.');
                    void render();
                } catch (error) { say(error.message, true); }
            }); next.classList.add('pc-text-button'); coverageBar.append(next);
            if (coverage?.covered) {
                const repeat = button('Повторить', () => void act(() => analyze(true), null, true)); repeat.classList.add('pc-text-button'); coverageBar.append(repeat);
            }
            scene.append(coverageBar, rangePreview(context, state, sources)); body.append(scene);
            const tabs = el('div', undefined, 'pc-tabs'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Разделы Persona Weaver');
            for (const [id, title] of [['suggestions', 'Находки'], ['entries', 'Записи'], ['runs', 'Сцены'], ['history', 'История']]) {
                const control = button(title, async () => {
                    tab = id;
                    await render();
                    if (dialog?.open && tab === id) body.querySelector('[aria-selected=true]')?.focus({ preventScroll: true });
                });
                control.tabIndex = tab === id ? 0 : -1;
                control.setAttribute('aria-controls', 'pc-tab-panel');
                control.id = 'pc-tab-' + id;
                control.onkeydown = event => {
                    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
                    if (!step) return;
                    event.preventDefault();
                    const items = [...tabs.children];
                    items[(items.indexOf(control) + step + items.length) % items.length].click();
                };
                control.setAttribute('role', 'tab'); control.setAttribute('aria-selected', String(tab === id)); tabs.append(control);
            }
            body.append(tabs);
            const panel = el('section', undefined, 'pc-panel'); panel.setAttribute('aria-label', 'Содержимое выбранного раздела'); body.append(panel);
            panel.id = 'pc-tab-panel'; panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', 'pc-tab-' + tab);
            if (tab === 'suggestions') renderSuggestions(panel, context, state);
            if (tab === 'runs') renderRuns(panel, context, state);
            if (tab === 'history') renderHistory(panel, state, context);
            if (tab === 'entries') {
                if (!context.book) panel.append(el('p', 'Сначала привяжите лорбук к персоне.'));
                else if (bookError) {
                    panel.append(el('p', bookError.message, 'pc-warning'), button('Проверить привязку', () => showSettings(true)));
                }
                else renderEntries(panel, context, entryBook, state);
            }
            body.scrollTop = scroll;
            syncActivity();
        } catch (error) {
            if (revision !== renderRevision || !dialog?.open) return;
            say(error.message, true);
            if (!noChat && !drafts.size) {
                body.replaceChildren(el('p', 'Не удалось загрузить данные Weaver. ' + error.message, 'pc-warning'), button('Повторить загрузку', () => void render()));
            } else if (noChat) {
                const empty = el('div', undefined, 'pc-empty');
                empty.append(el('strong', 'Откройте чат и выберите персону'), el('p', 'Подключение можно настроить заранее.'));
                body.replaceChildren(empty, button('Настройки подключения', () => showSettings()));
            }
        }
    }

    function resultControls(panel, state, context) {
        const filter = select([['all', 'Все'], ['findings', 'С находками'], ['pending', 'Ожидают решения']], resultsFilter);
        filter.onchange = () => { resultsFilter = filter.value; resultsPage = 0; selectedRun = null; selectedSuggestion = null; void render(); };
        panel.append(field('Показать результаты', filter));
        const result = resultPage(state.runs, resultsFilter, resultsPage, run => !staleReason(context, run));
        resultsPage = result.page;
        const nav = el('div', undefined, 'pc-actions'); nav.setAttribute('aria-label', 'Страницы результатов');
        nav.append(el('span', `Результатов: ${result.total} · ${result.page + 1}/${result.pages}`, 'pc-muted'));
        if (result.pages > 1) {
            for (const [label, step] of [['Новее', -1], ['Раньше', 1]]) {
                const control = button(label, () => { resultsPage += step; selectedRun = null; selectedSuggestion = null; void render(); });
                control.disabled = result.page + step < 0 || result.page + step >= result.pages; nav.append(control);
            }
        }
        panel.append(nav);
        return result.runs;
    }

    function renderSuggestions(panel, context, state) {
        if (!state.runs.length) {
            const empty = el('div', undefined, 'pc-empty');
            empty.append(el('strong', 'Новых находок пока нет'), el('p', 'Выберите сцену — здесь появятся детали для проверки.')); panel.append(empty); return;
        }
        const visible = resultControls(panel, state, context);
        if (!visible.length) { panel.append(el('p', 'Нет результатов для выбранного фильтра.', 'pc-empty')); return; }
        const run = visible.find(item => item.id === selectedRun) ?? visible[0]; selectedRun = run.id;
        const currentRuns = new Set(visible.filter(item => !staleReason(context, item)));
        const stale = !currentRuns.has(run);
        const picker = select(visible.map(item => [item.id, `№${item.start}–${item.end} · ${new Date(item.date).toLocaleString()} · ${item.suggestions.length} находок${currentRuns.has(item) ? '' : ' · Устарел'}`]), run.id);
        picker.onchange = () => { selectedRun = picker.value; selectedSuggestion = null; void render(); }; panel.append(field('Результат анализа', picker));
        if (stale) panel.append(el('p', 'Устаревший результат. ' + staleReason(context, run) + ' Для новых находок повторите анализ актуальной сцены.', 'pc-warning'));
        if (run.validationIssues?.length) {
            const issues = el('details', undefined, 'pc-warning pc-validation-issues'); issues.open = true;
            issues.append(el('summary', `Не прошли проверку источников: ${run.validationIssues.length}`),
                el('p', 'Эти предложения не добавлены в очередь и не могут быть сохранены. Корректные находки доступны ниже. Сцена не отмечена обработанной.'));
            for (const issue of run.validationIssues) {
                const row = el('section', undefined, 'pc-record');
                row.append(el('h3', issue.title), el('p', `${issue.sourceId ? `Источник ${issue.sourceId}` : `Сообщение №${issue.messageId ?? '?'}`} · ${issue.reason}`), el('blockquote', issue.quote));
                const source = run.sources.find(item => item.id === issue.messageId);
                if (source) {
                    const original = el('details'); original.append(el('summary', 'Исходное сообщение'), el('pre', source.text, 'pc-entry-text')); row.append(original);
                }
                issues.append(row);
            }
            panel.append(issues);
        }
        if (!run.suggestions.length) { panel.append(el('p', run.validationIssues?.length ? 'Нет находок, прошедших проверку источников. Можно повторить анализ.' : run.analysisOutcome === 'no_changes' ? 'Модель завершила анализ: изменений не требуется.' : 'В этой сцене новых устойчивых деталей не найдено.', 'pc-empty')); if (run.analysisOutcome === 'no_changes' && run.analysisReason) panel.append(el('p', run.analysisReason, 'pc-muted')); return; }
        const layout = el('div', undefined, 'pc-review');
        const list = el('nav', undefined, 'pc-list'); list.setAttribute('aria-label', 'Найденные детали');
        const current = run.suggestions.find(item => item.id === selectedSuggestion) ?? run.suggestions.find(item => item.status === 'pending') ?? run.suggestions[0];
        const prepared = state.history.find(item => item.status === 'prepared' && item.suggestionId === current.id);
        const editable = current.status === 'pending' && !prepared && !stale;
        selectedSuggestion = current.id;
        for (const item of run.suggestions) {
            const control = button('', () => {
                selectedSuggestion = item.id;
                void render().then(() => {
                    body.querySelector('.pc-review')?.classList.add('pc-show-detail');
                    body.querySelector('.pc-detail')?.scrollIntoView({ block: 'start' });
                });
            });
            control.classList.add('pc-item'); control.setAttribute('aria-pressed', String(item.id === current.id));
            const status = stale && item.status === 'pending' ? 'Устарела' : statusNames[item.status];
            control.append(el('strong', item.title), el('small', `${status}${item.evidenceIssue ? ' · Проверьте источники' : ''}${item.keywordIssue ? ' · Ошибка ключей RU / EN' : ''}${item.conflict ? ' · Противоречие' : ''}`)); list.append(control);
        }
        const detail = el('article', undefined, 'pc-detail');
        const back = button('← К списку', () => { layout.classList.remove('pc-show-detail'); list.scrollIntoView({ block: 'start' }); }); back.classList.add('pc-back'); detail.append(back);
        detail.append(el('div', CATEGORIES[current.category] ?? current.categoryName, 'pc-tag'), el('h3', current.title), el('p', current.reason, 'pc-reason'));
        if (current.categoryProposal && editable) {
            const proposal = el('section', undefined, 'pc-warning');
            proposal.append(el('strong', 'Предложение новой категории'), el('p', current.categoryProposal.reason), el('p', 'Всегда требует ручного подтверждения. При переносе в существующий раздел проверьте и отредактируйте собранный текст ниже.'));
            const name = input(current.categoryName ?? current.categoryProposal.name);
            const destinations = new Map(Object.entries(SECTION_NAMES));
            for (const entry of Object.values(run.baselines)) if (entry.personaCanon.categoryName) destinations.set(entry.personaCanon.category, entry.personaCanon.categoryName);
            const destination = select([['new', 'Новая категория'], ...destinations], current.categoryName && current.target === null ? 'new' : current.category);
            proposal.append(field('Название категории', name), field('Раздел для сведений', destination), button('Обновить предложение', () => void act(() => controller.configureCategory(run.id, current.id, { name: name.value, destination: destination.value }), 'Предложение обновлено. Проверьте текст перед сохранением.')));
            detail.append(proposal);
        }
        if (current.conflict) detail.append(el('p', 'Есть противоречие. Сравните источники и вручную отредактируйте итоговый текст перед принятием.', 'pc-warning'));
        if (current.evidenceIssue) detail.append(el('p', `Источники не подтверждены. Проверьте дополнение по переписке. Можно сохранить вручную; автосохранение пропустит эту находку. ${current.evidenceIssue}`, 'pc-warning'));
        if (current.modelAuthored) detail.append(el('p', 'Среди источников есть деталь, добавленная моделью. Проверьте, подходит ли она персоне.', 'pc-warning'));
        if (current.authorReview) detail.append(el('p', 'Источник может относиться к другой персоне. Проверьте авторство перед сохранением.', 'pc-warning'));
        if (current.templateReview) detail.append(el('p', 'Новый макрос в тексте или ключах. SillyTavern может подставить другое значение при активации. Проверьте вручную.', 'pc-warning'));
        const diff = el('div', undefined, 'pc-diff');
        const before = el('section'); before.append(el('span', 'Сейчас', 'pc-muted'), el('p', current.before ?? 'Новой записи пока нет.', 'pc-before'));
        const text = el('textarea'); text.value = current.content; text.rows = 6; text.readOnly = !editable;
        text.oninput = () => draft(context, run, current, { content: text.value });
        diff.append(before, field('Предлагаемый текст', text)); detail.append(diff);
        const label = select([['chat', `Из чата: ${run.chatName}`], ['general', 'Общее']], current.label); label.disabled = !editable;
        label.title = 'Метка не ограничивает активацию записи.';
        label.onchange = () => draft(context, run, current, { label: label.value }); detail.append(field('Метка', label));
        if (editable) {
            if (current.keywordIssue) {
                detail.append(el('p', `«${current.title}»: ${current.keywordIssue} Находка сохранена для проверки. Введите два исправленных regex-ключа RU / EN или перегенерируйте только ключи.`, 'pc-warning'));
                detail.append(button('Перегенерировать ключи', () => void act(() => controller.regenerateKeys(run.id, current.id, { config: host.settings(), key: host.getKey() }), 'Ключи обновлены. Проверьте их перед сохранением.', true)));
            }
            const keys = el('textarea'); keys.rows = 3; keys.value = current.keywords; keys.className = 'pc-key-editor'; keys.oninput = () => draft(context, run, current, { keywords: keys.value });
            keys.title = 'Каждый regex-ключ целиком на отдельной строке'; detail.append(field('Ключи активации RU / EN', keys));
            for (const [name, title] of [['constant', 'Постоянная активация'], ['vectorized', 'Векторизация'], ['excludeRecursion', 'Не активировать рекурсией'], ['preventRecursion', 'Не запускать рекурсию']]) {
                const value = input('', 'checkbox'); value.checked = Boolean(current[name]); value.onchange = () => draft(context, run, current, { [name]: value.checked });
                const check = el('label', undefined, 'pc-check'); check.append(value, el('span', title)); detail.append(check);
            }
        }
        const evidence = el('details', undefined, 'pc-evidence'); evidence.append(el('summary', 'Источники и авторство'));
        for (const source of current.evidence) {
            const sourceLabel = `Сообщение №${source.messageId} · ${source.author === 'user' ? 'Пользователь' : 'Модель'}`;
            evidence.append(el('blockquote', source.quote), stale ? el('span', sourceLabel, 'pc-muted') : button(sourceLabel, () => {
                try { host.revealMessage(source.messageId); void close(); } catch (error) { say(error.message, true); }
            }));
        }
        detail.append(evidence);
        if (prepared) detail.append(el('p', 'Сохранение не завершено. Проверьте операцию в разделе «История» перед изменением предложения.', 'pc-warning'));
        if (editable) {
            const actions = el('div', undefined, 'pc-actions');
            actions.append(button('Принять и сохранить', () => {
                if (current.conflict && !confirm('Вы проверили противоречие и хотите сохранить предложенный текст?')) return;
                void act(() => controller.apply(run.id, current.id), 'Правка сохранена в лорбук.');
            }, true), button('Отклонить', () => void act(() => controller.edit(run.id, current.id, { status: 'rejected' }), 'Предложение отклонено. Лорбук не изменён.')));
            detail.append(actions);
        }
        layout.append(list, detail); panel.append(layout);
    }

    function renderRuns(panel, context, state) {
        if (!state.runs.length) panel.append(el('p', 'Успешных анализов пока нет.', 'pc-empty'));
        const visible = resultControls(panel, state, context);
        if (state.runs.length && !visible.length) panel.append(el('p', 'Нет результатов для выбранного фильтра.', 'pc-empty'));
        for (const run of visible) {
            const row = el('section', undefined, 'pc-record');
            let current = false;
            try { current = !staleReason(context, run); } catch { /* Deleted range. */ }
            row.append(el('h3', `№${run.start}–${run.end} · ${run.validationIssues?.length ? 'Есть ошибки источников' : run.suggestions.some(item => item.status === 'pending' && item.keywordIssue) ? 'Есть ошибки ключей' : current ? 'Проанализирован' : 'Устаревший результат'}`),
                el('p', `${new Date(run.date).toLocaleString()} · ${run.connection.model} · ≈${run.inputTokens} токенов входа`, 'pc-muted'),
                button(`Открыть находки (${run.suggestions.length})`, () => { selectedRun = run.id; selectedSuggestion = null; tab = 'suggestions'; void render(); })); panel.append(row);
        }
    }

    function downloadJson(data, filename) {
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        const link = el('a'); link.href = url; link.download = filename; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function renderHistory(panel, state, context) {
        const unsaved = controller.unsaved.get(context.identity);
        if (unsaved) {
            panel.append(el('p', 'Последний результат не записан в журнал. Файл содержит личные данные и не предназначен для импорта.', 'pc-warning'),
                button('Скачать несохранённый результат', () => {
                    downloadJson(unsaved, 'persona-weaver-unsaved.json');
                    say('Проверьте файл. Затем подтвердите сохранение копии в «Истории».');
                }),
                button('Копия сохранена', () => {
                    if (controller.unsaved.get(context.identity) !== unsaved || !confirm('Убрать временную копию из этой вкладки и разрешить новые запросы? Убедитесь, что файл сохранён.')) return;
                    controller.unsaved.delete(context.identity);
                    void render();
                }));
        }
        const size = journalSize(state);
        panel.append(el('p', `Журнал заполнен на ${(100 * size / JOURNAL_LIMIT).toFixed(1)}%. Экспорт содержит тексты чата и не освобождает место.`, size > JOURNAL_LIMIT * 0.9 ? 'pc-warning' : 'pc-muted'));
        if (!state.history.length) panel.append(el('p', 'Изменений лорбука пока нет.', 'pc-empty'));
        for (const item of [...state.history].reverse()) {
            const row = el('section', undefined, 'pc-record');
            row.append(el('h3', `${item.after?.comment ?? item.before?.comment ?? 'Запись'} · ${historyStatus(item)}`),
                el('p', `${new Date(item.date).toLocaleString()} · ${item.book} · ${{ apply: 'Правка', compress: 'Сжатие', undo: 'Откат', label: 'Метка' }[item.kind]}`, 'pc-muted'));
            const versions = el('details'); versions.append(el('summary', 'Посмотреть сохранённые версии'));
            versions.ontoggle = () => {
                if (versions.open && !versions.querySelector('pre')) versions.append(el('pre', JSON.stringify({ before: item.before, after: item.after }, null, 2)));
            };
            row.append(versions);
            if (item.status === 'prepared') row.append(button('Проверить / повторить незавершённую запись', () => void act(() => controller.recover(item.id), 'Состояние операции проверено.')));
            if (item.status === 'applied' && !item.undoOf) row.append(button(item.before === null ? 'Удалить созданную запись' : 'Восстановить предыдущую версию', () => {
                if (confirm(item.before === null ? 'Удалить запись, созданную этой операцией? Если её меняли позднее, удаление будет заблокировано.' : 'Восстановить предыдущую версию? Более поздние изменения не будут затёрты.')) void act(() => controller.undo(item.id), 'Операция отменена.');
            })); panel.append(row);
        }
        panel.append(button('Экспортировать журнал этого чата', () => downloadJson(state, 'persona-canon-journal.json')));
    }

    function renderEntries(panel, context, book, state) {
        if (selectionBook !== context.book) { compressionSelection.clear(); selectionBook = context.book; }
        const compress = button('', () => void act(async () => {
            await controller.compress({ ids: [...compressionSelection], config: host.settings(), key: host.getKey() });
            compressionSelection.clear();
        }, 'Сжатие готово. Проверьте результаты перед сохранением.', true), true);
        compress.classList.add('pc-compress-action');
        const updateSelection = () => {
            compress.textContent = compressionSelection.size ? `Сжать · ${compressionSelection.size}` : 'Сжать';
            compress.setAttribute('aria-label', `Сжать выбранные (${compressionSelection.size})`);
            compress.title = compressionSelection.size ? 'Сжать выбранные записи' : 'Выберите записи галочками';
            compress.disabled = !compressionSelection.size;
        };
        updateSelection();
        const filter = select([['all', 'Все записи'], ['general', 'С меткой «Общее»'], ['chat', 'Из текущего чата']], labelFilter);
        filter.setAttribute('aria-label', 'Показать'); filter.title = 'Фильтр записей';
        filter.onchange = () => { labelFilter = filter.value; void render(); };
        const toolbar = el('div', undefined, 'pc-entry-toolbar'); toolbar.append(filter, compress); panel.append(toolbar);
        const queue = (state.compressions ?? []).filter(item => item.book === context.book && item.status === 'pending');
        if (queue.length) {
            panel.append(el('h3', `Результаты сжатия (${queue.length})`));
            for (const item of [...queue].reverse()) {
                const row = el('section', undefined, 'pc-record pc-compression-result');
                row.append(el('h3', item.before.comment), el('p', `До: ≈${item.beforeTokens} · После: ≈${item.afterTokens} токенов`, 'pc-muted'));
                const before = el('details'); before.append(el('summary', 'Было'), el('p', item.before.content, 'pc-entry-text'));
                const text = el('textarea'); text.value = item.content; text.rows = 6;
                text.oninput = () => draft(context, null, item, { content: text.value }, true);
                row.append(before, field(`Сжатый текст: ${item.before.comment}`, text));
                const actions = el('div', undefined, 'pc-actions');
                const prepared = state.history.some(operation => operation.compressionId === item.id && operation.status === 'prepared');
                if (prepared) { text.readOnly = true; actions.append(el('p', 'Сохранение не подтверждено. Проверьте операцию в истории.')); }
                else actions.append(button('Принять сжатие', () => void act(() => controller.applyCompression(item.id), 'Сжатие сохранено. Предыдущая версия доступна в истории.'), true),
                    button('Перегенерировать', () => void act(() => controller.compress({ retryId: item.id, config: host.settings(), key: host.getKey() }), 'Вариант сжатия обновлён.', true)),
                    button('Отклонить сжатие', () => void act(() => controller.editCompression(item.id, { status: 'rejected' }), 'Предложение сжатия отклонено.')));
                row.append(actions); panel.append(row);
            }
        }
        const entries = managedEntries(book, context.persona).filter(entry => labelFilter === 'all' || entry.personaCanon.origins.some(origin => labelFilter === 'general' ? origin.kind === 'general' : origin.kind === 'chat' && origin.context === context.identity));
        if (!entries.length) panel.append(el('p', 'Управляемых записей с такой меткой пока нет.', 'pc-empty'));
        for (const entry of entries) {
            const row = el('section', undefined, 'pc-record pc-entry-record');
            const check = input('', 'checkbox'); check.checked = compressionSelection.has(String(entry.uid));
            check.setAttribute('aria-label', `Выбрать для сжатия: ${entry.comment}`);
            row.classList.toggle('pc-selected', check.checked);
            check.onchange = () => { if (check.checked) compressionSelection.add(String(entry.uid)); else compressionSelection.delete(String(entry.uid)); row.classList.toggle('pc-selected', check.checked); updateSelection(); };
            const choose = el('label', undefined, 'pc-entry-select'); choose.append(check, el('span', entry.comment));
            const heading = el('h3', undefined, 'pc-entry-heading'); heading.append(choose);
            row.append(heading, el('p', entryLabels(entry).join(' · '), 'pc-tag'), el('p', entry.content, 'pc-entry-text'));
            const details = el('details'); details.append(el('summary', 'Метки отдельных добавлений'));
            for (const origin of entry.personaCanon.origins) {
                const picker = select([['general', 'Общее'], ['chat', `Из чата: ${origin.chatName}`]], origin.kind);
                picker.onchange = () => void act(() => controller.relabel(String(entry.uid), origin.id, picker.value), 'Метка обновлена. Активация записи не изменилась.');
                details.append(field(new Date(origin.date).toLocaleString(), picker));
            }
            row.append(details); panel.append(row);
        }
    }

    controller.subscribe(() => { syncActivity(); if (!controller.busy && !working) void render(); });
    subscribe(() => { syncActivity(); if (!working) void render(); });
    return async function open() {
        if (dialog?.open) { dialog.focus(); return; }
        dialog = el('dialog'); dialog.id = 'persona-canon-dialog'; dialog.setAttribute('aria-label', 'Persona Weaver');
        const bar = el('header', undefined, 'pc-titlebar');
        settingsControl = iconButton('⚙', 'Настройки', () => screen === 'settings' ? showAnalysis() : showSettings());
        bar.append(el('strong', 'Persona Weaver'), iconButton('↻', 'Обновить', () => void render()), settingsControl, iconButton('×', 'Закрыть', () => void close()));
        body = el('div', undefined, 'pc-body'); status = el('footer', 'Изменения сохраняются после подтверждения.', 'pc-status');
        status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
        activityRow = el('div', undefined, 'pc-activity'); activityRow.hidden = true;
        activityRow.setAttribute('role', 'status'); activityRow.setAttribute('aria-live', 'polite');
        const spinner = el('span', undefined, 'pc-spinner'); spinner.setAttribute('aria-hidden', 'true');
        activityText = el('span'); activityRow.append(spinner, activityText);
        cancelControl = button('Остановить', () => controller.cancel()); cancelControl.setAttribute('aria-label', 'Отменить запрос'); cancelControl.classList.add('pc-stop'); cancelControl.hidden = true; bar.append(cancelControl);
        dialog.append(bar, activityRow, body, status); dialog.addEventListener('cancel', event => { event.preventDefault(); void close(); });
        document.body.append(dialog); dialog.showModal();
        // The shell stays dark even when a light ST theme supplies dark text.
        const rgb = getComputedStyle(dialog).color.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (rgb && 0.2126 * rgb[1] + 0.7152 * rgb[2] + 0.0722 * rgb[3] < 160) dialog.classList.add('pc-light-theme');
        await render();
    };
}
