/**
 * Approved direction: manual scene analysis, evidence-backed suggestions,
 * explicit review before writes, one persona book and informational labels.
 * Pure policy module; no network, storage, or SillyTavern side effects.
 */
import { evidenceSources } from './evidence.mjs';
import { normalizeSpaces, normalizeJsonSyntax, originalQuote } from './unicode.mjs';

export const CATEGORIES = Object.freeze({
    appearance: 'Внешность',
    habits: 'Привычки и предпочтения',
    skills: 'Навыки и ограничения',
    history: 'Прошлое и семья',
    values: 'Ценности и границы',
    relationships: 'Отношения',
});

export function contextIdentity({ persona, character, group, integrity }) {
    if (typeof persona !== 'string' || !persona || typeof integrity !== 'string' || !integrity) {
        throw new Error('Не выбрана персона или не загружен сохранённый чат.');
    }
    const owner = group != null ? ['group', String(group)] : ['character', character];
    if (typeof owner[1] !== 'string' || !owner[1]) throw new Error('Не определён владелец чата.');
    // integrity survives renaming; a branch receives a new integrity in this ST.
    return JSON.stringify([persona, ...owner, integrity]);
}

export function selectSources(chat, start, end, { includeHidden = false, allowEmpty = false } = {}) {
    if (!Array.isArray(chat) || !Number.isInteger(start) || !Number.isInteger(end)
        || start < 0 || end < start || end >= chat.length) {
        throw new Error('Некорректный диапазон сообщений.');
    }
    const sources = [];
    for (let id = start; id <= end; id++) {
        const message = chat[id];
        // ST uses is_system for hidden messages. Inclusion is an explicit choice.
        if (!message || (!includeHidden && message.is_system) || typeof message.mes !== 'string' || !message.mes.trim()) continue;
        // While generating another swipe, ST can leave the previous text in mes.
        if (Array.isArray(message.swipes) && message.swipes.length && message.swipe_id >= message.swipes.length) continue;
        sources.push({
            id, text: message.mes, name: String(message.name ?? ''),
            author: message.is_user ? 'user' : 'model',
            swipe: message.swipe_id ?? null, hidden: Boolean(message.is_system),
        });
    }
    if (!sources.length && !allowEmpty) throw new Error('В диапазоне нет доступных текстовых сообщений.');
    return sources;
}

export function sourcesAreCurrent(chat, sources) {
    return sources.every(source => {
        const message = chat[source.id];
        return message && message.mes === source.text && String(message.name ?? '') === source.name
            && (message.is_user ? 'user' : 'model') === source.author
            && (message.swipe_id ?? null) === source.swipe && Boolean(message.is_system) === source.hidden;
    });
}

// ST may pin different user personas within one conversation.
export function needsAuthorReview(chat, persona, personaName, evidence) {
    return evidence.some(({ messageId, author }) => {
        if (author !== 'user') return false;
        const message = chat[messageId];
        const avatar = message?.force_avatar;
        if (!avatar) return Boolean(message?.name && message.name !== personaName);
        if (typeof avatar !== 'string') return true;
        if (avatar.startsWith('User Avatars/')) return avatar !== 'User Avatars/' + persona;
        try {
            const url = new URL(avatar, 'https://local.invalid');
            return url.pathname !== '/thumbnail' || url.searchParams.get('type') !== 'persona' || url.searchParams.get('file') !== persona;
        } catch { return true; }
    });
}

function requiredText(value, label, maxLength, prose = true) {
    if (prose && typeof value === 'string') value = normalizeSpaces(value);
    if (typeof value !== 'string' || !normalizeSpaces(value).trim() || value.length > maxLength) {
        throw new Error(`Некорректное поле: ${label}.`);
    }
    return value.trim();
}

/** Model output contract: { suggestions: [{ target, category, title, content,
 * reason, conflict, evidence: [{ messageId, quote }] }] }.
 * target is null for creation, otherwise a permitted existing entry ID.
 * Labels, ownership, authorship and lifecycle status are assigned by the app.
 * retainEvidenceIssues keeps invalid-source proposals for manual review.
 * The legacy strict callback rejects only proposals with invalid evidence;
 * malformed top-level/schema data still fails the complete response.
 */
