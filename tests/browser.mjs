/** Isolated browser fixture: runs the real extension entrypoint and UI;
 * all upstream ST modules and APIs are simulated. No user chat/book is accessed.
 * Uses an existing Playwright installation; does not add a runtime dependency.
 */
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const { firefox } = await import(process.env.PERSONA_CANON_PLAYWRIGHT_MODULE || 'playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
const memoryBoundaryCss = await readFile(join(root, '../SillyTavern-MemoryBooks/style.css'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '.mes.stmb_memory_boundary_target {padding-top: 30px;}'
        + '.stmb_memory_boundary_divider {position: absolute; top: 8px; left: 12px; right: 12px; font-size: 12px; line-height: 1;}';
});
const hasOverflow = node => [node, ...node.querySelectorAll('.pc-body,.pc-panel,.pc-settings-screen')]
    .some(surface => surface.getClientRects().length && surface.scrollWidth > surface.clientWidth + 1);
const bookNames = new Set(['Канон']);
let book = { entries: {} }, bookExists = true, readDelay = 0, writes = 0, customCalls = 0;
let readsBeforeConcurrentEdit = 0;
let beforeNextBookWrite;
const answer = { suggestions: [{ target: null, category: 'skills', title: 'Навыки',
    content: 'Умеет зашивать раны.', keywords: ['/раны/iu', '/wounds/iu'], reason: 'Прямое утверждение. <img src=x onerror=alert(1)>', conflict: false,
    evidence: [{ messageId: 0, quote: 'Мать научила меня зашивать раны.' }] }] };
const modules = {
    '/scripts/tokenizers.js': 'export const guesstimate = text => Math.ceil(new TextEncoder().encode(text).length / 3.35);',
    '/scripts/kai-settings.js': 'export const kai_settings = {};',
    '/scripts/extensions.js': 'export const getContext = () => window.fixture.ctx;',
    '/script.js': 'export const eventSource=window.fixture.events; export const event_types=window.fixture.types; export const isGenerating=()=>Boolean(window.fixture.generating); export let streamingProcessor=null; window.fixture.setStreamingProcessor=value=>{streamingProcessor=value;}; export const saveSettingsDebounced=()=>localStorage.setItem("fixtureSettings",JSON.stringify(window.fixture.ctx.extensionSettings));',
    '/scripts/personas.js': 'export let user_avatar="aya.png"; export const getOrCreatePersonaDescriptor=()=>window.fixture.power.persona_descriptions[user_avatar]; export function setPersonaDescription(){}',
    '/scripts/power-user.js': 'export const power_user=window.fixture.power;',
    '/scripts/user.js': 'export const getCurrentUserHandle=()=>"fixture-account";',
    '/scripts/openai.js': 'export const getChatCompletionModel=()=>"fixture-current";',
    '/scripts/textgen-settings.js': 'export const getTextGenModel=()=>"fixture-text-current"; export const getTextGenServer=()=>"fixture-server";',
    '/scripts/utils.js': 'export const getStringHash=value=>Array.from(value).reduce((hash,char)=>((hash*31)+char.codePointAt(0))>>>0,0);',
    '/scripts/extensions/shared.js': 'export class ConnectionManagerRequestService { static getSupportedProfiles(){return window.fixture.profiles} static getProfile(id){return window.fixture.profiles.find(profile=>profile.id===id);} static validateProfile(profile){return {selected:profile.api || "textgenerationwebui"};} static constructPrompt(messages,id){return id==="text"?JSON.stringify(messages):messages} static async sendRequest(id,prompt,max,options){ if(id==="text"&&typeof prompt!=="string")throw Error("bad text prompt"); window.fixture.profileCalls++; window.fixture.lastProfilePrompt=prompt; const choice={message:{content:JSON.stringify(window.fixture.answer)},...window.fixture.profileChoice}; return options.extractData ? {content:choice.message.content} : {choices:[choice]}; }}',
    '/scripts/world-info.js': 'export const world_names=["Канон"]; export const worldInfoCache=new Map(); export const updateWorldInfoList=async()=>{}; export const reloadEditor=()=>{}; export function createWorldInfoEntry(name,data){const uid=Math.max(-1,...Object.keys(data.entries).map(Number))+1; return data.entries[uid]={uid,key:[],keysecondary:[],content:"",comment:"",constant:false,disable:false,order:100,position:0,probability:100};}',
};
const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>
body{margin:0;background:#181a1d;color:#eeeae2;font:16px/1.5 "Segoe UI",sans-serif;--SmartThemeBlurTintColor:#202225;--SmartThemeBodyColor:#eeeae2;--SmartThemeBorderColor:#484a4b;--SmartThemeQuoteColor:#d4b17c;}button{font:inherit}.pc-fixture-hidden{display:none}
</style><link rel="stylesheet" href="/scripts/extensions/third-party/BB-Persona-Weaver/style.css"></head><body><div id="extensions_settings2"></div><div id="extensionsMenu"></div><button id="extensionsMenuButton">Меню</button><div id="chat"><div class="mes" mesid="0">Мать научила меня зашивать раны.</div></div><script>
const listeners=new Map();
window.fixture={calls:0,profileCalls:0,answer:${JSON.stringify(answer)},profiles:[{id:'text',name:'Текстовый профиль',model:'fixture-text'}],
types:{CHAT_CHANGED:'chat_changed',PERSONA_CHANGED:'persona_changed',APP_READY:'ready',GENERATION_STOPPED:'stopped',WORLDINFO_UPDATED:'world_updated',MESSAGE_RECEIVED:'message_received',CHARACTER_MESSAGE_RENDERED:'character_message_rendered',GENERATION_STARTED:'generation_started',GENERATION_ENDED:'generation_ended',GROUP_WRAPPER_FINISHED:'group_wrapper_finished',MESSAGE_SWIPED:'message_swiped',MESSAGE_DELETED:'message_deleted',MORE_MESSAGES_LOADED:'more_messages_loaded'},
events:{on(type,fn){if(!listeners.has(type))listeners.set(type,[]);listeners.get(type).push(fn)},makeFirst(type,fn){if(!listeners.has(type))listeners.set(type,[]);listeners.get(type).unshift(fn)},async emit(type,...args){for(const fn of listeners.get(type)||[])await fn(...args)},removeListener(){}},
power:{persona_description_lorebook:'Канон',persona_description:'Краткое ядро.',reasoning:{},persona_descriptions:{'aya.png':{lorebook:'Канон'}}},
ctx:{chat:[{mes:'Мать научила меня зашивать раны.',is_user:true,name:'Ая'},{mes:'Она взяла иглу.',name:'Рассказчик',swipe_id:0}],chatMetadata:{integrity:'fixture-a'},characters:[{avatar:'npc.png'}],characterId:0,groupId:null,name1:'Ая',mainApi:'openai',onlineStatus:'connected',maxContext:32000,
extensionSettings:JSON.parse(localStorage.getItem('fixtureSettings')||'{}'),getCurrentChatId:()=> 'Дорога на север', getRequestHeaders:()=>({'Content-Type':'application/json'}),getTokenCountAsync:async()=>550,extractMessageFromData:data=>data.choices[0].message.content,
async generateRawData(params){window.fixture.lastPrompt=params.prompt;window.fixture.calls++;return {choices:[{message:{content:JSON.stringify(window.fixture.answer)}}]};}}};
const startupChat=JSON.parse(sessionStorage.getItem('fixtureStartupChat')||'null');
if(startupChat){Object.assign(fixture.ctx,startupChat);fixture.answer={status:'no_changes',reason:'No new facts.',suggestions:[]};}
fixture.receiveReply=async(id,type)=>{await fixture.events.emit(fixture.types.MESSAGE_RECEIVED,id,type);await fixture.events.emit(fixture.types.CHARACTER_MESSAGE_RENDERED,id,type);};
fixture.ctx.powerUserSettings=fixture.power;window.jQuery=fn=>fn();
fixture.notices=[];window.toastr=Object.fromEntries(['info','success','error'].map(level=>[level,(message,title,options)=>fixture.notices.push({level,message,title,options})]));
</script><script type="module" src="/scripts/extensions/third-party/BB-Persona-Weaver/index.js"></script></body></html>`;

const server = createServer(async (req, res) => {
    try {
        const url = new URL(req.url, 'http://localhost');
        const path = url.pathname;
        let type = 'application/javascript', content;
        if (path === '/') { type = 'text/html'; content = html; }
        else if (modules[path]) content = modules[path];
        else if (path.startsWith('/scripts/extensions/third-party/BB-Persona-Weaver/') && /^[\w.-]+$/.test(path.split('/').at(-1))) {
            const file = path.split('/').at(-1); type = file.endsWith('.css') ? 'text/css' : 'application/javascript';
            content = await readFile(join(root, file));
        } else if (path === '/memory-books.css') {
            type = 'text/css'; content = memoryBoundaryCss;
        } else if (path === '/api/worldinfo/list') {
            type = 'application/json'; content = JSON.stringify(bookExists ? [...bookNames].map(file_id => ({file_id})) : []);
        } else if (path === '/api/worldinfo/get' || path === '/api/worldinfo/edit') {
            let text = ''; for await (const chunk of req) text += chunk;
            const data = JSON.parse(text);
            assert.ok(data.name === 'Канон' || data.name.startsWith('Persona Weaver '));
            type = 'application/json';
            if (path.endsWith('/edit')) {
                assert.deepEqual(Object.keys(data).sort(), ['data', 'name'], 'Stock SillyTavern expects an ordinary edit');
                const beforeWrite = beforeNextBookWrite;
                beforeNextBookWrite = null;
                await beforeWrite?.();
                bookNames.add(data.name); book = data.data; writes++; content = '{"ok":true}';
            } else {
                if (readDelay) await new Promise(resolve => setTimeout(resolve, readDelay));
                if (readsBeforeConcurrentEdit && --readsBeforeConcurrentEdit === 0) {
                    book = { ...book, extensions: { editFromAnotherClient: true } };
                }
                content = JSON.stringify(book);
            }
        } else { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'Content-Type': type }); res.end(content);
    } catch { res.writeHead(500).end(); }
});
await new Promise(resolve => server.listen(0, process.env.PERSONA_CANON_HTTP_IP ? '0.0.0.0' : '127.0.0.1', resolve));
const browser = await firefox.launch({ headless: true, ...(process.env.PERSONA_CANON_FIREFOX ? { executablePath: process.env.PERSONA_CANON_FIREFOX } : {}) });
const fixtureUrl = `http://127.0.0.1:${server.address().port}`;
const waitForAuto = page => page.waitForFunction(() => fixture.notices.some(notice => notice.title.includes('Автоанализ завершён')));
const setupAuto = page => page.evaluate(() => {
    fixture.ctx.extensionSettings['Persona-Canon'] = { autoEnabled: true, autoMessages: 1 };
    fixture.answer = { status: 'no_changes', reason: 'No new facts.', suggestions: [] };
});
const finishReply = page => page.evaluate(async () => {
    const { events, types, ctx } = fixture;
    await events.emit(types.GENERATION_STARTED, 'normal', {}, false);
    fixture.generating = true;
    const reply = { mes: 'New successful reply' };
    ctx.chat.push(reply);
    await fixture.receiveReply(ctx.chat.length - 1, 'normal');
    Object.assign(reply, { swipe_id: 0, swipes: [reply.mes] });
    fixture.generating = false;
    await events.emit(types.GENERATION_ENDED, ctx.chat.length);
});
export { browser, server };
export function setBook(value) { book = value; }

if (!new URL(import.meta.url).searchParams.has('fixture')) try {
    // Isolate both conditional and legacy protocols. A late external edit must survive.
    const guarded = await browser.newPage();
    guarded.setDefaultTimeout(5000);
    let revision = 'a'.repeat(64), external = { entries: {} }, reads = 0, edits = 0;
    const guardedBooks = [{ file_id: 'Канон' }];
    await guarded.route('**/api/worldinfo/*', async route => {
        const request = route.request();
        if (request.url().endsWith('/list')) return route.fulfill({ json: guardedBooks, headers: { 'X-World-Info-Conditional-Edit': '1' } });
        if (request.url().endsWith('/get')) {
            if (++reads === 4) await guarded.evaluate(() => { fixture.ctx.chat[0].mes = 'Изменено'; });
            return route.fulfill({ json: external, headers: { 'X-World-Info-Revision': revision } });
        }
        const payload = request.postDataJSON();
        edits++;
        if (edits === 1) {
            external.entries[55] = { uid: 55, content: 'Другая запись' };
            revision = 'b'.repeat(64);
        }
        if (payload.expectedRevision !== (payload.name === 'Канон' ? revision : null)) return route.fulfill({ status: 409, json: {} });
        external = payload.data;
        if (payload.name !== 'Канон') guardedBooks.push({ file_id: payload.name });
        return route.fulfill({ json: { ok: true } });
    });
    await guarded.goto(fixtureUrl);
    const guardedButton = name => guarded.getByRole('button', { name, exact: true }).click();
    await guardedButton('Persona Weaver');
    await guardedButton('Анализировать');
    await guardedButton('Принять и сохранить');
    await guarded.getByText('Источники изменились.', { exact: false }).waitFor();
    assert.equal(edits, 0);
    await guarded.evaluate(() => { fixture.ctx.chat[0].mes = 'Мать научила меня зашивать раны.'; });
    await guarded.getByRole('tab', { name: 'История' }).click();
    const retryWrite = () => guardedButton('Проверить / повторить незавершённую запись');
    await retryWrite();
    await guarded.getByText('Лорбук изменился перед записью.', { exact: false }).waitFor();
    assert.deepEqual(Object.keys(external.entries), ['55']);
    await retryWrite();
    await guarded.getByText('Состояние операции проверено.', { exact: true }).waitFor();
    assert.deepEqual(Object.keys(external.entries), ['0', '55']);
    assert.equal(edits, 2);
    await guardedButton('Настройки');
    await guarded.getByText('Лорбук персоны', { exact: true }).first().click();
    await guarded.getByText('Создать лорбук', { exact: true }).click();
    await guardedButton('Создать и привязать');
    await guarded.getByText('Лорбук создан и привязан к персоне.', { exact: true }).waitFor();
    assert.equal(edits, 3);
    await guarded.close();

    const privacy = await browser.newPage();
    privacy.setDefaultTimeout(5000);
    await privacy.goto(fixtureUrl);
    await privacy.evaluate(() => {
        fixture.ctx.extensionSettings['Persona-Canon'] = { mode: 'custom', url: 'https://a.invalid/v1',
            customApiKey: 'fixture-only', model: 'old', autoEnabled: 'false', autoSave: 'false', autoMessages: 1 };
        fixture.hostCounts = 0;
        fixture.ctx.getTokenCountAsync = async () => { fixture.hostCounts++; return 100; };
        const upstream = window.fetch;
        window.fetch = async (url, options) => {
            if (url.startsWith('/')) return upstream(url, options);
            fixture.destination = [url, Boolean(options.headers.Authorization)];
            return Response.json(url.endsWith('/models') ? { data: [] } : { choices: [{ message: { content: JSON.stringify(fixture.answer) } }] });
        };
    });
    const privacyButton = name => privacy.getByRole('button', { name, exact: true }).click();
    await privacyButton('Persona Weaver');
    await privacyButton('Настройки');
    await privacy.getByText('Автосоздание записей', { exact: true }).click();
    assert.equal(await privacy.getByLabel('Автоматический анализ', { exact: true }).isChecked(), false);
    assert.equal(await privacy.getByLabel('Автоматически сохранять проверенные находки').isChecked(), false);
    const endpoint = privacy.getByLabel('URL API', { exact: true });
    await endpoint.fill('https://b.invalid/v1');
    await endpoint.press('Tab');
    await privacyButton('Загрузить модели');
    await privacy.waitForFunction(() => fixture.destination);
    assert.deepEqual(await privacy.evaluate(() => fixture.destination), ['https://b.invalid/v1/models', false]);
    await endpoint.fill('https://a.invalid/v1/');
    await endpoint.press('Tab');
    assert.equal(await privacy.getByLabel('API-ключ', { exact: true }).inputValue(), 'fixture-only');
    await privacy.getByLabel('Модель', { exact: true }).fill('new');
    await privacy.keyboard.press('Tab');
    await privacyButton('Готово');
    await privacy.getByText('Скрытые сообщения', { exact: true }).click();
    await privacyButton('Анализировать');
    await privacy.locator('.pc-item').first().waitFor();
    assert.equal(await privacy.evaluate(() => fixture.hostCounts), 0);
    await privacyButton('Настройки');
    await privacy.getByText('Дополнительно', { exact: true }).click();
    await privacy.getByLabel('Разрешить токенизатор ST', { exact: false }).check();
    await privacyButton('Готово');
    await privacyButton('Повторить');
    await privacy.waitForFunction(() => fixture.hostCounts === 1);
    await privacyButton('Закрыть');
    await privacy.evaluate(async () => {
        fixture.ctx.chatMetadata.integrity = 'next';
        document.body.style.setProperty('--SmartThemeBodyColor', '#222');
        document.body.style.setProperty('--SmartThemeBlurTintColor', '#fff');
        await fixture.events.emit('chat_changed');
    });
    await privacyButton('Persona Weaver');
    assert.equal(await privacy.getByLabel('Скрытые сообщения').isChecked(), false);
    assert.equal(await privacy.locator('dialog').evaluate(node => getComputedStyle(node).color), 'rgb(225, 228, 235)');
    await privacy.getByRole('tab', { name: 'Сцены' }).click();
    await privacy.waitForFunction(() => document.activeElement.id === 'pc-tab-runs');
    await privacy.keyboard.press('ArrowRight');
    await privacy.waitForFunction(() => document.activeElement.id === 'pc-tab-history');
    if (process.env.PERSONA_CANON_SCREENSHOTS) await privacy.locator('dialog').screenshot({ path: join(process.env.PERSONA_CANON_SCREENSHOTS, 'fixed-light.png') });
    await privacy.close();

    const draftContext = await browser.newContext();
    const author = await draftContext.newPage(), reviewer = await draftContext.newPage();
    for (const tab of [author, reviewer]) {
        tab.setDefaultTimeout(5000);
        await tab.goto(fixtureUrl);
        await tab.locator('#persona-canon-menu').click();
        if (tab === author) await tab.getByRole('button', { name: 'Анализировать', exact: true }).click();
        await tab.locator('.pc-item').first().click();
    }
    await author.locator('.pc-diff textarea').fill('Локальный черновик');
    await reviewer.getByRole('button', { name: 'Отклонить', exact: true }).click();
    await author.getByText('Предложение больше не ожидает решения.', { exact: true }).waitFor();
    author.once('dialog', dialog => dialog.dismiss());
    await author.keyboard.press('Escape');
    assert.equal(await author.locator('.pc-diff textarea').inputValue(), 'Локальный черновик');
    author.once('dialog', dialog => dialog.accept());
    await author.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await author.locator('dialog').waitFor({ state: 'detached' });
    await draftContext.close();

    const parsedReply = await browser.newPage();
    await parsedReply.goto(fixtureUrl);
    await setupAuto(parsedReply);
    await parsedReply.evaluate(async () => {
        const { events, types, ctx } = fixture;
        Object.assign(ctx.extensionSettings['Persona-Canon'], { mode: 'profile', profileId: 'text', autoMessages: 10 });
        ctx.chat = [{ mes: 'Greeting' }];
        await fixture.receiveReply(0, 'first_message');
        events.on(types.MESSAGE_RECEIVED, id => {
            // SillyTavern registers its reasoning parser as a MESSAGE_RECEIVED listener.
            ctx.chat[id].mes = ctx.chat[id].mes.replace(/^<think>[\s\S]*?<\/think>\s*/, '');
        });
        fixture.addUser = () => ctx.chat.push({ mes: `User turn ${ctx.chat.length}`, is_user: true });
        fixture.addModel = async () => {
            const id = ctx.chat.length;
            await events.emit(types.GENERATION_STARTED, 'normal', {}, false);
            fixture.generating = true;
            const reply = { mes: `<think>Hidden provider notes</think> Final model reply ${id}` };
            ctx.chat.push(reply);
            await fixture.receiveReply(id, 'normal');
            Object.assign(reply, { swipe_id: 0, swipes: [reply.mes] });
            fixture.generating = false;
            await events.emit(types.GENERATION_ENDED, ctx.chat.length);
        };
        for (let turn = 0; turn < 4; turn++) {
            fixture.addUser();
            await fixture.addModel();
        }
    });
    await parsedReply.waitForTimeout(1200);
    assert.equal(await parsedReply.evaluate(() => fixture.profileCalls), 0);
    await parsedReply.evaluate(() => fixture.addUser());
    await parsedReply.waitForTimeout(1200);
    assert.equal(await parsedReply.evaluate(() => fixture.profileCalls), 0, 'The tenth message is a user turn');
    await parsedReply.evaluate(() => fixture.addModel());
    await parsedReply.waitForFunction(() => fixture.profileCalls === 1, undefined, { timeout: 5000 });
    const parsedPrompt = await parsedReply.evaluate(() => fixture.lastProfilePrompt);
    assert.ok(parsedPrompt.includes('Final model reply 10'));
    assert.ok(!parsedPrompt.includes('Hidden provider notes'));
    await parsedReply.close();

    const previewPage = await browser.newPage({ viewport: { width: 320, height: 900 } });
    await previewPage.goto(fixtureUrl);
    await setupAuto(previewPage);
    await previewPage.evaluate(() => {
        const ctx = fixture.ctx;
        Object.assign(ctx.extensionSettings['Persona-Canon'], { autoMessages: 2, autoBuffer: 1, maxTokens: 256, budget: 1024 });
        ctx.chat = ['First included reply', 'Second included reply', 'Third reply', 'Fourth reply', 'Hidden reply', 'Manual last reply']
            .map((mes, id) => ({ mes, is_system: id === 4, send_date: id }));
        ctx.getTokenCountAsync = async prompt => 30 + 350 * JSON.parse(JSON.parse(prompt)[1].content).scene.length;
    });
    await previewPage.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await previewPage.getByText('Превью сканирования', { exact: true }).click();
    const rangePreview = previewPage.locator('.pc-range-preview');
    await rangePreview.getByRole('button', { name: 'Конец · №5', exact: true }).waitFor();
    await rangePreview.getByRole('button', { name: 'Конец · №1', exact: true }).waitFor();
    await rangePreview.getByText('Диапазон готов · запуск после следующего ответа.', { exact: true }).waitFor();
    assert.equal(await rangePreview.getByText('Second included reply', { exact: true }).count(), 1);
    assert.equal(await rangePreview.getByText('Manual last reply', { exact: true }).count(), 1);
    assert.equal(await previewPage.evaluate(() => fixture.calls), 0);
    assert.equal(await previewPage.locator('#persona-canon-dialog').evaluate(hasOverflow), false);
    await finishReply(previewPage);
    await rangePreview.getByText('В очереди · запустится после закрытия окна и завершения генерации.', { exact: true }).waitFor();
    await previewPage.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await waitForAuto(previewPage);
    const scanned = await previewPage.evaluate(() => JSON.parse(fixture.lastPrompt[1].content).scene.map(message => message.paragraphs[0].text));
    assert.deepEqual(scanned, ['First included reply', 'Second included reply']);
    await previewPage.close();

    for (const change of ['none', 'text', 'chat', 'shift', 'removed', 'shift-reload']) {
        const pending = await browser.newPage();
        await pending.goto(fixtureUrl);
        await setupAuto(pending);
        await pending.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
        await finishReply(pending);
        await pending.evaluate(async change => {
            const { chat, chatMetadata, extensionSettings } = fixture.ctx;
            const last = chat.at(-1);
            if (change.startsWith('shift') || change === 'removed') {
                if (change === 'removed') chat.pop();
                else chat.shift();
                await fixture.events.emit(fixture.types.MESSAGE_DELETED, chat.length);
            }
            if (change === 'text') last.mes += ' edited';
            const restoredMetadata = change === 'chat' ? { integrity: 'different-chat' } : chatMetadata;
            sessionStorage.setItem('fixtureStartupChat', JSON.stringify({ chat, chatMetadata: restoredMetadata }));
            localStorage.setItem('fixtureSettings', JSON.stringify(extensionSettings));
        }, change);
        if (change === 'shift' || change === 'removed') await pending.getByRole('button', { name: 'Закрыть', exact: true }).click();
        else await pending.reload();
        if (change === 'none' || change.startsWith('shift')) {
            await waitForAuto(pending);
            assert.equal(await pending.evaluate(() => fixture.calls), 1, 'Reload resumes the already queued successful reply');
            await pending.reload();
        }
        await pending.waitForTimeout(1200);
        assert.equal(await pending.evaluate(() => fixture.calls), 0, 'Reload never starts an edited, different-chat, or already-consumed reply');
        await pending.close();
    }

    const afterClose = await browser.newPage();
    await afterClose.goto(fixtureUrl);
    await setupAuto(afterClose);
    await afterClose.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await afterClose.getByRole('button', { name: 'Настройки', exact: true }).click();
    await afterClose.getByText('Автосоздание записей', { exact: true }).click();
    const bufferSetting = afterClose.getByLabel('Свежих сообщений оставлять в буфере', { exact: true });
    assert.equal(await bufferSetting.inputValue(), '0');
    await bufferSetting.fill('1');
    await bufferSetting.press('Tab');
    await finishReply(afterClose);
    await afterClose.waitForTimeout(1200);
    assert.equal(await afterClose.evaluate(() => fixture.calls), 0);
    await afterClose.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await waitForAuto(afterClose);
    assert.equal(await afterClose.evaluate(() => fixture.calls), 1, 'Closing Weaver rechecks the previous reply');
    assert.ok(!(await afterClose.evaluate(() => JSON.stringify(fixture.lastPrompt))).includes('New successful reply'));
    await afterClose.reload();
    await afterClose.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await afterClose.getByRole('button', { name: 'Настройки', exact: true }).click();
    assert.equal(await bufferSetting.inputValue(), '1', 'The buffer persists after reload');
    await afterClose.close();

    const afterStop = await browser.newPage();
    await afterStop.goto(fixtureUrl);
    await setupAuto(afterStop);
    await finishReply(afterStop);
    await afterStop.evaluate(async () => {
        const { events, types, ctx } = fixture;
        await events.emit(types.GENERATION_STARTED, 'normal', {}, false);
        fixture.generating = true;
        await events.emit(types.GENERATION_STOPPED);
        await events.emit(types.GENERATION_ENDED, ctx.chat.length);
    });
    await afterStop.waitForTimeout(1200);
    assert.equal(await afterStop.evaluate(() => fixture.calls), 0);
    await afterStop.evaluate(() => { fixture.generating = false; });
    await waitForAuto(afterStop);
    assert.equal(await afterStop.evaluate(() => fixture.calls), 1, 'Stopping a new generation keeps a previous completed reply eligible');
    await afterStop.close();

    const afterManual = await browser.newPage();
    await afterManual.goto(fixtureUrl);
    await setupAuto(afterManual);
    await afterManual.evaluate(() => {
        const request = fixture.ctx.generateRawData;
        fixture.ctx.generateRawData = async args => {
            if (!fixture.calls) await new Promise(resolve => { fixture.finishManual = resolve; });
            return request(args);
        };
    });
    await afterManual.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await afterManual.getByRole('button', { name: 'Анализировать', exact: true }).click();
    await afterManual.waitForFunction(() => Boolean(fixture.finishManual));
    await afterManual.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await finishReply(afterManual);
    await afterManual.waitForTimeout(1200);
    assert.equal(await afterManual.evaluate(() => fixture.calls), 0);
    await afterManual.evaluate(() => fixture.finishManual());
    await waitForAuto(afterManual);
    assert.equal(await afterManual.evaluate(() => fixture.calls), 2, 'Finishing manual analysis rechecks the waiting reply');
    await afterManual.close();

    for (const fallback of [false, true]) {
        const context = await browser.newContext();
        try {
            if (fallback) await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
            const tabs = await Promise.all([context.newPage(), context.newPage()]);
            await Promise.all(tabs.map(async tab => {
                await tab.goto(fixtureUrl);
                await setupAuto(tab);
                assert.equal(await tab.evaluate(() => Boolean(navigator.locks)), !fallback);
                await tab.evaluate(() => {
                    const request = fixture.ctx.generateRawData;
                    fixture.ctx.generateRawData = async args => {
                        await new Promise(resolve => setTimeout(resolve, 600));
                        return request(args);
                    };
                });
            }));
            await Promise.all(tabs.map(finishReply));
            await Promise.race(tabs.map(waitForAuto));
            const calls = await Promise.all(tabs.map(tab => tab.evaluate(() => fixture.calls)));
            assert.equal(calls[0] + calls[1], 1, 'Both tabs together must make only one request');
            const other = tabs[calls[0] === 0 ? 0 : 1];
            await finishReply(other);
            await waitForAuto(other);
            assert.equal(await other.evaluate(() => fixture.calls), 1, 'The other tab can scan new messages after release');
        } finally { await context.close(); }
    }

    const failedReply = await browser.newPage();
    await failedReply.goto(`http://127.0.0.1:${server.address().port}`);
    await failedReply.evaluate(async () => {
        fixture.ctx.extensionSettings['Persona-Canon'] = { autoEnabled: true, autoMessages: 10 };
        fixture.ctx.chat = Array.from({ length: 10 }, (_, id) => ({ mes: `Message ${id}` }));
        fixture.answer = { status: 'no_changes', reason: 'No new facts.', suggestions: [] };
        const { events, types } = fixture;
        await events.emit(types.GENERATION_STARTED, 'normal', {}, false);
        await events.emit(types.GENERATION_ENDED, fixture.ctx.chat.length);
        await fixture.receiveReply(10, 'normal');
        await events.emit(types.MESSAGE_DELETED, 10);
    });
    await failedReply.waitForTimeout(1200);
    assert.equal(await failedReply.evaluate(() => fixture.calls), 0, 'A proxy failure before reply #10 must not scan #0–9');
    await failedReply.evaluate(async () => {
        const { events, types } = fixture;
        await events.emit(types.GENERATION_STARTED, 'normal', {}, false);
        fixture.ctx.chat.push({ mes: 'Partial reply', send_date: '2026-12-04T05:30:01Z', gen_started: '2026-12-04T05:30:00Z' });
        fixture.setStreamingProcessor({ messageId: 10, isStopped: true });
        await events.emit(types.GENERATION_ENDED, fixture.ctx.chat.length);
        fixture.setStreamingProcessor(null);
        await fixture.receiveReply(10, 'normal');
    });
    await failedReply.waitForTimeout(1200);
    assert.equal(await failedReply.evaluate(() => fixture.calls), 0, 'A failed stream must not trigger a scan even when it published partial text');
    await failedReply.evaluate(async () => {
        const { events, types } = fixture;
        await events.emit(types.GENERATION_STARTED, 'normal', {}, false);
        const reply = { mes: 'A successful non-streaming reply' };
        fixture.ctx.chat.push(reply);
        fixture.generating = true;
        await fixture.receiveReply(11, 'normal');
        // The real saveReply initializes the first swipe after rendering.
        Object.assign(reply, { swipe_id: 0, swipes: [reply.mes] });
        fixture.generating = false;
        await events.emit(types.GENERATION_ENDED, fixture.ctx.chat.length);
    });
    await failedReply.waitForFunction(() => fixture.notices.some(notice => notice.title.includes('Автоанализ завершён')));
    assert.equal(await failedReply.evaluate(() => fixture.calls), 1);
    assert.equal(await failedReply.evaluate(() => JSON.stringify(fixture.lastPrompt).includes('Partial reply')), false);
    const savedChat = await failedReply.evaluate(() => fixture.ctx.chat);
    await failedReply.reload();
    await failedReply.evaluate(async chat => {
        const { events, types, ctx } = fixture;
        ctx.chat = [...chat, { mes: 'Successful reply after reload', swipe_id: 0 }];
        ctx.extensionSettings['Persona-Canon'] = { autoEnabled: true, autoMessages: 1 };
        fixture.answer = { status: 'no_changes', reason: 'No new facts.', suggestions: [] };
        await fixture.receiveReply(ctx.chat.length - 1, 'normal');
        await events.emit(types.GENERATION_ENDED, ctx.chat.length);
    }, savedChat);
    await failedReply.waitForFunction(() => fixture.notices.some(notice => notice.title.includes('Автоанализ завершён')));
    const promptAfterReload = await failedReply.evaluate(() => JSON.stringify(fixture.lastPrompt));
    assert.ok(promptAfterReload.includes('Successful reply after reload'));
    assert.ok(!promptAfterReload.includes('Partial reply'));
    await failedReply.close();

    const groupReply = await browser.newPage();
    await groupReply.goto(`http://127.0.0.1:${server.address().port}`);
    await groupReply.evaluate(async () => {
        const { events, types, ctx } = fixture;
        ctx.groupId = 'group';
        ctx.extensionSettings['Persona-Canon'] = { autoEnabled: true, autoMessages: 1 };
        fixture.answer = { status: 'no_changes', reason: 'No new facts.', suggestions: [] };
        fixture.generating = true;
        ctx.chat.push({ mes: 'Last group member reply', swipe_id: 0 });
        await events.emit(types.GENERATION_STARTED, 'normal', {}, false);
        await events.emit(types.GENERATION_ENDED, ctx.chat.length);
        await fixture.receiveReply(2, 'normal');
    });
    await groupReply.waitForTimeout(1200);
    assert.equal(await groupReply.evaluate(() => fixture.calls), 0);
    await groupReply.evaluate(async () => {
        fixture.generating = false;
        await fixture.events.emit(fixture.types.GROUP_WRAPPER_FINISHED);
    });
    await groupReply.waitForFunction(() => fixture.notices.some(notice => notice.title.includes('Автоанализ завершён')));
    assert.equal(await groupReply.evaluate(() => fixture.calls), 1);
    assert.equal(await groupReply.evaluate(() => JSON.stringify(fixture.lastPrompt).includes('Last group member reply')), true);
    await groupReply.close();

    for (const [finishReason, errorText] of [['length', 'Ответ обрезан'], ['content_filter', 'отказе или фильтрации']]) {
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${server.address().port}`);
        await page.evaluate(async finishReason => {
            const { events, types, ctx } = fixture;
            ctx.extensionSettings['Persona-Canon'] = { mode: 'profile', profileId: 'text', autoEnabled: true, autoMessages: 1 };
            fixture.answer = { status: 'no_changes', reason: 'Looks valid.', suggestions: [] };
            fixture.profileChoice = { finish_reason: finishReason };
            await fixture.receiveReply(1, 'normal');
            await events.emit(types.GENERATION_ENDED, ctx.chat.length);
        }, finishReason);
        await page.waitForFunction(text => fixture.notices.some(notice => notice.level === 'error' && notice.message.includes(text)), errorText);
        assert.equal(await page.evaluate(() => fixture.profileCalls), 1);
        assert.equal(await page.evaluate(() => fixture.notices.some(notice => notice.title.includes('Автоанализ завершён'))), false);
        await page.close();
    }

    const shared = await browser.newContext();
    try {
        const tabs = await Promise.all([shared.newPage(), shared.newPage()]);
        const testUrl = `http://127.0.0.1:${server.address().port}`;
        const journalKey = JSON.stringify(['fixture-account', JSON.stringify(['aya.png', 'character', 'npc.png', 'fixture-a'])]);
        for (const [index, tab] of tabs.entries()) {
            await tab.goto(testUrl);
            await tab.evaluate(() => { fixture.answer = { status: 'no_changes', reason: 'No new facts.', suggestions: [] }; });
            await tab.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
            const edge = tab.getByRole('spinbutton', { name: index === 0 ? 'До' : 'От', exact: true });
            await edge.fill(String(index));
            await edge.press('Tab');
            await tab.getByText('Не анализировался', { exact: true }).waitFor();
        }
        const stale = await tabs[1].evaluate(async key => {
            const { loadState } = await import('/scripts/extensions/third-party/BB-Persona-Weaver/storage.mjs');
            return loadState(key);
        }, journalKey);
        for (const tab of tabs) {
            await tab.getByRole('button', { name: 'Анализировать', exact: true }).click();
            await tab.getByText('Новых устойчивых деталей нет. Сцена отмечена проанализированной.', { exact: true }).waitFor();
        }
        const refused = await tabs[1].evaluate(async ({ key, state }) => {
            const { saveState } = await import('/scripts/extensions/third-party/BB-Persona-Weaver/storage.mjs');
            try { await saveState(key, state); }
            catch (error) { return error.message; }
            return '';
        }, { key: journalKey, state: stale });
        assert.match(refused, /Журнал изменился в другой вкладке/);
        const resultsIn = tab => tab.getByLabel('Результат анализа', { exact: true }).locator('option');
        await resultsIn(tabs[0]).nth(1).waitFor({ state: 'attached' });
        for (const tab of tabs) {
            await tab.reload();
            await tab.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
            await resultsIn(tab).nth(1).waitFor({ state: 'attached' });
            assert.equal(await resultsIn(tab).count(), 2);
            const starts = await tab.evaluate(async key => {
                const { loadState } = await import('/scripts/extensions/third-party/BB-Persona-Weaver/storage.mjs');
                return (await loadState(key)).runs.map(run => run.start);
            }, journalKey);
            assert.deepEqual(starts, [0, 1]);
        }
    } finally {
        await shared.close();
    }

    const boundaryPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await boundaryPage.goto(`http://127.0.0.1:${server.address().port}`);
    await boundaryPage.addStyleTag({ url: '/memory-books.css' });
    await boundaryPage.addStyleTag({ content: '.mes {position: relative; box-sizing: border-box; padding-inline: 10px;} .mes_block {width: 100%;}' });
    await boundaryPage.evaluate(() => {
        document.querySelector('#chat').innerHTML = '<div class="mes" mesid="0"><div class="mes_block">Мать научила меня зашивать раны.</div></div>'
            + '<div class="mes" mesid="1"><div class="mes_block">Она взяла иглу.</div></div>';
    });
    const boundaryMenu = boundaryPage.getByRole('button', { name: 'Persona Weaver', exact: true });
    await boundaryMenu.click();
    await boundaryPage.getByRole('button', { name: 'Анализировать', exact: true }).click();
    const boundary = boundaryPage.locator('.pc-scan-boundary');
    await boundary.filter({ hasText: 'Проверено до этого сообщения' }).waitFor();
    await boundaryPage.keyboard.press('Escape');
    await boundaryPage.evaluate(async () => {
        fixture.ctx.chat[1].swipes = [fixture.ctx.chat[1].mes];
        fixture.ctx.chat[1].swipe_id = 1;
        await fixture.events.emit(fixture.types.MESSAGE_SWIPED, 1);
    });
    await boundary.waitFor({ state: 'detached' });
    await boundaryPage.evaluate(async () => {
        fixture.ctx.chat[1].mes = 'Она отложила иглу.';
        fixture.ctx.chat[1].swipes.push(fixture.ctx.chat[1].mes);
        const message = document.querySelector('.mes[mesid="1"]');
        message.classList.add('stmb_memory_boundary_target');
        const memoryBoundary = document.createElement('div');
        memoryBoundary.className = 'stmb_memory_boundary_divider';
        memoryBoundary.textContent = 'Memory Books';
        message.prepend(memoryBoundary);
        await fixture.events.emit(fixture.types.MESSAGE_SWIPED, 1);
    });
    await boundary.filter({ hasText: 'Участок для повторного анализа' }).waitFor();
    const screenshots = process.env.PERSONA_CANON_SCREENSHOTS;
    for (const width of [1440, 390]) {
        await boundaryPage.setViewportSize({ width, height: 844 });
        const weaverBox = await boundary.boundingBox();
        const memoryBox = await boundaryPage.locator('.stmb_memory_boundary_divider').boundingBox();
        assert.ok(memoryBox.y + memoryBox.height <= weaverBox.y, 'The two boundaries have separate vertical space');
        assert.ok(weaverBox.x + weaverBox.width <= width, 'The Weaver boundary fits the chat width');
        if (screenshots) {
            await mkdir(screenshots, { recursive: true });
            await boundaryPage.screenshot({ path: join(screenshots, `persona-weaver-boundaries-${width}.png`) });
        }
    }
    await boundaryMenu.click();
    await boundaryPage.getByText('Устаревший результат.', { exact: false }).waitFor();
    assert.equal(await boundaryPage.getByRole('button', { name: 'Принять и сохранить' }).count(), 0);
    await boundaryPage.getByLabel('Показать результаты', { exact: true }).selectOption('pending');
    await boundaryPage.getByText('Нет результатов для выбранного фильтра.', { exact: true }).waitFor();
    const nextRange = boundaryPage.getByRole('button', { name: 'Следующий участок для анализа →', exact: true });
    const boundaryStart = boundaryPage.getByRole('spinbutton', { name: 'От', exact: true });
    const runBoundaryAnalysis = boundaryPage.getByRole('button', { name: 'Анализировать', exact: true });
    await nextRange.click();
    assert.equal(await boundaryStart.inputValue(), '0');
    await boundaryPage.evaluate(() => { fixture.answer = { status: 'no_changes', reason: 'No new facts.', suggestions: [] }; });
    await boundaryStart.fill('1');
    await boundaryStart.press('Tab');
    await runBoundaryAnalysis.click();
    await boundaryPage.getByText('Новых устойчивых деталей нет. Сцена отмечена проанализированной.', { exact: true }).waitFor();
    await nextRange.click();
    assert.equal(await boundaryStart.inputValue(), '0');
    await boundaryPage.getByText('Нужен анализ сообщений вместе · 2/2', { exact: true }).waitFor();
    await runBoundaryAnalysis.click();
    await boundaryPage.getByText('Проанализирован · 2/2', { exact: true }).waitFor();
    assert.equal(await boundaryPage.evaluate(() => fixture.calls), 3);
    await boundaryPage.keyboard.press('Escape');
    await boundaryPage.evaluate(async () => {
        fixture.generating = true;
        fixture.ctx.chat.push({ mes: '' });
        document.querySelector('#chat').insertAdjacentHTML('beforeend', '<div class="mes" mesid="2"><div class="mes_block"></div></div>');
        await fixture.events.emit(fixture.types.GENERATION_STARTED, 'normal', {}, false);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const checkedAt = id => boundaryPage.locator(`.mes[mesid="${id}"] .pc-scan-boundary`).filter({ hasText: 'Проверено до этого сообщения' });
    assert.equal(await checkedAt(1).count(), 1, 'Starting the next generation leaves the boundary at the scanned message');
    await boundaryPage.evaluate(async () => {
        fixture.generating = false;
        fixture.ctx.chat[2].mes = 'Она убрала иглу.';
        await fixture.receiveReply(2);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(await checkedAt(1).count(), 1, 'Receiving an unscanned reply leaves the boundary and its caption in place');
    assert.equal(await boundary.count(), 1);
    await boundaryMenu.click();
    await nextRange.click();
    await runBoundaryAnalysis.click();
    await checkedAt(2).waitFor();
    assert.equal(await checkedAt(1).count(), 0);
    await boundaryPage.getByRole('button', { name: 'Настройки', exact: true }).click();
    await boundaryPage.getByText('Отображение в чате', { exact: true }).click();
    await boundaryPage.getByRole('checkbox', { name: 'Показывать границы анализа Persona Weaver' }).uncheck();
    await boundary.waitFor({ state: 'detached' });
    assert.equal(await boundaryPage.locator('.stmb_memory_boundary_divider').count(), 1);
    await boundaryPage.close();

    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    await page.route('https://fixture-api.test/**', async route => {
        const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Content-Type': 'application/json' };
        const request = route.request();
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        assert.equal(request.headers().authorization, 'Bearer fixture-secret', 'Persisted key authorizes both models and generation');
        if (request.url().endsWith('/models')) return route.fulfill({ headers, body: JSON.stringify({ data: [{ id: 'fixture-custom' }, { id: 'other-model' }] }) });
        customCalls++;
        const payload = JSON.parse(request.postData()); assert.equal(payload.model, 'fixture-custom');
        assert.equal(JSON.stringify(payload).includes('fixture-secret'), false, 'Key must not enter the prompt or request body');
        return route.fulfill({ headers, body: JSON.stringify({ choices: [{ message: { content: '{"status":"no_changes","reason":"No new facts.","suggestions":[]}' } }] }) });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
    assert.equal(manifest.display_name, 'BB Persona Weaver');
    assert.equal(await page.locator('#extensions_settings2').evaluate(node => node.childElementCount), 0, 'No large settings panel');
    const wand = page.getByRole('button', { name: 'Persona Weaver', exact: true });
    assert.equal(await wand.evaluate(node => node.tagName), 'DIV', 'Use the native wand row instead of a form button');
    assert.equal(await wand.locator('.extensionsMenuExtensionButton.fa-feather-pointed').count(), 1);
    let stIcons;
    try { stIcons = await readFile(join(root, '../../../../css/fontawesome.min.css'), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stIcons) assert.ok(stIcons.includes('.fa-feather-pointed:before'), 'Wand icon must exist in the installed ST icon set');
    await page.evaluate(() => fixture.events.emit('ready'));
    assert.equal(await page.locator('#persona-canon-menu').count(), 1, 'Repeated registration must not duplicate the entry');
    await wand.focus(); await wand.press('Enter');
    await page.locator('#persona-canon-dialog').waitFor();
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await wand.focus(); await wand.press('Space');
    await page.locator('#persona-canon-dialog').waitFor();
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    const screenshotDir = process.env.PERSONA_CANON_SCREENSHOTS;
    assert.ok((await page.locator('#persona-canon-dialog').boundingBox()).width <= 680, 'Compact desktop width');
    assert.equal(await page.locator('.pc-provider-form').count(), 0, 'Connection form must not inflate the analysis screen');
    assert.equal(await page.getByText('Единственный лорбук персоны', { exact: true }).count(), 0);
    const range = page.locator('.pc-range-row');
    const runButton = await range.getByRole('button', { name: 'Анализировать', exact: true }).boundingBox();
    for (const box of await range.locator('input').all()) {
        const rect = await box.boundingBox(); assert.ok(Math.abs(rect.y + rect.height - runButton.y - runButton.height) <= 1, 'Range/action bottoms align');
    }
    if (screenshotDir) { await mkdir(screenshotDir, { recursive: true }); await page.locator('#persona-canon-dialog').screenshot({ path: join(screenshotDir, 'persona-canon-compact-main.png') }); }
    await page.getByRole('button', { name: 'Анализировать', exact: true }).click();
    await page.getByText('Найдено предложений: 1.', { exact: false }).waitFor();
    assert.equal(writes, 0);
    assert.ok(await page.evaluate(()=>fixture.notices.some(n=>n.title.includes('Анализ завершён') && n.message.includes('дополнений: 1'))));
    assert.equal(await page.locator('#persona-canon-dialog img').count(), 0, 'Model text must not become HTML');
    await page.getByLabel('Предлагаемый текст', { exact: true }).fill('Правка пользователя сохранена.');
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await page.reload();
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    assert.equal(await page.getByLabel('Предлагаемый текст', { exact: true }).inputValue(), 'Правка пользователя сохранена.');
    await page.getByRole('button', { name: 'Анализировать', exact: true }).click();
    await page.getByText('Откройте прежние находки', { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => fixture.calls), 0, 'Repeated scene must not request generation after reload');

    if (screenshotDir) { await mkdir(screenshotDir, { recursive: true }); await page.screenshot({ path: join(screenshotDir, 'persona-canon-live-desktop.png') }); }
    for (const width of [1440, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 1100 });
        assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false, `dialog overflow at ${width}`);
    }
    await page.setViewportSize({ width: 390, height: 1100 });
    await page.locator('.pc-item').first().click();
    await page.getByLabel('Предлагаемый текст', { exact: true }).waitFor({ state: 'visible' });
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'persona-canon-live-mobile.png') });
    readsBeforeConcurrentEdit = 3;
    await page.getByRole('button', { name: 'Принять и сохранить', exact: true }).click();
    await page.getByText('Лорбук изменился в другой вкладке или на другом устройстве.', { exact: false }).waitFor();
    assert.equal(writes, 0, 'A stale snapshot cannot overwrite the concurrent change');
    await page.getByRole('tab', { name: 'История', exact: true }).click();
    await page.getByRole('button', { name: 'Проверить / повторить незавершённую запись', exact: true }).click();
    await page.getByText('Состояние операции проверено.', { exact: true }).waitFor();
    assert.equal(book.extensions.editFromAnotherClient, true);
    await page.getByRole('tab', { name: 'Находки', exact: true }).click();
    await page.locator('.pc-review').waitFor();
    assert.equal(writes, 1); assert.equal(book.entries[0].content, 'Правка пользователя сохранена.');
    assert.equal(book.entries[0].comment, 'Навыки Ая', 'Saved entry title is the section plus persona, not a model-selected topic');
    assert.equal(book.entries[0].disable, false); assert.equal(book.entries[0].personaCanon.origins[0].kind, 'chat');
    await page.setViewportSize({ width: 1440, height: 1100 });
    readDelay = 200;
    const beforeEntries = await page.locator('#persona-canon-dialog').boundingBox();
    await page.getByRole('tab', { name: 'Записи', exact: true }).click();
    assert.equal(await page.locator('.pc-review').count(), 1, 'Old screen stays visible while entries load');
    await page.locator('.pc-record').first().waitFor();
    const afterEntries = await page.locator('#persona-canon-dialog').boundingBox();
    for (const key of ['x','y','width','height']) assert.ok(Math.abs(afterEntries[key]-beforeEntries[key])<1, 'Entries window geometry: '+key);
    readDelay = 0;
    await page.locator('.pc-record').first().waitFor();
    await page.getByText('Метки отдельных добавлений', { exact: true }).click();
    await page.locator('.pc-record select').selectOption('general');
    await page.getByText('Метка обновлена.', { exact: false }).waitFor();
    assert.equal(book.entries[0].personaCanon.origins[0].kind, 'general');
    await page.getByRole('tab', { name: 'История', exact: true }).click();
    await page.getByRole('button', { name: 'Восстановить предыдущую версию', exact: true }).first().click();
    await page.getByText('Операция отменена.', { exact: true }).waitFor();
    await page.getByText('Предыдущая версия восстановлена', { exact: false }).waitFor();
    assert.equal(book.entries[0].personaCanon.origins[0].kind, 'chat');
    await page.getByRole('button', { name: 'Удалить созданную запись', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('#persona-canon-dialog[aria-busy]'));
    await page.getByText('Запись удалена', { exact: false }).waitFor();
    assert.equal(Object.keys(book.entries).length, 0);

    await page.getByLabel('До', { exact: true }).fill('0');
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    const stableWindow = await page.locator('#persona-canon-dialog').boundingBox();
    await page.getByLabel('Тип подключения', { exact: true }).selectOption('custom');
    assert.equal(await page.locator('.pc-scene').count(), 0, 'Settings have a separate screen');
    assert.equal(await page.getByLabel('Тайм-аут, с', { exact: true }).isVisible(), false, 'Advanced limits are collapsed');
    await page.getByLabel('URL API', { exact: true }).fill('https://fixture-api.test/v1');
    const customWindow = await page.locator('#persona-canon-dialog').boundingBox();
    for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(customWindow[key] - stableWindow[key]) < 1, `Window jumps: ${key}`);
    await page.getByLabel('API-ключ', { exact: true }).fill('fixture-secret');
    await page.getByRole('button', { name: 'Загрузить модели', exact: true }).click();
    await page.getByLabel('Доступные модели', { exact: true }).selectOption('fixture-custom');
    if (screenshotDir) await page.locator('#persona-canon-dialog').screenshot({ path: join(screenshotDir, 'persona-canon-compact-settings.png') });
    await page.getByRole('button', { name: 'Готово', exact: true }).click();
    assert.equal(await page.getByLabel('До', { exact: true }).inputValue(), '0', 'Range survives settings navigation');
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await page.getByText('Новых устойчивых деталей нет.', { exact: false }).first().waitFor();
    assert.equal(customCalls, 1);
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.getByLabel('Тип подключения', { exact: true }).selectOption('profile');
    await page.getByLabel('Connection Manager', { exact: true }).selectOption('text');
    await page.getByRole('button', { name: 'Готово', exact: true }).click();
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await page.waitForFunction(() => fixture.profileCalls === 1 && !document.querySelector('#persona-canon-dialog[aria-busy]'));
    assert.equal(await page.evaluate(() => fixture.ctx.mainApi), 'openai');
    assert.equal(await page.evaluate(() => JSON.stringify(fixture.ctx.extensionSettings).includes('fixture-secret')), true);
    await page.reload();
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.getByLabel('Тип подключения', { exact: true }).selectOption('custom');
    assert.equal(await page.getByLabel('API-ключ', { exact: true }).inputValue(), 'fixture-secret');
    assert.equal(await page.getByLabel('API-ключ', { exact: true }).getAttribute('type'), 'password');
    await page.getByRole('button', { name: 'Загрузить модели', exact: true }).click();
    await page.getByLabel('Доступные модели', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Готово', exact: true }).click();
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await page.getByText('Новых устойчивых деталей нет.', { exact: false }).first().waitFor();
    assert.equal(customCalls, 2, 'Generation after reload uses the saved key');
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.getByLabel('API-ключ', { exact: true }).fill('');
    await page.reload();
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    assert.equal(await page.getByLabel('API-ключ', { exact: true }).inputValue(), '');
    assert.equal(await page.evaluate(() => fixture.ctx.extensionSettings['Persona-Canon'].customApiKey), '');
    for (const width of [1440, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false, `settings overflow at ${width}`);
    }
    await page.getByText('Дополнительно', { exact: true }).click();
    assert.equal(await page.getByLabel('Тайм-аут, с', { exact: true }).isVisible(), true);
    await page.getByLabel('Контекст, токены', { exact: true }).fill('32000');
    await page.getByText('Лорбук персоны', { exact: true }).first().click();
    assert.equal(await page.getByLabel('Лорбук персоны', { exact: true }).inputValue(), 'Канон');
    assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false, 'Expanded settings fit at 320px');
    await page.getByLabel('Тип подключения', { exact: true }).selectOption('current');
    await page.getByRole('button', { name: 'Готово', exact: true }).click();
    await page.getByRole('tab', { name: 'Сцены', exact: true }).click();
    const successfulRuns = await page.locator('.pc-record').count();
    await page.evaluate(() => {
        fixture.ctx.generateRawData = () => {
            fixture.pendingRaw = true;
            fixture.events.on('stopped', () => { fixture.globalStop = true; });
            return new Promise(resolve => { fixture.finishRaw = () => resolve({ choices: [{ message: { content: JSON.stringify(fixture.answer) } }] }); });
        };
    });
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await page.getByRole('button', { name: 'Отменить запрос', exact: true }).waitFor();
    await page.waitForFunction(() => fixture.pendingRaw === true);
    assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false, 'Busy header fits at 320px');
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await page.locator('.pc-activity').getByText('Ожидание ответа модели…', { exact: false }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Анализировать', exact: true }).isDisabled(), true);
    await page.getByRole('button', { name: 'Отменить запрос', exact: true }).click();
    await page.getByText('Анализ отменён.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => Boolean(fixture.globalStop)), false);
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await page.getByText('Предыдущий запрос ST ещё завершается.', { exact: false }).waitFor();
    await page.evaluate(() => fixture.finishRaw());
    assert.equal(await page.locator('.pc-record').count(), successfulRuns, 'Cancelled request does not cover a new scene');
    bookExists = false;
    const previousWrites = writes;
    await page.getByRole('tab', { name: 'Записи', exact: true }).click();
    await page.getByText('Лорбук не найден.', { exact: false }).waitFor();
    assert.equal(writes, previousWrites, 'Missing books must not be recreated');
    const touch = await browser.newPage({ viewport: { width: 320, height: 844 }, hasTouch: true });
    touch.on('pageerror', error => errors.push(error.message));
    bookExists = true;
    await touch.goto(`http://127.0.0.1:${server.address().port}`);
    await touch.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    assert.equal(await touch.locator('#persona-canon-dialog').evaluate(hasOverflow), false, 'Touch analysis fits');
    await touch.getByRole('button', { name: 'Настройки', exact: true }).click();
    await touch.getByLabel('Тип подключения', { exact: true }).selectOption('custom');
    await touch.getByText('Дополнительно', { exact: true }).click();
    assert.equal(await touch.locator('#persona-canon-dialog').evaluate(hasOverflow), false, 'Touch settings fit');
    assert.ok((await touch.getByRole('button', { name: 'Загрузить модели', exact: true }).boundingBox()).height >= 44);
    await touch.evaluate(async () => { fixture.ctx.chatMetadata.integrity = ''; await fixture.events.emit('chat_changed'); });
    await touch.getByLabel('Тип подключения', { exact: true }).selectOption('profile');
    await touch.getByLabel('Connection Manager', { exact: true }).waitFor();
    await touch.getByRole('button', { name: 'Готово', exact: true }).click();
    await touch.getByText('Откройте чат и выберите персону', { exact: true }).waitFor();
    await touch.getByRole('button', { name: 'Настройки подключения', exact: true }).click();
    await touch.getByLabel('Connection Manager', { exact: true }).waitFor();
    await touch.close();
    await page.reload();
    await page.evaluate(() => { fixture.ctx.chatMetadata.integrity = 'auto-browser'; fixture.power.persona_description_lorebook = ''; fixture.power.persona_descriptions['aya.png'].lorebook = ''; });
    const beforeAutomaticWrites = writes;
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.getByText('Параметры записей', { exact: true }).click();
    assert.equal(await page.getByLabel('Приоритет новых записей', { exact: true }).inputValue(), 'manual');
    await page.getByLabel('Приоритет новых записей', { exact: true }).selectOption('reverse');
    await page.getByLabel('Начальное значение приоритета', { exact: true }).fill('30');
    await page.getByLabel('Приоритет новых записей', { exact: true }).selectOption('auto');
    await page.getByLabel('Приоритет новых записей', { exact: true }).selectOption('manual');
    await page.getByLabel('Приоритет', { exact: true }).fill('321');
    assert.equal(await page.getByLabel('Сохранять значимые события персоны', { exact: true }).isChecked(), false);
    await page.getByLabel('Сохранять значимые события персоны', { exact: true }).check();
    await page.getByLabel('Векторизация', { exact: true }).check();
    await page.getByText('Промпт сборки и ключей', { exact: true }).click();
    await page.getByLabel('Инструкции модели', { exact: true }).fill('Пиши кратко. Подбирай точные ключи.');
    await page.getByText('Автосоздание записей', { exact: true }).click();
    await page.getByLabel('Автоматический анализ', { exact: true }).check();
    await page.getByLabel('Интервал сообщений', { exact: true }).fill('1');
    await page.getByLabel('Автоматически сохранять проверенные находки', { exact: true }).check();
    await page.evaluate(async () => { fixture.ctx.chatMetadata.integrity = 'another-auto-chat'; await fixture.events.emit('chat_changed'); });
    await page.waitForFunction(() => document.querySelectorAll('.pc-settings-screen').length === 1);
    assert.equal(await page.getByLabel('Автоматический анализ', { exact: true }).isChecked(), true, 'Analysis enablement follows global settings across chats');
    assert.equal(await page.getByLabel('Автоматически сохранять проверенные находки', { exact: true }).isChecked(), true);
    await page.evaluate(async () => { fixture.ctx.chatMetadata.integrity = 'auto-browser'; await fixture.events.emit('chat_changed'); });
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await page.evaluate(() => {
        const original = fixture.ctx.generateRawData;
        fixture.ctx.generateRawData = async params => {
            const result = await original(params);
            return new Promise((resolve, reject) => {
                fixture.resolveAnalysis = () => resolve(result);
                fixture.events.on('stopped', () => { fixture.wasCancelled = true; reject(new Error('cancelled')); });
            });
        };
    });
    await page.evaluate(() => fixture.receiveReply(1, 'normal'));
    await page.waitForFunction(() => fixture.calls === 1 && fixture.resolveAnalysis);
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await page.locator('.pc-activity').getByText('Автоанализ', { exact: false }).waitFor();
    assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false, 'Automatic activity fits at 320px');
    if (screenshotDir) {
        await page.locator('#persona-canon-dialog').screenshot({ path: join(screenshotDir, 'persona-weaver-auto-mobile.png') });
        await page.setViewportSize({ width: 1440, height: 1100 });
        await page.locator('#persona-canon-dialog').screenshot({ path: join(screenshotDir, 'persona-weaver-auto-desktop.png') });
        await page.setViewportSize({ width: 320, height: 844 });
    }
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    assert.equal(await page.evaluate(() => Boolean(fixture.wasCancelled)), false, 'Closing the window must not cancel automatic analysis');
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await page.locator('.pc-activity').getByText('Ожидание ответа модели…', { exact: false }).waitFor();
    await page.evaluate(() => fixture.resolveAnalysis());
    await page.waitForFunction(() => fixture.notices.some(notice => notice.title.includes('Автоанализ завершён')));
    assert.equal(await page.locator('.pc-activity').isVisible(), false, 'Completed analysis clears the activity indicator');
    await page.getByRole('button', { name: 'Готово', exact: true }).click();
    await page.getByText('Сохранено', { exact: true }).waitFor();
    assert.equal(writes, beforeAutomaticWrites + 2, 'Automation creates the book once, then writes the entry');
    assert.ok(await page.evaluate(() => fixture.power.persona_description_lorebook === 'Persona Weaver — Ая'));
    assert.equal(book.entries[0].vectorized, true);
    assert.equal(book.entries[0].order, 321);
    assert.ok(await page.evaluate(() => JSON.stringify(fixture.lastPrompt).includes('Пиши кратко')));
    assert.ok(await page.evaluate(() => fixture.lastPrompt[0].content.includes('SAVE SIGNIFICANT PERSONAL EVENTS')));
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('fixtureSettings'))['Persona-Canon'].saveEvents), true);
    const notifications = await page.evaluate(() => fixture.notices);
    assert.deepEqual(notifications.map(notice => notice.level), ['info', 'success', 'success']);
    assert.ok(notifications[1].message.includes('Создан и привязан'));
    assert.ok(notifications[0].message.includes('Начат автоматический анализ'));
    assert.ok(notifications[2].message.includes('Сохранено записей: 1'));
    assert.ok(notifications[2].message.includes('Ожидают проверки: 0'));
    assert.equal(notifications[2].options.escapeHtml, true);
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.getByText('Лорбук персоны', { exact: true }).first().click();
    await page.getByText('Создать лорбук', { exact: true }).click();
    const beforePreparedWrites = writes;
    const previousBinding = await page.evaluate(() => fixture.power.persona_description_lorebook);
    const previousContents = JSON.stringify(book);
    await page.getByLabel('Название нового лорбука', { exact: true }).fill('Канон');
    await page.getByRole('button', { name: 'Создать и привязать', exact: true }).click();
    await page.getByText('Лорбук с таким названием уже существует.', { exact: false }).waitFor();
    assert.equal(writes, beforePreparedWrites); assert.equal(JSON.stringify(book), previousContents);
    assert.equal(await page.evaluate(() => fixture.power.persona_description_lorebook), previousBinding);
    await page.getByLabel('Название нового лорбука', { exact: true }).fill('Persona Weaver Prepared');
    await page.getByRole('button', { name: 'Создать и привязать', exact: true }).click();
    await page.getByText('Лорбук создан и привязан к персоне.', { exact: true }).waitFor();
    assert.equal(writes, beforePreparedWrites + 1);
    assert.deepEqual(book, { entries: {} });
    assert.equal(await page.evaluate(() => fixture.power.persona_description_lorebook), 'Persona Weaver Prepared');
    assert.equal(await page.getByLabel('Лорбук персоны', { exact: true }).inputValue(), 'Persona Weaver Prepared');
    await page.evaluate(async () => { fixture.ctx.chatMetadata.integrity = 'auto-cancel'; await fixture.events.emit('chat_changed'); });
    await page.getByText('Автосоздание записей', { exact: true }).click();
    await page.getByLabel('Автоматический анализ', { exact: true }).check();
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    const beforeCancelledWrites = writes;
    await page.evaluate(() => fixture.receiveReply(1, 'normal'));
    await page.waitForFunction(() => fixture.calls === 2);
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await page.locator('.pc-activity').getByText('Автоанализ', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Отменить запрос', exact: true }).click();
    await page.waitForFunction(() => fixture.notices.some(notice => notice.level === 'error'));
    await page.waitForFunction(() => document.querySelector('.pc-activity')?.hidden);
    assert.equal(writes, beforeCancelledWrites, 'Explicit automatic cancellation must not write entries');
    await page.evaluate(() => fixture.resolveAnalysis());
    await page.getByRole('button', { name: 'Готово', exact: true }).click();
    await page.getByRole('tab', { name: 'Сцены', exact: true }).click();
    await page.getByText('Успешных анализов пока нет.', { exact: true }).waitFor();
    await page.evaluate(() => {
        const good=fixture.answer.suggestions[0];
        fixture.partialAnswer={suggestions:[{...good,category:'relationships'}, {...good,category:'history',evidence:[{sourceId:'99:1'}]}]};
        fixture.ctx.generateRawData=async()=>({choices:[{message:{content:JSON.stringify(fixture.partialAnswer)}}]});
    });
    await page.getByRole('button', { name: 'Анализировать', exact: true }).click();
    await page.getByText('Найдено предложений: 2.', {exact:false}).waitFor();
    await page.getByRole('button',{name:'Биография Ая Ожидает решения',exact:false}).click();
    await page.getByText('Источники не подтверждены.',{exact:false}).waitFor();
    assert.equal(await page.getByRole('button',{name:'Принять и сохранить',exact:true}).isEnabled(),true);
    await page.reload();
    await page.evaluate(()=>{fixture.ctx.chatMetadata.integrity='auto-cancel';fixture.power.persona_description_lorebook='Persona Weaver Prepared';});
    await page.getByRole('button',{name:'Persona Weaver',exact:true}).click();
    await page.getByRole('button',{name:'Биография Ая Ожидает решения',exact:false}).click();
    await page.getByText('Источники не подтверждены.',{exact:false}).waitFor();
    await page.getByRole('button',{name:'Принять и сохранить',exact:true}).click();
    await page.getByText('Правка сохранена в лорбук.',{exact:true}).waitFor();
    await page.evaluate(async()=>{
        fixture.ctx.chatMetadata.integrity='auto-partial';fixture.notices=[];fixture.partialCalls=0;
        const good={...fixture.answer.suggestions[0],category:'relationships'};
        const mixed={suggestions:[good,{...good,category:'values',evidence:[]}]};
        fixture.ctx.generateRawData=async()=>{fixture.partialCalls++;return {choices:[{message:{content:JSON.stringify(mixed)}}]};};
        await fixture.events.emit('chat_changed');
    });
    await page.getByRole('button',{name:'Закрыть',exact:true}).click();
    const beforeAutoPartialWrites=writes;
    await page.evaluate(() => fixture.receiveReply(1, 'normal'));
    await page.waitForFunction(()=>fixture.notices.some(n=>n.message.includes('Сохранено записей: 1')));
    assert.equal(writes,beforeAutoPartialWrites+1);
    await page.evaluate(() => fixture.receiveReply(1, 'normal'));
    await page.waitForTimeout(1300);
    assert.equal(await page.evaluate(()=>fixture.partialCalls),1);
    await page.getByRole('button',{name:'Persona Weaver',exact:true}).click();
    const relationship = Object.values(book.entries).find(entry => entry.personaCanon?.category === 'relationships');
    const sectionCount = Object.keys(book.entries).length;
    const previousKeys = [...relationship.key];
    await page.evaluate(({ uid, content }) => {
        fixture.ctx.extensionSettings['Persona-Canon'].autoEnabled = false;
        fixture.ctx.chat.push({ mes: 'Я познакомилась с Рэн.', is_user: true, name: 'Ая' });
        const update = { suggestions: [{ target: String(uid), category: 'relationships', title: 'Рэн', content: content + '\n\nРэн: познакомилась с ней в дороге.',
            keywords: ['/рэн/iu', '/ren/iu'], reason: 'Новое знакомство.', conflict: false, evidence: [{ messageId: 2, quote: 'Я познакомилась с Рэн.' }] }] };
        fixture.ctx.generateRawData = async () => ({ choices: [{ message: { content: JSON.stringify(update) } }] });
    }, { uid: relationship.uid, content: relationship.content });
    await page.getByLabel('До', { exact: true }).fill('2');
    await page.getByLabel('До', { exact: true }).press('Tab');
    await page.waitForFunction(() => document.querySelector('.pc-range-row input:last-of-type')?.max === '2');
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('#persona-canon-dialog[aria-busy]'));
    assert.match(await page.locator('.pc-status').textContent(), /Найдено предложений: 1\./);
    await page.getByRole('button', { name: 'Отношения Ая Ожидает решения', exact: false }).click();
    assert.equal(await page.locator('.pc-before').textContent(), relationship.content);
    assert.ok((await page.getByLabel('Предлагаемый текст', { exact: true }).inputValue()).includes('Рэн:'));
    await page.getByRole('button', { name: 'Принять и сохранить', exact: true }).click();
    await page.getByText('Правка сохранена в лорбук.', { exact: true }).waitFor();
    assert.equal(Object.keys(book.entries).length, sectionCount, 'Another NPC must update the shared relationship entry, not create a separate entry');
    assert.equal(book.entries[relationship.uid].comment, 'Отношения Ая');
    assert.equal(book.entries[relationship.uid].content, relationship.content + '\n\nРэн: познакомилась с ней в дороге.');
    assert.deepEqual(book.entries[relationship.uid].key, [...previousKeys, '/рэн/iu', '/ren/iu']);
    await page.evaluate(() => {
        const answer = { suggestions: [{ target: null, category: 'custom', categoryName: 'Страхи', categoryReason: 'Самостоятельная тема с причинами и способами справляться.', title: 'Страхи', content: 'Боится темноты.',
            keywords: ['/страх/iu', '/fear/iu'], reason: 'Новый факт.', conflict: false, evidence: [{ sourceId: '2:1' }] }] };
        fixture.ctx.generateRawData = async () => ({ choices: [{ message: { content: JSON.stringify(answer) } }] });
    });
    await page.getByRole('button', { name: 'Повторить', exact: true }).click();
    await page.getByText('Найдено предложений: 1.', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Страхи Ая Ожидает решения', exact: false }).click();
    await page.getByText('Предложение новой категории', { exact: true }).waitFor();
    assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false, 'Custom category controls fit at 320px');
    await page.getByLabel('Название категории', { exact: true }).fill('Страхи и тревоги');
    await page.getByRole('button', { name: 'Обновить предложение', exact: true }).click();
    await page.getByText('Предложение обновлено.', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Страхи и тревоги Ая Ожидает решения', exact: false }).click();
    await page.getByRole('button', { name: 'Принять и сохранить', exact: true }).click();
    await page.getByText('Правка сохранена в лорбук.', { exact: true }).waitFor();
    const customEntry = Object.values(book.entries).find(entry => entry.personaCanon?.categoryName === 'Страхи и тревоги');
    assert.equal(customEntry.comment, 'Страхи и тревоги Ая');
    assert.equal(customEntry.personaCanon.origins[0].evidence[0].quote, 'Я познакомилась с Рэн.');
    assert.equal(customEntry.personaCanon.origins[0].evidence[0].sourceId, '2:1');
    await page.reload();
    await page.evaluate(() => { fixture.ctx.chatMetadata.integrity = 'auto-partial'; });
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await page.getByText('Страхи и тревоги Ая', { exact: true }).first().waitFor();
    const beforeCompression = structuredClone(book.entries[relationship.uid]);
    const installCompressionMock = () => page.evaluate(() => {
        fixture.compressionRequests = [];
        fixture.ctx.generateRawData = async params => {
            const data = JSON.parse(params.prompt[1].content); fixture.compressionRequests.push(data);
            return { choices: [{ message: { content: JSON.stringify({ entries: data.entries.map(entry => ({ id: entry.id, content: `Кратко ${entry.id}, вариант ${fixture.compressionRequests.length}.` })) }) } }] };
        };
    });
    await installCompressionMock();
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.getByText('Промпт сжатия записей', { exact: true }).click();
    await page.getByLabel('Инструкции сжатия', { exact: true }).fill('Сократи формулировки, сохраняя факты.');
    await page.getByRole('button', { name: 'Готово', exact: true }).click();
    await page.getByRole('tab', { name: 'Записи', exact: true }).click();
    await page.getByLabel('Выбрать для сжатия: Отношения Ая', { exact: true }).check();
    await page.getByLabel('Выбрать для сжатия: Страхи и тревоги Ая', { exact: true }).check();
    assert.equal(await page.getByLabel('Выбрать для сжатия: Отношения Ая', { exact: true }).locator('..').textContent(), 'Отношения Ая', 'Selection uses the entry heading without duplicate visible labels');
    assert.equal(await page.getByRole('button', { name: 'Сжать выбранные (2)', exact: true }).textContent(), 'Сжать · 2');
    for (const width of [1440, 320]) {
        await page.setViewportSize({ width, height: 900 });
        const filterBox = await page.locator('.pc-entry-toolbar select').boundingBox();
        const actionBox = await page.locator('.pc-compress-action').boundingBox();
        assert.ok(Math.abs(filterBox.y + filterBox.height / 2 - actionBox.y - actionBox.height / 2) < 1, 'Entry filter and action share one aligned row');
        assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false, 'Entry selection fits at '+width);
        await page.locator('.pc-entry-toolbar').evaluate(node => node.scrollIntoView({ block: 'center' }));
        if (screenshotDir) await page.locator('#persona-canon-dialog').screenshot({ path: join(screenshotDir, `persona-weaver-entry-selection-${width}.png`) });
    }
    await page.getByRole('button', { name: 'Сжать выбранные (2)', exact: true }).click();
    await page.getByText('Сжатие готово.', { exact: false }).waitFor();
    await page.locator('.pc-compression-result').first().waitFor();
    assert.equal(await page.locator('.pc-compression-result').count(), 2);
    assert.equal(await page.evaluate(() => fixture.compressionRequests.length), 1);
    await page.reload();
    await page.evaluate(() => { fixture.ctx.chatMetadata.integrity = 'auto-partial'; });
    await installCompressionMock();
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await page.getByRole('tab', { name: 'Записи', exact: true }).click();
    await page.locator('.pc-compression-result').first().waitFor();
    assert.equal(await page.locator('.pc-compression-result').count(), 2, 'Pending compression results survive reload');
    const compressedRelationship = page.locator('.pc-compression-result').filter({ has: page.getByRole('heading', { name: 'Отношения Ая', exact: true }) });
    await compressedRelationship.getByRole('button', { name: 'Перегенерировать', exact: true }).click();
    await page.getByText('Вариант сжатия обновлён.', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => fixture.compressionRequests.at(-1).entries.length), 1);
    assert.equal(await page.locator('.pc-compression-result').count(), 2);
    await page.setViewportSize({ width: 1440, height: 1100 });
    assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false);
    if (screenshotDir) await page.locator('#persona-canon-dialog').screenshot({ path: join(screenshotDir, 'persona-weaver-compression-desktop.png') });
    await page.setViewportSize({ width: 320, height: 844 });
    assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false, 'Compression cards fit at 320px');
    if (screenshotDir) await page.locator('#persona-canon-dialog').screenshot({ path: join(screenshotDir, 'persona-weaver-compression-mobile.png') });
    await compressedRelationship.getByLabel('Сжатый текст: Отношения Ая', { exact: true }).fill('Исправленное сжатие.');
    await compressedRelationship.getByRole('button', { name: 'Принять сжатие', exact: true }).click();
    await page.getByText('Сжатие сохранено.', { exact: false }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll('.pc-compression-result').length === 1);
    assert.deepEqual(book.entries[relationship.uid], { ...beforeCompression, content: 'Исправленное сжатие.' });
    await page.getByRole('button', { name: 'Отклонить сжатие', exact: true }).click();
    await page.getByText('Предложение сжатия отклонено.', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'История', exact: true }).click();
    await page.getByText('Сжатие', { exact: false }).first().waitFor();
    await page.getByRole('button', { name: 'Восстановить предыдущую версию', exact: true }).first().click();
    await page.getByText('Операция отменена.', { exact: true }).waitFor();
    assert.deepEqual(book.entries[relationship.uid], beforeCompression);
    const paginationChat = await page.evaluate(async () => {
        const { loadState, saveState } = await import('/scripts/extensions/third-party/BB-Persona-Weaver/storage.mjs');
        const identity = JSON.stringify(['aya.png', 'character', 'npc.png', 'auto-partial']);
        const key = JSON.stringify(['fixture-account', identity]);
        const state = await loadState(key); const template = state.runs.at(-1);
        state.runs = Array.from({ length: 45 }, (_, id) => ({ ...structuredClone(template), id: `pager-${id}`, validationIssues: [],
            suggestions: id % 2 === 0 ? [{ ...structuredClone(template.suggestions[0]), status: id % 4 === 0 ? 'pending' : 'applied' }] : [] }));
        await saveState(key, state);
        const sources = new Map(template.sources.map(source => [source.id, source]));
        return Array.from({ length: template.end + 1 }, (_, id) => {
            const source = sources.get(id);
            return source ? { mes: source.text, name: source.name, is_user: source.author === 'user',
                is_system: source.hidden, swipe_id: source.swipe, send_date: template.sourceAnchors?.[id] } : { is_system: true };
        });
    });
    await page.reload();
    await page.evaluate(chat => { fixture.ctx.chatMetadata.integrity = 'auto-partial'; fixture.ctx.chat = chat; }, paginationChat);
    await page.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    const results = page.getByLabel('Результат анализа', { exact: true });
    await results.waitFor();
    await page.getByText('Привязан другой лорбук.', { exact: false }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Принять и сохранить', exact: true }).count(), 0);
    await page.evaluate(async () => {
        fixture.power.persona_description_lorebook = 'Persona Weaver Prepared';
        await fixture.events.emit('chat_changed');
    });
    await page.getByText('Привязан другой лорбук.', { exact: false }).waitFor({ state: 'detached' });
    assert.equal(await results.locator('option').count(), 20, 'Result selector must not grow beyond one page');
    assert.equal(await results.inputValue(), 'pager-44');
    await page.getByRole('button', { name: 'Раньше', exact: true }).click();
    assert.equal(await results.inputValue(), 'pager-24');
    await page.getByRole('button', { name: 'Раньше', exact: true }).click();
    assert.equal(await results.locator('option').count(), 5);
    assert.equal(await results.inputValue(), 'pager-4');
    await page.getByLabel('Показать результаты', { exact: true }).selectOption('findings');
    await page.getByText('Результатов: 23', { exact: false }).waitFor();
    await page.getByLabel('Показать результаты', { exact: true }).selectOption('pending');
    await page.getByText('Результатов: 12', { exact: false }).waitFor();
    assert.equal(await results.locator('option').count(), 12);
    await page.getByRole('tab', { name: 'Сцены', exact: true }).click();
    assert.equal(await page.locator('.pc-panel .pc-record').count(), 12);
    assert.equal(await page.locator('#persona-canon-dialog').evaluate(hasOverflow), false, 'Result filters fit at 320px');
    if (screenshotDir) await page.locator('#persona-canon-dialog').screenshot({ path: join(screenshotDir, 'persona-weaver-result-filters.png') });
    const priorBook = structuredClone(book); book = { entries: {} };
    const repairPage = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    repairPage.on('pageerror', error => errors.push(error.message));
    await repairPage.goto(`http://127.0.0.1:${server.address().port}`);
    await repairPage.evaluate(() => {
        fixture.ctx.chat[0].mes = fixture.ctx.chat[0].mes.replaceAll(' ', '\u2800');
        fixture.answer.suggestions[0].content = 'Умеет\u2800зашивать\u3164раны. 👩‍💻';
        fixture.answer.suggestions[0].evidence = [{ sourceId: '0:1' }];
        delete fixture.answer.suggestions[0].keywords;
    });
    await repairPage.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    const writesBeforeRepair = writes;
    await repairPage.getByRole('button', { name: 'Анализировать', exact: true }).click();
    await repairPage.getByRole('button', { name: 'Перегенерировать ключи', exact: true }).waitFor();
    assert.equal(await repairPage.getByLabel('Предлагаемый текст', { exact: true }).inputValue(), 'Умеет зашивать раны. 👩‍💻');
    await repairPage.getByRole('button', { name: 'Принять и сохранить', exact: true }).click();
    await repairPage.getByText('исправьте ключи RU / EN', { exact: false }).waitFor();
    assert.equal(writes, writesBeforeRepair);
    for (const width of [1440, 390, 320]) {
        await repairPage.setViewportSize({ width, height: 1100 });
        if (!await repairPage.locator('.pc-item').first().isVisible()) await repairPage.getByRole('button', { name: '← К списку', exact: true }).click();
        await repairPage.locator('.pc-item').first().click();
        assert.equal(await repairPage.locator('#persona-canon-dialog').evaluate(hasOverflow), false, `key warning fits at ${width}`);
    }
    if (screenshotDir) await repairPage.locator('#persona-canon-dialog').screenshot({ path: join(screenshotDir, 'persona-weaver-key-repair-mobile.png') });
    await repairPage.evaluate(() => { fixture.answer = { keywords: ['/зашивать\\s+раны/iu', '/stitch\\s+wounds/iu'] }; });
    await repairPage.getByRole('button', { name: 'Перегенерировать ключи', exact: true }).click();
    await repairPage.getByText('Ключи обновлены. Проверьте их перед сохранением.', { exact: true }).waitFor();
    assert.equal(await repairPage.evaluate(() => fixture.calls), 2, 'Only one extra request repairs keys');
    const repairData = await repairPage.evaluate(() => JSON.parse(fixture.lastPrompt[1].content));
    assert.deepEqual(Object.keys(repairData).sort(), ['content', 'title']);
    await repairPage.locator('.pc-item').first().click();
    assert.equal(await repairPage.getByLabel('Предлагаемый текст', { exact: true }).inputValue(), 'Умеет зашивать раны. 👩‍💻');
    assert.equal(writes, writesBeforeRepair);
    await repairPage.getByRole('button', { name: 'Принять и сохранить', exact: true }).click();
    await repairPage.getByText('Правка сохранена в лорбук.', { exact: true }).waitFor();
    assert.equal(writes, writesBeforeRepair + 1);
    const repairedEntry = Object.values(book.entries)[0];
    assert.equal(repairedEntry.content, 'Умеет зашивать раны. 👩‍💻');
    assert.deepEqual(repairedEntry.key, ['/зашивать\\s+раны/iu', '/stitch\\s+wounds/iu']);
    await repairPage.close(); book = priorBook;
    const entryTouch = await browser.newPage({ viewport: { width: 320, height: 844 }, hasTouch: true });
    entryTouch.on('pageerror', error => errors.push(error.message));
    await entryTouch.goto(`http://127.0.0.1:${server.address().port}`);
    await entryTouch.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
    await entryTouch.getByRole('tab', { name: 'Записи', exact: true }).click();
    await entryTouch.locator('.pc-entry-select').first().waitFor();
    assert.ok((await entryTouch.locator('.pc-entry-select').first().boundingBox()).height >= 44, 'Entry title is a full touch target');
    await entryTouch.locator('.pc-entry-select').first().click();
    assert.equal(await entryTouch.getByRole('button', { name: 'Сжать выбранные (1)', exact: true }).textContent(), 'Сжать · 1');
    assert.equal(await entryTouch.locator('#persona-canon-dialog').evaluate(hasOverflow), false);
    await entryTouch.close();

    book = { entries: {
        0: { uid: 0, key: [], comment: 'Навыки Ая', content: 'Прежние навыки.',
            personaCanon: { version: 1, section: true, persona: 'aya.png', category: 'skills', origins: [] } },
        1: { uid: 1, key: [], comment: 'Ценности Ая', content: 'Прежние ценности.',
            personaCanon: { version: 1, section: true, persona: 'aya.png', category: 'values', origins: [] } },
    } };
    const stockContext = await browser.newContext();
    let releaseFirstWrite;
    try {
        const tabs = await Promise.all([stockContext.newPage(), stockContext.newPage()]);
        await Promise.all(tabs.map(async (tab, index) => {
            await tab.goto(fixtureUrl);
            await tab.evaluate(index => {
                fixture.ctx.chatMetadata.integrity = 'stock-write-' + index;
                Object.assign(fixture.answer.suggestions[0], {
                    target: String(index),
                    category: index === 0 ? 'skills' : 'values',
                    content: index === 0 ? 'Новые навыки.' : 'Новые ценности.',
                });
            }, index);
            await tab.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
            await tab.getByRole('button', { name: 'Анализировать', exact: true }).click();
            await tab.getByRole('button', { name: 'Принять и сохранить', exact: true }).waitFor();
        }));
        let notifyFirstWrite;
        const firstWriteReachedServer = new Promise(resolve => { notifyFirstWrite = resolve; });
        const allowFirstWrite = new Promise(resolve => { releaseFirstWrite = resolve; });
        beforeNextBookWrite = async () => { notifyFirstWrite(); await allowFirstWrite; };
        const before = writes;
        await tabs[0].getByRole('button', { name: 'Принять и сохранить', exact: true }).click();
        await Promise.race([
            firstWriteReachedServer,
            tabs[0].getByText(/Лорбук изменился|Лорбук не сохранён/).waitFor().then(() => assert.fail('First tab must reach the server')),
        ]);
        await tabs[1].getByRole('button', { name: 'Принять и сохранить', exact: true }).click();
        await tabs[1].getByText('Эта книга сохраняется в другой вкладке.', { exact: false }).waitFor();
        assert.equal(writes, before, 'The second tab cannot send a write while the first is in progress');
        releaseFirstWrite();
        await tabs[0].getByText('Правка сохранена в лорбук.', { exact: true }).waitFor();
        await tabs[1].getByRole('tab', { name: 'История', exact: true }).click();
        await tabs[1].getByRole('button', { name: 'Проверить / повторить незавершённую запись', exact: true }).click();
        await tabs[1].getByText('Состояние операции проверено.', { exact: true }).waitFor();
        assert.equal(writes, before + 2);
        assert.equal(book.entries[0].content, 'Новые навыки.');
        assert.equal(book.entries[1].content, 'Новые ценности.');
    } finally { releaseFirstWrite?.(); beforeNextBookWrite = null; await stockContext.close(); }

    if (process.env.PERSONA_CANON_HTTP_IP) {
        book = { entries: {} };
        const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
        phone.on('pageerror', error => errors.push(error.message));
        phone.on('dialog', dialog => dialog.accept());
        const url = `http://${process.env.PERSONA_CANON_HTTP_IP}:${server.address().port}`;
        await phone.goto(url);
        assert.deepEqual(await phone.evaluate(() => ({ secure: isSecureContext, uuid: typeof crypto.randomUUID, random: typeof crypto.getRandomValues })),
            { secure: false, uuid: 'undefined', random: 'function' }, 'Exercise actual insecure HTTP, without stubbing browser crypto');
        const before = writes;
        await phone.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
        await phone.getByRole('button', { name: 'Анализировать', exact: true }).click();
        await phone.locator('.pc-item').first().waitFor();
        assert.equal(writes, before, 'Analysis must not write the lorebook');
        await phone.locator('.pc-item').first().click();
        await phone.getByRole('button', { name: 'Принять и сохранить', exact: true }).click();
        await phone.getByText('Правка сохранена в лорбук.', { exact: true }).waitFor();
        assert.equal(writes, before + 1);
        assert.equal(Object.values(book.entries)[0].content, 'Умеет зашивать раны.');
        await phone.reload();
        await phone.getByRole('button', { name: 'Persona Weaver', exact: true }).click();
        await phone.getByText('Сохранено', { exact: true }).waitFor();
        await phone.getByRole('tab', { name: 'История', exact: true }).click();
        await phone.getByRole('button', { name: 'Удалить созданную запись', exact: true }).click();
        await phone.getByText('Операция отменена.', { exact: true }).waitFor();
        assert.equal(Object.keys(book.entries).length, 0);
        console.log('PASS HTTP IP mobile: real insecure origin, missing randomUUID, analysis, save, IndexedDB reload and undo.');
        await phone.close();
    }
    assert.deepEqual(errors, []);
    console.log('PASS browser: compact width/alignment; separate settings; collapsed limits; range preservation; cancellation; touch controls; entrypoint; IndexedDB reload; duplicate scene; edit/save; label/undo; three connections; persistent key, reload and removal; XSS; 1440/768/390/320px.');
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
