import { canRestore, rangeCoverage, replyGenerationKey, selectSources, unprocessedRanges } from './core.mjs';
import { AnalysisSourcesChanged } from './controller.mjs';

export class CanonAutomation {
    constructor(controller, host) { this.controller = controller; this.host = host; this.running = false; this.blocked = false; this.status = 'Ожидание ответа'; this.activity = null; }
    resume() { this.blocked = false; }
    notify(event) {
        // Notifications must never change the outcome of analysis or saving.
        try { this.host.notify?.(event); } catch { /* Toast UI is best effort. */ }
    }
    async summary(context, run, saved) {
        if (!run) return { found: 0, saved, pending: 0, uncertain: 0 };
        try {
            const state = await this.controller.state(context);
            const current = state.runs.find(item => item.id === run.id) ?? run;
            const uncertain = new Set(state.history.filter(item => item.runId === run.id && item.status === 'prepared').map(item => item.suggestionId));
            return { found: current.suggestions.length,
                saved: current.suggestions.filter(item => item.status === 'applied').length,
                pending: current.suggestions.filter(item => item.status === 'pending' && !uncertain.has(item.id)).length,
                uncertain: uncertain.size };
        } catch { return { found: run.suggestions.length, saved, unverified: true }; }
    }
    async nextBatch(context, state, config) {
        if (!context.chat.length) return { largestGap: 0 };
        const failedReplyKeys = await this.host.failedReplyKeys?.(context.identity);
        const sources = selectSources(context.chat, 0, context.chat.length - 1, { allowEmpty: true });
        const unavailable = new Set(rangeCoverage(context.chat, sources, state.runs).ids);
        const eligible = sources.filter(({ id }) => {
            const message = context.chat[id];
            const failed = this.host.isFailedReply?.(message) || failedReplyKeys?.has(replyGenerationKey(message));
            if (failed) unavailable.add(id);
            return !failed;
        });
        if (config.autoBuffer > 0) {
            for (const { id } of eligible.slice(-config.autoBuffer)) unavailable.add(id);
        }
        let largestGap = 0;
        for (const gap of unprocessedRanges(sources, unavailable)) {
            largestGap = Math.max(largestGap, gap.length);
            const reached = config.autoTrigger === 'tokens'
                ? await this.host.countTokens(gap.map(item => item.text).join('\n')) >= config.autoTokens
                : gap.length >= config.autoMessages;
            if (reached) return { batch: gap, largestGap };
        }
        return { largestGap };
    }

    batchIsCurrent(context, batch) {
        const current = this.controller.assertContext(context);
        const start = batch[0].id, end = batch.at(-1).id;
        return end < current.chat.length && canRestore(batch, selectSources(current.chat, start, end, { allowEmpty: true }));
    }

    async preview(context, state) {
        const config = this.host.settings();
        if (!config.autoEnabled) return { status: 'Автоанализ выключен.' };
        if (this.blocked) return { status: this.status };
        if (this.running || this.controller.busy) return { status: 'Диапазон обновится после текущей операции.' };
        const { batch, largestGap } = await this.nextBatch(context, state, config);
        if (!batch) return { status: largestGap ? `Ожидание порога · ${largestGap} сообщ.` : 'Пока нет сообщений для автоанализа.' };
        const checkSources = () => {
            if (!this.batchIsCurrent(context, batch)) throw new AnalysisSourcesChanged();
        };
        checkSources();
        const { length, inputTokens, budget } = await this.controller.prepareAnalysis(context, batch, config, { fit: true, checkSources });
        if (inputTokens > budget) return { status: 'Сообщения и ответ не помещаются в бюджет контекста.' };
        return { sources: batch.slice(0, length) };
    }

    async tick(renewLease) {
        const config = this.host.settings();
        if (!config.autoEnabled || this.blocked) return;
        if (this.running || this.controller.busy || this.host.isGenerating()) return false;
        this.running = true;
        let context, run, saved = 0;
        try {
            context = this.host.capture();
            if (!context.chat.length) return;
            const state = await this.controller.state(context);
            const { batch, largestGap } = await this.nextBatch(context, state, config);
            if (this.host.capture().identity !== context.identity) return;
            this.controller.assertContext(context);
            if (this.host.isGenerating() || this.controller.busy) return false;
            if (!batch) { this.status = `Ожидание порога · ${largestGap} сообщ.`; return; }
            const start = batch[0].id, end = batch.at(-1).id;
            if (!this.batchIsCurrent(context, batch)) return;
            const result = await this.controller.analyze({
                start, end, includeHidden: false, config, key: this.host.getKey(),
                onAutomaticRange: async (start, end) => {
                    if (renewLease && !await renewLease()) return false;
                    if (this.host.isChatGenerating?.()) return false;
                    this.status = 'Анализ сцены…';
                    this.activity = { start, end, stage: this.status };
                    this.host.onUpdate?.();
                    this.notify({ type: 'started', start, end });
                },
            });
            if (result.deferred) return false;
            ({ run } = result);
            if (!run) { this.notify({ type: 'skipped' }); return; }
            if (config.autoSave) {
                this.activity.stage = 'Сохранение записей…'; this.host.onUpdate?.();
                for (const suggestion of run.suggestions) {
                    if (suggestion.evidenceIssue || suggestion.conflict || suggestion.modelAuthored || suggestion.requiresCategoryApproval || suggestion.keywordIssue) continue;
                    if (!this.host.settings().autoEnabled || !this.host.settings().autoSave) break;
                    if (this.host.capture().identity !== context.identity) break;
                    await this.controller.apply(run.id, suggestion.id, { automatic: true });
                    saved++;
                }
            }
            const invalid = (run.validationIssues?.length ?? 0) + run.suggestions.filter(item => item.keywordIssue).length;
            this.blocked = Boolean(invalid);
            this.status = invalid ? `Пауза · ошибок проверки: ${invalid}. Проверьте находки и сбросьте ошибку автоматизации.` : `Готово · ${run.suggestions.length} находок`;
            this.notify({ type: 'completed', ...await this.summary(context, run, saved), ...(invalid ? { invalid } : {}) });
        } catch (error) {
            if (error instanceof AnalysisSourcesChanged) {
                this.status = 'Сообщения изменились · ждём актуальный участок';
                this.host.onSourcesChanged?.();
                return;
            }
            this.blocked = true;
            const message = error instanceof Error ? error.message : 'Не удалось выполнить автоматизацию.';
            this.status = `Остановлено: ${message}`;
            this.notify({ type: 'failed', error: message, ...await this.summary(context, run, saved) });
        } finally { this.running = false; this.activity = null; this.host.onUpdate?.(); }
    }
}