export function validateSuggestions(result, { sources, entries = [], onEvidenceIssue, prepareKeywords, retainEvidenceIssues = false, allowCustom = false, customCategories = [] }) {
    if (!result || !Array.isArray(result.suggestions) || result.suggestions.length > 20) {
        throw new Error('Ожидается объект suggestions с максимум 20 предложениями.');
    }
    const byId = new Map(sources.map(source => [source.id, source]));
    const paragraphs = evidenceSources(sources);
    const targets = new Map(entries.map(entry => [String(entry.id), entry]));
    const used = new Set();
    return result.suggestions.map(raw => {
        if (!raw || typeof raw.category !== 'string' || !(Object.hasOwn(CATEGORIES, raw.category) || customCategories.includes(raw.category) || (allowCustom && raw.category === 'custom')) || typeof raw.conflict !== 'boolean') {
            throw new Error('Некорректная категория или отметка конфликта.');
        }
        const title = requiredText(raw.title, 'название', 160);
        const content = requiredText(raw.content, 'содержание', 16000);
        const reason = requiredText(raw.reason, 'обоснование', 2000);
        if (raw.target !== null && typeof raw.target !== 'string') throw new Error('Некорректная целевая запись.');
        const existing = raw.target === null ? null : targets.get(raw.target);
        if (raw.target !== null && !existing) throw new Error('Запись не разрешена для обновления.');
        const key = existing ? `entry:${raw.target}` : `new:${raw.category}:${title.toLocaleLowerCase()}`;
        if (used.has(key)) throw new Error('Несколько предложений для одной записи: нужен согласованный вариант.');
        let failedEvidence;
        let evidence;
        let evidenceIssue;
        try {
            if (!Array.isArray(raw.evidence) || !raw.evidence.length) {
                throw new Error('Источники не указаны.');
            }
            evidence = raw.evidence.map(item => {
                try {
                    failedEvidence = item;
                    if (item && Object.hasOwn(item, 'sourceId')) {
                        const original = paragraphs.get(item.sourceId);
                        if (!original) throw new Error('Указанный ID абзаца отсутствует в отправленной сцене.');
                        return { ...original };
                    }
                    const source = byId.get(item?.messageId);
                    const quote = requiredText(item?.quote, 'цитата', 4000, false);
                    if (!source) throw new Error('Указанное сообщение отсутствует в выбранной сцене.');
                    const original = originalQuote(source.text, quote);
                    if (original === null) throw new Error('Цитата отсутствует в выбранном сообщении. Нужен непрерывный дословный фрагмент без сокращений и склейки.');
                    return { messageId: source.id, quote: original, author: source.author };
                } catch (error) {
                    if (!retainEvidenceIssues) throw error;
                    evidenceIssue = error.message; return null;
                }
            }).filter(Boolean);
        } catch (error) {
            if (!onEvidenceIssue && !retainEvidenceIssues) throw error;
            onEvidenceIssue?.({ title, reason: error.message,
                sourceId: typeof failedEvidence?.sourceId === 'string' ? failedEvidence.sourceId.slice(0, 80) : null,
                messageId: Number.isInteger(failedEvidence?.messageId) ? failedEvidence.messageId : /^\d+:/.test(failedEvidence?.sourceId ?? '') ? Number(failedEvidence.sourceId.split(':')[0]) : null,
                quote: typeof failedEvidence?.quote === 'string' ? failedEvidence.quote.slice(0, 4000) : '' });
            if (!retainEvidenceIssues) return null;
            evidence = []; evidenceIssue = error.message;
        }
        used.add(key);
        return {
            target: raw.target, category: raw.category, title, content, reason,
            ...(raw.category === 'custom' ? { categoryName: raw.categoryName,
                categoryReason: typeof raw.categoryReason === 'string' ? normalizeSpaces(raw.categoryReason) : raw.categoryReason } : {}),
            before: existing?.content ?? null, conflict: raw.conflict, evidence,
            ...(evidenceIssue ? { evidenceIssue } : {}),
            ...(prepareKeywords ? prepareKeywords(raw.keywords) : {
                keywords: Array.isArray(raw.keywords) && raw.keywords.every(key => typeof key === 'string' && key.length <= 3000) ? raw.keywords.slice(0, 30).join('\n') : '',
            }),
            modelAuthored: evidence.some(item => item.author === 'model'), status: 'pending',
        };
    }).filter(Boolean);
}

