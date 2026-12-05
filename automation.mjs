import { canRestore, rangeCoverage, replyGenerationKey, selectSources, unprocessedRanges } from './core.mjs';
import { AnalysisSourcesChanged } from './controller.mjs';

export class CanonAutomation {
    constructor(controller, host) { this.controller = controller; this.host = host; this.running = false; this.blocked = false; this.status = 'Выключено'; this.activity = null; }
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
    async tick() {
        const config = this.host.settings();
        if (!config.autoEnabled || this.running || this.controller.busy || this.host.isGenerating() || this.blocked) return;
        this.running = true;
        let context, run, saved = 0;
        try {
            context = this.host.capture();
            if (!context.chat.length) return;
            const state = await this.controller.state(context);
            const failedReplyKeys = await this.host.failedReplyKeys?.(context.identity);
            const sources = selectSources(context.chat, 0, context.chat.length - 1, { allowEmpty: true });
            const unavailable = new Set(rangeCoverage(context.chat, sources, state.runs).ids);
            for (const { id } of sources) {
                const message = context.chat[id];
                if (this.host.isFailedReply?.(message) || failedReplyKeys?.has(replyGenerationKey(message))) unavailable.add(id);
            }
            const gaps = unprocessedRanges(sources, unavailable);
            if (!gaps.length) return;
            let batch;
            let largestGap = 0;
            for (const gap of gaps) {
                largestGap = Math.max(largestGap, gap.length);
                const reached = config.autoTrigger === 'tokens'
                    ? await this.host.countTokens(gap.map(item => item.text).join('\n')) >= config.autoTokens
                    : gap.length >= config.autoMessages;
                if (reached) { batch = gap; break; }
            }
            this.controller.assertContext(context);
            if (this.host.isGenerating()) return;
            if (!batch) { this.status = `Ожидание порога · ${largestGap} сообщ.`; return; }
            const current = this.host.capture();
            const start = batch[0].id, end = batch.at(-1).id;
            if (end >= current.chat.length || !canRestore(batch, selectSources(current.chat, start, end, { allowEmpty: true }))) return;
            ({ run } = await this.controller.analyze({
                start, end, includeHidden: false, config, key: this.host.getKey(),
                onAutomaticRange: (start, end) => {
                    if (this.host.isChatGenerating?.()) throw new AnalysisSourcesChanged();
                    this.status = 'Анализ сцены…';
                    this.activity = { start, end, stage: this.status };
                    this.host.onUpdate?.();
                    this.notify({ type: 'started', start, end });
                },
            }));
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