export function managedEntries(book, persona) {
    return Object.values(book.entries ?? {}).filter(entry => entry.personaCanon?.version === 1 && entry.personaCanon.persona === persona);
}

export function entryLabels(entry) {
    const labels = new Map();
    for (const origin of entry.personaCanon?.origins ?? []) {
        const key = origin.kind === 'general' ? 'general' : origin.context;
        labels.set(key, origin.kind === 'general' ? 'Общее' : `Из чата: ${origin.chatName}`);
    }
    return [...labels.values()];
}

export function messageAnchor(message) {
    return message?.swipe_info?.[0]?.send_date ?? message?.send_date ?? null;
}

export function replyGenerationKey(message) {
    const anchor = messageAnchor(message);
    if (anchor == null || message?.gen_started == null) return null;
    return JSON.stringify([anchor, message.gen_started, message.swipe_id ?? 0]);
}

export function sceneSourcesAreCurrent(chat, { start, end, includeHidden, sources, sourceAnchors }) {
    if (end >= chat.length) return false;
    return canRestore(selectSources(chat, start, end, { includeHidden, allowEmpty: true }), sources)
        && sources.every(source => sourceAnchors?.[source.id] == null
            || messageAnchor(chat[source.id]) === sourceAnchors[source.id]);
}

function runCountsForCoverage(run) {
    return !run.validationIssues?.length && !run.suggestions?.some(item => item.status === 'pending' && item.keywordIssue);
}

export function hasCurrentScene(chat, sources, runs) {
    const first = sources[0].id;
    const last = sources.at(-1).id;
    return runs.some(run => {
        if (run.start > first || run.end < last || !runCountsForCoverage(run) || !sceneSourcesAreCurrent(chat, run)) return false;
        const ids = new Set(run.sources.map(source => source.id));
        return sources.every(source => ids.has(source.id));
    });
}

export function nextRangeForAnalysis(chat, runs, includeHidden) {
    const sources = selectSources(chat, 0, chat.length - 1, { includeHidden });
    const coverage = rangeCoverage(chat, sources, runs);
    const [gap] = unprocessedRanges(sources, new Set(coverage.ids));
    const gapStart = gap?.[0].id;
    const gapEnd = gap?.at(-1).id;

    // A replacement reply can need the same context as the original pending findings.
    for (const run of [...runs].reverse()) {
        const end = Math.min(run.end, chat.length - 1);
        if (run.start > end || (gap && (run.start > gapStart || end < gapStart))
            || !run.suggestions?.some(item => item.status === 'pending') || sceneSourcesAreCurrent(chat, run)) continue;
        const scene = selectSources(chat, run.start, end, { includeHidden, allowEmpty: true });
        if (scene.length && !hasCurrentScene(chat, scene, runs)) {
            return { start: run.start, end, refresh: true };
        }
    }
    return gap ? { start: gapStart, end: gapEnd, refresh: false } : null;
}

function sourceVersion(source) {
    // A JSON array has an unambiguous end. Keep the long message out of JSON escaping.
    return JSON.stringify([source.name, source.author, source.swipe, source.hidden]) + source.text;
}

function indexUnique(index, key, id) {
    index.set(key, index.has(key) ? null : id);
}

export function rangeCoverage(chat, sources, runs) {
    const covered = new Set();
    const changed = new Set();
    const versions = new Map();
    const anchoredVersions = new Map();
    const anchors = new Map();
    const selectedIds = new Set(sources.map(source => source.id));
    for (const source of sources.length ? selectSources(chat, 0, chat.length - 1, { includeHidden: true }) : []) {
        const version = sourceVersion(source);
        const anchor = messageAnchor(chat[source.id]);
        indexUnique(versions, version, source.id);
        if (anchor === null) continue;
        indexUnique(anchoredVersions, JSON.stringify([anchor]) + version, source.id);
        indexUnique(anchors, JSON.stringify([anchor, source.author]), source.id);
    }
    for (const run of runs) {
        if (!runCountsForCoverage(run)) continue;
        const legacyVersions = new Map();
        let originalSceneMatches;
        for (const old of run.sources) {
            if (run.sourceAnchors?.[old.id] == null) indexUnique(legacyVersions, sourceVersion(old), old.id);
        }
        for (const old of run.sources) {
            const anchor = run.sourceAnchors?.[old.id] ?? null;
            const version = sourceVersion(old);
            // Legacy runs lack a stable ID. A match at a different index could be a new identical message.
            let id = anchor === null ? versions.get(version) : anchoredVersions.get(JSON.stringify([anchor]) + version);
            if (anchor === null && id != null && id !== old.id) id = undefined;
            if (id === null || (id !== undefined && anchor === null && legacyVersions.get(version) === null)) {
                // Identical messages without distinct timestamps can only be credited at their original positions.
                if (originalSceneMatches === undefined) {
                    try { originalSceneMatches = sceneSourcesAreCurrent(chat, run); }
                    catch { originalSceneMatches = false; }
                }
                id = originalSceneMatches ? old.id : null;
            }
            if (id != null) {
                if (selectedIds.has(id)) covered.add(id);
                continue;
            }
            const changedId = anchor === null ? old.id : anchors.get(JSON.stringify([anchor, old.author]));
            if (selectedIds.has(changedId)) changed.add(changedId);
        }
    }
    const changedIds = [...changed].filter(id => !covered.has(id));
    return { covered: covered.size, ids: [...covered], changedIds, total: sources.length,
        status: covered.size === sources.length ? 'done' : covered.size ? 'partial' : changedIds.length ? 'changed' : 'new' };
}

export function unprocessedRanges(sources, covered) {
    const ranges = [];
    let range;
    for (const source of sources) {
        if (covered.has(source.id)) {
            range = undefined;
        } else {
            if (!range) {
                range = [];
                ranges.push(range);
            }
            range.push(source);
        }
    }
    return ranges;
}

// Explicit completion status prevents a bare empty list from marking coverage.
export function analysisStatus(result) {
    if (!result || !Array.isArray(result.suggestions)) throw new Error('Некорректный ответ анализа.');
    if (result.status === 'unable_to_analyze') throw new Error('Модель не смогла выполнить анализ. Сцена не отмечена обработанной.');
    if (result.status === 'no_changes' && !result.suggestions.length && typeof result.reason === 'string' && result.reason.trim()) return 'no_changes';
    // Older custom prompts may still return useful non-empty proposals.
    if (result.suggestions.length && (result.status === 'updated' || result.status === undefined)) return 'updated';
    throw new Error('Неполный или противоречивый ответ: нужен status updated с находками либо no_changes с reason и пустым списком. Сцена не отмечена обработанной.');
}

export function parseResult(text) {
    if (typeof text !== 'string' || text.length > 500000) throw new Error('Ответ пуст или слишком велик.');
    const clean = normalizeJsonSyntax(text).trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, '$1');
    try { return JSON.parse(clean); } catch { throw new Error('Модель вернула невалидный JSON. Попробуйте повторить анализ.'); }
}

export function canRestore(current, applied) {
    // Compare the full record: manual keyword/activation edits matter too.
    return canonical(current) === canonical(applied);
}

function canonical(value) {
    if (Array.isArray(value)) return JSON.stringify(value.map(item => JSON.parse(canonical(item))));
    if (value && typeof value === 'object') {
        return JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key => [key, JSON.parse(canonical(value[key]))])));
    }
    return JSON.stringify(value ?? null);
}
