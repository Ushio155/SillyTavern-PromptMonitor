/**
 * 提示词监视器 · SillyTavern 扩展入口
 * =====================================================================
 * 只做「观察」：把每一轮真正发给模型的东西留下来，再在面板里摊开。
 * 不改宿主任何状态、不改请求、不发消息；所有钩子里的异常都被吃掉并记日志，
 * 单个钩子出错不会影响这一轮生成。
 *
 * 数据从哪来（全部是宿主公开事件）：
 *   GENERATION_STARTED            → 这一轮是什么类型（普通/继续/重 roll/静默/扮演…）
 *   CHAT_COMPLETION_PROMPT_READY  → 提示词构建完成时的 chat 消息
 *   CHAT_COMPLETION_SETTINGS_READY→ 真正 POST 出去的请求体（generate_data）
 *   GENERATE_AFTER_COMBINE_PROMPTS / GENERATE_AFTER_DATA → 文本补全接口的两阶段
 *   WORLD_INFO_ACTIVATED          → 这一轮命中的世界书条目
 *   GENERATION_ENDED / MESSAGE_*  → 模型回复
 *   ChatCompletionService.sendRequest（旁路包装）→ 扩展直接调 ST 后端的请求
 *
 * 拿不到什么（宿主边界，不是偷懒）：
 *   - ST 不向扩展暴露 provider 的 usage → 所有 token 都是粗估
 *   - 旁路调用不派发事件 → 只有请求体，没有分块与回复
 */

import {
    MODULE_NAME,
    STORAGE_KEY,
    PERSIST_MAX_RECORDS,
    PERSIST_MAX_BYTES,
    sanitizeSettings,
    parseRedactWords,
    redactRecord,
    buildRecord,
    withRequest,
    requestMatchesPrompt,
    withReply,
    findPrevious,
    trimRecords,
    packPersist,
    unpackPersist,
    buildExportJson,
    buildSampleRecord,
    formatTime,
    typeLabel,
} from './src/trace.js';
import { renderList, renderDetail, renderEmpty } from './src/render.js';

const VERSION = '0.1.2';
const PANEL_ID = 'pm_layer';
const PENDING_TTL_MS = 30_000;
const REPLY_TTL_MS = 180_000;
const OPENAI_MODULE_PATH = '../../../openai.js';

/** 事件名的字面量兜底：万一 eventTypes 缺键，也不至于静默漏抓 */
const EVENT_FALLBACK = Object.freeze({
    GENERATION_STARTED: 'generation_started',
    CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
    CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
    GENERATE_AFTER_COMBINE_PROMPTS: 'generate_after_combine_prompts',
    GENERATE_AFTER_DATA: 'generate_after_data',
    WORLD_INFO_ACTIVATED: 'world_info_activated',
    GENERATION_ENDED: 'generation_ended',
    MESSAGE_RECEIVED: 'message_received',
    MESSAGE_UPDATED: 'message_updated',
});

const state = {
    records: [],
    selectedId: null,
    tab: 'blocks',
    /** 构成列表的排列：source（发送顺序）/ tokens（按 token 降序）；只在本会话生效，不落盘 */
    blockOrder: 'source',
    paused: false,
    panelOpen: false,
    chatFilter: false,
    gen: null,
    pending: null,
    worldInfo: [],
    clearArmed: false,
    clearTimer: null,
    statusTimer: null,
    persistTimer: null,
    persistFailed: false,
    booted: false,
    hostOpenai: null,
    hostLoad: null,
    eventLog: [],
};

/** 最近 120 条事件流水（排查「为什么这轮没记上/记了两条」时给 PromptMonitor.debug() 看） */
function logEvent(name, info = '') {
    state.eventLog.push({ t: Date.now(), name, info: String(info).slice(0, 200) });
    if (state.eventLog.length > 120) state.eventLog.splice(0, state.eventLog.length - 120);
}

let ctx = null;
let settings = null;
let bootRetries = 0;

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function safe(handler, label) {
    return async (...args) => {
        try {
            return await handler(...args);
        } catch (error) {
            console.error(`[PromptMonitor] ${label} 处理失败（已忽略，不影响请求）`, error);
            return undefined;
        }
    };
}

function clone(value) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(value);
    } catch {
        // 带不可克隆对象时退回 JSON
    }
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

function withTimeout(promise, ms, fallback) {
    let timer = null;
    return Promise.race([
        promise,
        new Promise(resolve => {
            timer = setTimeout(() => resolve(fallback), ms);
        }),
    ]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

function isCapturing() {
    return !!(settings && settings.enabled && !state.paused);
}

function now() {
    return Date.now();
}

/* ------------------------------------------------------------------ */
/* 宿主信息                                                            */
/* ------------------------------------------------------------------ */

/**
 * 每次取一份新的 context 快照。
 * 原因：`getContext()` 返回的是**值快照** —— `chat` 是当时的数组引用，
 * `name1`/`name2`/`chatId` 是当时的原始值。切会话/切角色/载预设之后
 * 启动时抓的那份就过期了，所以凡是读「当前会话」的数据都必须现取。
 */
function freshContext() {
    try {
        return globalThis.SillyTavern?.getContext?.() || ctx;
    } catch {
        return ctx;
    }
}

function currentSource() {
    const context = freshContext();
    const source = context?.chatCompletionSettings?.chat_completion_source
        || context?.mainApi
        || '';
    return String(source || '');
}

function currentModel() {
    const context = freshContext();
    try {
        const fn = state.hostOpenai?.getChatCompletionModel;
        if (typeof fn === 'function') {
            const model = fn(context?.chatCompletionSettings);
            if (model) return String(model);
        }
    } catch {
        // 宿主换版时保护：下面还有兜底
    }
    const settingsHost = context?.chatCompletionSettings || {};
    const keys = [
        'openai_model', 'claude_model', 'openrouter_model', 'google_model', 'vertexai_model',
        'mistral_model', 'cohere_model', 'perplexity_model', 'groq_model', 'deepseek_model',
        'custom_model', 'zai_model', 'xai_model', 'ai21_model', 'moonshot_model',
        'fireworks_model', 'cometapi_model', 'electronhub_model', 'pollinations_model',
    ];
    for (const key of keys) {
        if (settingsHost[key]) return String(settingsHost[key]);
    }
    return '';
}

function currentChatId() {
    const context = freshContext();
    try {
        const id = context?.getCurrentChatId?.();
        if (id) return String(id);
    } catch {
        // ignore
    }
    const id = context?.chatId;
    return id == null || id === '' ? null : String(id);
}

function currentCharacter() {
    const context = freshContext();
    const name = context?.name2 || context?.characters?.[context?.characterId]?.name;
    if (name) return String(name);
    return context?.groupId ? '群聊' : '';
}

function currentUserName() {
    return String(freshContext()?.name1 || '');
}

function loadHostOpenai() {
    if (state.hostOpenai) return Promise.resolve(state.hostOpenai);
    if (!state.hostLoad) {
        state.hostLoad = import(OPENAI_MODULE_PATH)
            .then(mod => {
                state.hostOpenai = mod;
                return mod;
            })
            .catch(error => {
                state.hostLoad = null;
                console.debug('[PromptMonitor] 分块信息不可用（读不到宿主 openai.js）:', error?.message || error);
                return null;
            });
    }
    return state.hostLoad;
}

/**
 * 读宿主的提示词分块（promptManager.messages）。
 * promptManager 是 `export let`，模块命名空间里是**实时绑定**，所以必须每次从
 * namespace 上读 `promptManager`，不能解构成快照。
 */
async function readItemization(chat) {
    const mod = await withTimeout(loadHostOpenai(), 1200, null);
    const manager = mod?.promptManager;
    const messages = manager?.messages;
    if (!messages || typeof messages.flatten !== 'function') return null;
    try {
        return messages.flatten().map(message => ({
            identifier: message?.identifier,
            role: message?.role,
            content: message?.content,
            tokens: typeof message?.getTokens === 'function' ? message.getTokens() : Number(message?.tokens) || 0,
        }));
    } catch (error) {
        console.debug('[PromptMonitor] 分块读取失败', error);
        return null;
    }
}

/* ------------------------------------------------------------------ */
/* 世界书快照                                                          */
/* ------------------------------------------------------------------ */

function worldInfoKey(entry) {
    if (!entry || typeof entry !== 'object') return '';
    return `${entry.uid ?? ''}|${entry.comment ?? ''}|${String(entry.content ?? '').slice(0, 32)}`;
}

function onWorldInfoActivated(entries) {
    if (!isCapturing() || !settings.captureWorldInfo) return;
    if (!Array.isArray(entries)) return;
    const map = new Map();
    for (const entry of state.worldInfo) {
        const key = worldInfoKey(entry);
        if (key) map.set(key, entry);
    }
    for (const entry of entries) {
        const key = worldInfoKey(entry);
        if (key) map.set(key, entry);
    }
    state.worldInfo = [...map.values()];
}

function takeWorldInfo() {
    const entries = Array.isArray(state.worldInfo) ? state.worldInfo : [];
    state.worldInfo = [];
    if (!settings.captureWorldInfo) return null;
    return entries;
}

/* ------------------------------------------------------------------ */
/* 记录读写                                                            */
/* ------------------------------------------------------------------ */

function persistNow() {
    if (!settings?.persist) return;
    try {
        const packed = packPersist(state.records, {
            limit: Math.min(settings.maxRecords, PERSIST_MAX_RECORDS),
            maxBytes: PERSIST_MAX_BYTES,
        });
        if (packed) {
            localStorage.setItem(STORAGE_KEY, packed);
            state.persistFailed = false;
        } else {
            localStorage.removeItem(STORAGE_KEY);
        }
    } catch (error) {
        state.persistFailed = true;
        console.warn('[PromptMonitor] 持久化失败（多半是 localStorage 配额），本次不保存', error);
    }
}

function schedulePersist() {
    if (!settings?.persist) return;
    clearTimeout(state.persistTimer);
    state.persistTimer = setTimeout(persistNow, 400);
}

function loadPersisted() {
    if (!settings?.persist) return;
    try {
        const text = localStorage.getItem(STORAGE_KEY);
        if (!text) return;
        const records = trimRecords(unpackPersist(text), settings.maxRecords);
        state.records = records;
        state.selectedId = records[0]?.id ?? null;
        if (records.length) console.info(`[PromptMonitor] 已从浏览器恢复 ${records.length} 条记录`);
    } catch (error) {
        console.warn('[PromptMonitor] 读取持久化记录失败', error);
    }
}

function pushRecord(record) {
    let next = record;
    const words = parseRedactWords(settings.redactWords);
    if (words.length) next = redactRecord(next, words);
    state.records = trimRecords([next, ...state.records], settings.maxRecords);
    if (state.selectedId == null) state.selectedId = next.id;
    schedulePersist();
    if (state.panelOpen) render();
}

function updateRecord(record) {
    const index = state.records.findIndex(item => item.id === record.id);
    if (index < 0) return;
    const next = settings.redactWords.trim() ? redactRecord(record, parseRedactWords(settings.redactWords)) : record;
    state.records[index] = next;
    schedulePersist();
    if (state.panelOpen) render();
}

function consumeGen() {
    const gen = state.gen;
    state.gen = null;
    if (!gen || now() - gen.at > PENDING_TTL_MS) return null;
    return gen;
}

function takePending(kind, via = '') {
    const pending = state.pending;
    // 只有种类匹配才清空：否则一个 text 请求会把 chat 的 pending 顺手抹掉，
    // 下一毫秒真正的 chat 请求就只能记成「旁路」了。
    if (!pending || pending.kind !== kind) return null;
    state.pending = null;
    if (now() - pending.at > PENDING_TTL_MS) return null;
    const record = state.records.find(item => item.id === pending.id) || null;
    logEvent('TAKE_PENDING', `${via} kind=${kind} -> ${record?.id ?? 'null'}`);
    return record;
}

function baseRecordInput(extra = {}) {
    return {
        at: now(),
        character: currentCharacter(),
        userName: currentUserName(),
        chatId: currentChatId(),
        model: currentModel(),
        source: currentSource(),
        worldInfo: takeWorldInfo(),
        ...extra,
    };
}

/* ------------------------------------------------------------------ */
/* 宿主事件                                                            */
/* ------------------------------------------------------------------ */

function onGenerationStarted(type, options, dryRun) {
    if (!isCapturing() || dryRun) return;
    state.gen = { type: String(type || 'unknown'), at: now() };
    state.worldInfo = [];
    logEvent('GENERATION_STARTED', `type=${type}`);
}

async function onChatPromptReady(eventData) {
    if (!isCapturing() || !eventData || eventData.dryRun) return;
    const chat = Array.isArray(eventData.chat) ? eventData.chat : null;
    if (!chat) return;

    const gen = consumeGen();
    const blocks = await readItemization(chat);
    const record = buildRecord(baseRecordInput({
        kind: 'chat',
        genType: gen?.type || 'raw',
        chat: clone(chat) || [],
        blocks,
    }));
    pushRecord(record);
    state.pending = { id: record.id, at: record.at, kind: 'chat' };
    logEvent('PROMPT_READY', `chat=${chat.length} blocks=${blocks?.length ?? 0} gen=${gen?.type || 'raw'} -> ${record.id}`);
}

function onTextPromptReady(eventData) {
    if (!isCapturing() || !eventData || eventData.dryRun) return;
    const text = typeof eventData.prompt === 'string' ? eventData.prompt : '';
    if (!text) return;

    const gen = consumeGen();
    const record = buildRecord(baseRecordInput({
        kind: 'text',
        genType: gen?.type || 'raw',
        text,
    }));
    pushRecord(record);
    state.pending = { id: record.id, at: record.at, kind: 'text' };
}

function onChatSettingsReady(generateData) {
    if (!isCapturing() || !generateData || typeof generateData !== 'object') return;
    const body = clone(generateData) || {};
    logEvent('SETTINGS_READY', `pending=${state.pending?.id ?? 'none'} messages=${Array.isArray(body.messages) ? body.messages.length : '?'}`);
    // 与旁路包装走同一个入口：两条发送路径都会配对 pending，并用正文核对防止安错
    captureSend(body, 'chat', 'settings_ready');
}

function onTextRequestReady(generateData, dryRun) {
    if (!isCapturing() || dryRun || !generateData || typeof generateData !== 'object') return;
    const body = clone(generateData) || {};
    logEvent('AFTER_DATA', `pending=${state.pending?.id ?? 'none'}`);
    captureSend(body, 'text', 'after_data');
}

/** 这条请求是不是已经被写进最近一条记录了（两条发送路径都可能触发） */
function duplicateOfRecent(body, kind) {
    const latest = state.records.find(record => !record.sample && now() - record.at < 5000);
    if (!latest || !latest.request) return false;
    if (latest.kind !== kind) return false;
    return requestMatchesPrompt(latest, body);
}

/**
 * 统一的「请求真正发出去」入口。
 *
 * 两条来源：
 *   1) CHAT_COMPLETION_SETTINGS_READY / GENERATE_AFTER_DATA（sendOpenAIRequest 路径）
 *   2) ChatCompletionService.sendRequest 的旁路包装 —— **ST 1.18 在连接配置档
 *      绑定预设时，主聊天走的是这条路，不派发 1)**。
 * 所以先尝试把请求体补到刚才那条「提示词记录」上；对不上才当旁路调用单独记。
 */
function captureSend(body, kind, via = 'bypass') {
    if (!isCapturing() || !body || typeof body !== 'object') return;

    const pending = takePending(kind, via);
    if (pending) {
        if (requestMatchesPrompt(pending, body)) {
            updateRecord(withRequest(pending, body));
            logEvent('ATTACH_REQUEST', `${pending.id} <- ${via}`);
            return;
        }
        // 不是这一轮的请求：把 pending 放回去，等真正的发送
        state.pending = { id: pending.id, at: pending.at, kind };
        logEvent('PENDING_MISMATCH', `${via} pending=${pending.id}`);
    }

    if (!settings.captureBypass) return;
    if (duplicateOfRecent(body, kind)) {
        logEvent('SKIP_DUPLICATE', via);
        return;
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const text = typeof body.prompt === 'string' ? body.prompt : '';
    if (kind === 'chat' && messages.length === 0) return;
    if (kind !== 'chat' && !text) return;

    const record = buildRecord(baseRecordInput({
        kind: kind === 'text' ? 'text' : 'chat',
        genType: 'bypass',
        chat: kind === 'chat' ? messages : [],
        text: kind === 'text' ? text : undefined,
        requestBody: body,
        note: '旁路调用：由扩展直接走 ST 的后端转发（不派发提示词事件），只能记录请求体。',
    }));
    pushRecord(record);
    logEvent('BYPASS_RECORD', `${kind} messages=${messages.length} text=${text.length}`);
}

function findOpenRecord() {
    // 只认「最新的一条正常记录」：如果它已经有回复，就到此为止。
    // 否则一旦同一轮既触发 GENERATION_ENDED 又触发 MESSAGE_RECEIVED，
    // 第二遍会顺着往下把同一条回复安到更早的旧记录上。
    for (const record of state.records) {
        if (record.sample) continue;
        if (record.genType === 'bypass') continue;
        if (now() - record.at > REPLY_TTL_MS) return null;
        return record.reply ? null : record;
    }
    return null;
}

function attachReply(messageId) {
    if (!isCapturing() || !settings.captureReply) return;
    const chat = freshContext()?.chat;
    if (!Array.isArray(chat)) return;
    const index = Number(messageId);
    if (!Number.isInteger(index) || index < 0 || index >= chat.length) return;
    if (index !== chat.length - 1) return;

    const message = chat[index];
    if (!message || message.is_user) return;
    const text = String(message.mes ?? message.message ?? '');
    if (!text.trim()) return;

    const record = findOpenRecord();
    if (!record) return;
    if (record.reply?.messageId === index) return;
    updateRecord(withReply(record, { text, at: now(), messageId: index }));
}

function onGenerationEnded(chatLength) {
    attachReply(Number(chatLength) - 1);
}

function onMessageEvent(messageId, type) {
    // 聊天加载时宿主会为开场白发 MESSAGE_RECEIVED(0, 'first_message')。
    // 那不是「这一轮的回复」，不能拿去填给上一条还没回复的旧记录。
    if (type === 'first_message') return;
    attachReply(Number(messageId));
}

function hookEvents() {
    const eventSource = ctx?.eventSource;
    if (!eventSource || typeof eventSource.on !== 'function') {
        console.warn('[PromptMonitor] 宿主没有 eventSource，无法捕获');
        return;
    }
    const eventTypes = ctx?.eventTypes || {};
    const on = (key, handler) => {
        const name = eventTypes[key] || EVENT_FALLBACK[key];
        if (!name) return;
        eventSource.on(name, safe(handler, key));
    };

    on('GENERATION_STARTED', onGenerationStarted);
    on('CHAT_COMPLETION_PROMPT_READY', onChatPromptReady);
    on('CHAT_COMPLETION_SETTINGS_READY', onChatSettingsReady);
    on('GENERATE_AFTER_COMBINE_PROMPTS', onTextPromptReady);
    on('GENERATE_AFTER_DATA', onTextRequestReady);
    on('WORLD_INFO_ACTIVATED', onWorldInfoActivated);
    on('GENERATION_ENDED', onGenerationEnded);
    on('MESSAGE_RECEIVED', onMessageEvent);
    on('MESSAGE_UPDATED', onMessageEvent);
}

/**
 * 旁路包装：扩展直接调 `ChatCompletionService.processRequest` 时，ST 只走
 * `/api/backends/chat-completions/generate`，**不派发任何提示词事件**，钩子天生看不见。
 * 在类上包一层只读观察（与 AstrBot 监视器包 provider.text_chat 同一思路）。
 * 约定：幂等、只读入参、异常原样抛出、绝不改返回值。
 */
function wrapBypassCapture() {
    const targets = [
        { cls: ctx?.ChatCompletionService, kind: 'chat' },
        { cls: ctx?.TextCompletionService, kind: 'text' },
    ];
    for (const { cls, kind } of targets) {
        if (!cls || typeof cls.sendRequest !== 'function' || cls.promptMonitorWrapped) continue;
        const original = cls.sendRequest;
        const wrapped = function wrappedSendRequest(data) {
            try {
                logEvent('SEND_REQUEST', `kind=${kind} pending=${state.pending?.id ?? 'none'}`);
                captureSend(clone(data), kind, 'sendRequest');
            } catch (error) {
                console.warn('[PromptMonitor] 旁路捕获失败（已忽略，不影响请求）', error);
            }
            return original.apply(this, arguments);
        };
        try {
            cls.sendRequest = wrapped;
            cls.promptMonitorWrapped = true;
        } catch (error) {
            console.debug('[PromptMonitor] 无法包装 sendRequest，旁路调用将不可见', error);
        }
    }
}

/* ------------------------------------------------------------------ */
/* 设置面板                                                            */
/* ------------------------------------------------------------------ */

const SETTINGS_HTML = `
<div id="pm_settings" class="extension_container pm-settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <span class="flex-container alignItemsCenter flexGap5 flexGrow">
                <b>提示词监视器</b>
                <i class="fa-solid fa-magnifying-glass-chart pm-settings-icon"></i>
            </span>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <small>把每一轮真正发给模型的提示词留下来：构成分块 / 最终消息 / 请求体 / 世界书命中 / 对比。只读观察，不改请求。</small>
            <label class="checkbox_label" for="pm_enabled"><input id="pm_enabled" type="checkbox"><span>启用捕获</span></label>
            <label class="checkbox_label" for="pm_capture_reply"><input id="pm_capture_reply" type="checkbox"><span>记录模型回复</span></label>
            <label class="checkbox_label" for="pm_capture_world"><input id="pm_capture_world" type="checkbox"><span>记录世界书命中</span></label>
            <label class="checkbox_label" for="pm_capture_bypass"><input id="pm_capture_bypass" type="checkbox"><span>记录旁路调用（扩展直接调 ST 后端）</span></label>
            <label class="checkbox_label" for="pm_persist"><input id="pm_persist" type="checkbox"><span>持久化到浏览器（刷新后仍在）</span></label>
            <div class="flex-container flexGap5 alignItemsCenter pm-settings-row">
                <span>最多保留</span>
                <input id="pm_max_records" type="number" class="text_pole" min="1" max="200" step="1">
                <span>条</span>
            </div>
            <div class="flex-container flexGap5 alignItemsCenter pm-settings-row">
                <span>隐藏词</span>
                <input id="pm_redact_words" type="text" class="text_pole" placeholder="用逗号分隔，捕获时替换为 ***">
            </div>
            <div class="pm-settings-actions">
                <button id="pm_open_settings" type="button" class="menu_button menu_button_icon">
                    <i class="fa-solid fa-magnifying-glass-chart"></i><span>打开监视器</span>
                </button>
            </div>
            <small id="pm_settings_hint" class="pm-settings-hint"></small>
        </div>
    </div>
</div>`;

function syncSettingsUi() {
    const setChecked = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.checked = !!value;
    };
    setChecked('pm_enabled', settings.enabled);
    setChecked('pm_capture_reply', settings.captureReply);
    setChecked('pm_capture_world', settings.captureWorldInfo);
    setChecked('pm_capture_bypass', settings.captureBypass);
    setChecked('pm_persist', settings.persist);
    const max = document.getElementById('pm_max_records');
    if (max) max.value = String(settings.maxRecords);
    const redact = document.getElementById('pm_redact_words');
    if (redact) redact.value = settings.redactWords;
    const hint = document.getElementById('pm_settings_hint');
    if (hint) {
        hint.textContent = settings.persist
            ? `已开启持久化：最近 ${PERSIST_MAX_RECORDS} 条会写进浏览器 localStorage（含完整提示词）。${state.persistFailed ? '上次写入失败，多半是配额不足。' : ''}`
            : '持久化关闭：记录只在当前页面内存里。';
    }
}

function updateSettings(patch) {
    const previous = settings;
    settings = sanitizeSettings({ ...settings, ...patch });
    ctx.extensionSettings[MODULE_NAME] = settings;
    ctx.saveSettingsDebounced?.();

    if (settings.maxRecords !== previous.maxRecords) {
        state.records = trimRecords(state.records, settings.maxRecords);
    }
    if (settings.persist !== previous.persist) {
        if (settings.persist) {
            schedulePersist();
            syncSettingsUi();
        } else {
            try {
                localStorage.removeItem(STORAGE_KEY);
            } catch {
                // ignore
            }
        }
    }
    syncSettingsUi();
    if (state.panelOpen) render();
}

function bindSettings() {
    const bind = (id, type, handler) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener(type, () => handler(el));
    };

    bind('pm_enabled', 'change', el => updateSettings({ enabled: el.checked }));
    bind('pm_capture_reply', 'change', el => updateSettings({ captureReply: el.checked }));
    bind('pm_capture_world', 'change', el => updateSettings({ captureWorldInfo: el.checked }));
    bind('pm_capture_bypass', 'change', el => updateSettings({ captureBypass: el.checked }));
    bind('pm_persist', 'change', el => updateSettings({ persist: el.checked }));
    bind('pm_max_records', 'change', el => updateSettings({ maxRecords: el.value }));
    bind('pm_redact_words', 'change', el => updateSettings({ redactWords: el.value }));

    document.getElementById('pm_open_settings')?.addEventListener('click', () => openPanel());
}

function addSettingsBlock() {
    const tryInject = () => {
        const host = document.getElementById('extensions_settings');
        if (!host || document.getElementById('pm_settings')) return true;
        host.insertAdjacentHTML('beforeend', SETTINGS_HTML);
        bindSettings();
        syncSettingsUi();
        return true;
    };
    if (tryInject()) return;
    let tries = 0;
    const timer = setInterval(() => {
        tries++;
        if (tryInject() || tries > 40) clearInterval(timer);
    }, 250);
}

/* ------------------------------------------------------------------ */
/* 魔法棒菜单入口                                                      */
/* ------------------------------------------------------------------ */

function addWandMenuButton() {
    const tryInject = () => {
        const menu = document.getElementById('extensionsMenu');
        if (!menu || document.getElementById('pm_wand_container')) return true;

        const container = document.createElement('div');
        container.id = 'pm_wand_container';
        container.className = 'extension_container';

        const icon = document.createElement('div');
        icon.id = 'pm_wand';
        icon.className = 'fa-solid fa-magnifying-glass-chart extensionsMenuExtensionButton';
        icon.title = '提示词监视器';
        icon.dataset.i18n = '[title]提示词监视器';
        icon.addEventListener('click', () => openPanel());

        container.appendChild(icon);
        menu.appendChild(container);
        return true;
    };
    if (tryInject()) return;
    let tries = 0;
    const timer = setInterval(() => {
        tries++;
        if (tryInject() || tries > 40) clearInterval(timer);
    }, 500);
}

/* ------------------------------------------------------------------ */
/* 面板                                                                */
/* ------------------------------------------------------------------ */

function visibleRecords() {
    if (!state.chatFilter) return state.records;
    const chatId = currentChatId();
    if (!chatId) return state.records;
    return state.records.filter(record => record.chatId === chatId);
}

function signal(text) {
    const status = document.getElementById('pm_status');
    if (!status) return;
    status.textContent = text;
    status.hidden = false;
    clearTimeout(state.statusTimer);
    state.statusTimer = setTimeout(() => {
        status.hidden = true;
        status.textContent = '';
    }, 2600);
}

function selectTab(tabId) {
    state.tab = tabId;
    const detail = document.getElementById('pm_detail');
    if (!detail) return;
    detail.querySelectorAll('.pm-tab').forEach(button => {
        const isActive = button.dataset.tab === tabId;
        button.classList.toggle('pm-tab-active', isActive);
        button.setAttribute('aria-selected', isActive ? 'true' : 'false');
        button.setAttribute('tabindex', isActive ? '0' : '-1');
    });
    detail.querySelectorAll('.pm-panel').forEach(panel => {
        panel.hidden = panel.dataset.panel !== tabId;
    });
}

function render() {
    const layer = document.getElementById(PANEL_ID);
    if (!layer || layer.hidden) return;

    const records = visibleRecords();
    const list = document.getElementById('pm_list');
    const detail = document.getElementById('pm_detail');
    if (!list || !detail) return;

    list.innerHTML = renderList(records, { selectedId: state.selectedId });

    const count = document.getElementById('pm_count');
    if (count) count.textContent = records.length ? `${records.length} 条` : '空';
    const filter = document.getElementById('pm_filter');
    if (filter) {
        filter.classList.toggle('pm_filter-on', state.chatFilter);
        filter.setAttribute('aria-pressed', state.chatFilter ? 'true' : 'false');
        filter.textContent = state.chatFilter ? '只看本对话 ✓' : '只看本对话';
    }
    const pause = document.getElementById('pm_pause');
    if (pause) pause.textContent = state.paused ? '继续捕获' : '暂停捕获';

    if (records.length === 0) {
        state.selectedId = null;
        detail.innerHTML = renderEmpty({ paused: state.paused });
        return;
    }

    let selected = records.find(record => record.id === state.selectedId);
    if (!selected) {
        selected = records[0];
        state.selectedId = selected.id;
    }
    const previous = findPrevious(records, selected);
    detail.innerHTML = renderDetail(selected, { previous, tab: state.tab, order: state.blockOrder });
}

function ensurePanel() {
    if (document.getElementById(PANEL_ID)) return;

    const layer = document.createElement('div');
    layer.id = PANEL_ID;
    layer.className = 'pm_layer';
    layer.hidden = true;
    layer.dataset.view = 'list';
    layer.innerHTML = `
        <div class="pm_shell" role="dialog" aria-modal="true" aria-label="提示词监视器">
            <header class="pm_head">
                <button id="pm_back" type="button" class="pm_back" title="返回列表" aria-label="返回列表">
                    <i class="fa-solid fa-arrow-left"></i>
                </button>
                <span class="pm_title"><i class="fa-solid fa-magnifying-glass-chart"></i> 提示词监视器</span>
                <span id="pm_count" class="pm_count">空</span>
                <button id="pm_filter" type="button" class="pm-chip pm_filter" aria-pressed="false">只看本对话</button>
                <span id="pm_status" class="pm_status" hidden></span>
                <span class="pm_spacer"></span>
                <button id="pm_close" type="button" class="pm_close" title="关闭" aria-label="关闭">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </header>
            <div class="pm_body">
                <aside class="pm_side"><div id="pm_list" class="pm_list"></div></aside>
                <main id="pm_detail" class="pm_detail"></main>
            </div>
            <footer class="pm_foot">
                <button id="pm_pause" type="button" class="menu_button">暂停捕获</button>
                <button id="pm_sample" type="button" class="menu_button">示例记录</button>
                <button id="pm_clear" type="button" class="menu_button">清空</button>
                <button id="pm_export" type="button" class="menu_button">导出 JSON</button>
                <button id="pm_copy" type="button" class="menu_button">复制当前</button>
            </footer>
        </div>`;
    document.body.appendChild(layer);

    document.getElementById('pm_close')?.addEventListener('click', closePanel);
    document.getElementById('pm_back')?.addEventListener('click', () => {
        layer.dataset.view = 'list';
    });

    document.getElementById('pm_filter')?.addEventListener('click', () => {
        state.chatFilter = !state.chatFilter;
        render();
    });

    document.getElementById('pm_pause')?.addEventListener('click', () => {
        state.paused = !state.paused;
        render();
        signal(state.paused ? '已暂停捕获（现有记录不会丢）。' : '已继续捕获。');
    });

    document.getElementById('pm_sample')?.addEventListener('click', addSampleRecord);
    document.getElementById('pm_clear')?.addEventListener('click', clearRecords);
    document.getElementById('pm_export')?.addEventListener('click', exportRecords);
    document.getElementById('pm_copy')?.addEventListener('click', copySelected);

    document.getElementById('pm_list')?.addEventListener('click', event => {
        const item = event.target.closest?.('[data-id]');
        if (!item) return;
        state.selectedId = Number(item.dataset.id);
        state.tab = 'blocks';
        layer.dataset.view = 'detail';
        render();
    });

    document.getElementById('pm_detail')?.addEventListener('click', event => {
        const tab = event.target.closest?.('[data-tab]');
        if (tab) {
            selectTab(tab.dataset.tab);
            return;
        }
        const action = event.target.closest?.('[data-pm]')?.dataset?.pm;
        if (action === 'sort-tokens') {
            state.blockOrder = state.blockOrder === 'tokens' ? 'source' : 'tokens';
            render();
            return;
        }
        if (action === 'expand-all' || action === 'collapse-all') {
            const open = action === 'expand-all';
            document.querySelectorAll('#pm_detail .pm-blocks details, #pm_detail .pm-wi').forEach(node => {
                node.open = open;
            });
        }
    });

    layer.addEventListener('click', event => {
        if (event.target === layer) closePanel();
    });

    layer.addEventListener('keydown', event => {
        if (event.key === 'Escape') closePanel();
    });

    // 面板里的焦点通常不在 layer 上（点按钮会移动焦点），所以 Esc 要在文档级兜一层
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && state.panelOpen) closePanel();
    });
}

function openPanel() {
    ensurePanel();
    const layer = document.getElementById(PANEL_ID);
    if (!layer) return;
    state.panelOpen = true;
    layer.hidden = false;
    layer.dataset.view = 'list';
    render();
    document.getElementById('pm_close')?.focus?.();
}

function closePanel() {
    const layer = document.getElementById(PANEL_ID);
    if (!layer) return;
    layer.hidden = true;
    state.panelOpen = false;
}

function addSampleRecord() {
    state.records = state.records.filter(record => !record.sample);
    const sample = buildSampleRecord({
        character: currentCharacter() || '示例角色',
        userName: currentUserName() || '你',
        chatId: currentChatId(),
        model: currentModel() || 'gpt-4o-mini',
        source: currentSource() || 'openai',
    });
    pushRecord(sample);
    state.selectedId = sample.id;
    state.tab = 'blocks';
    const layer = document.getElementById(PANEL_ID);
    if (layer) layer.dataset.view = 'detail';
    render();
    signal('已生成示例记录（不是真实请求）。');
}

function clearRecords() {
    const button = document.getElementById('pm_clear');
    if (!state.clearArmed) {
        state.clearArmed = true;
        if (button) button.textContent = '再点一次清空';
        signal('清空不可撤销：再点一次才会真删。');
        clearTimeout(state.clearTimer);
        state.clearTimer = setTimeout(() => {
            state.clearArmed = false;
            if (button) button.textContent = '清空';
        }, 3200);
        return;
    }

    clearTimeout(state.clearTimer);
    state.clearArmed = false;
    if (button) button.textContent = '清空';
    state.records = [];
    state.selectedId = null;
    persistNow();
    render();
    signal('已清空所有记录。');
}

function exportRecords() {
    const records = visibleRecords();
    if (records.length === 0) {
        signal('没有可导出的记录。');
        return;
    }
    try {
        const blob = new Blob([buildExportJson(records)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `prompt-monitor-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15)}.json`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        signal(`已导出 ${records.length} 条记录。`);
    } catch (error) {
        console.warn('[PromptMonitor] 导出失败', error);
        signal('导出失败，看控制台。');
    }
}

async function copySelected() {
    const records = visibleRecords();
    const record = records.find(item => item.id === state.selectedId) || records[0];
    if (!record) {
        signal('还没有可复制的记录。');
        return;
    }
    let text;
    try {
        text = JSON.stringify(record, null, 2);
    } catch {
        signal('序列化失败。');
        return;
    }
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const area = document.createElement('textarea');
            area.value = text;
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            document.execCommand('copy');
            area.remove();
        }
        signal('已复制当前记录的 JSON。');
    } catch (error) {
        console.warn('[PromptMonitor] 复制失败', error);
        signal('复制失败（浏览器不允许）。');
    }
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

function boot() {
    if (state.booted) return;
    const context = globalThis.SillyTavern?.getContext?.();
    if (!context) {
        bootRetries++;
        if (bootRetries < 40) setTimeout(boot, 250);
        else console.warn('[PromptMonitor] 找不到 SillyTavern 上下文，扩展未启动');
        return;
    }

    ctx = context;
    settings = sanitizeSettings(ctx.extensionSettings?.[MODULE_NAME]);
    ctx.extensionSettings[MODULE_NAME] = settings;

    loadPersisted();
    addSettingsBlock();
    addWandMenuButton();
    hookEvents();
    wrapBypassCapture();
    loadHostOpenai();

    state.booted = true;
    console.info(`[PromptMonitor] 提示词监视器 v${VERSION} 已就绪（只读观察，不改请求）`);

    // 给调试/自动化用的小把手：不写宿主任何状态
    globalThis.PromptMonitor = Object.freeze({
        version: VERSION,
        open: openPanel,
        close: closePanel,
        sample: addSampleRecord,
        /** 取一条完整记录（调试/自动化用；返回深拷贝，改它不影响面板） */
        record: (id) => {
            const found = state.records.find(record => String(record.id) === String(id));
            if (!found) return null;
            try {
                return JSON.parse(JSON.stringify(found));
            } catch {
                return null;
            }
        },
        records: () => state.records.map(record => ({
            id: record.id,
            at: record.at,
            genType: record.genType,
            kind: record.kind,
            status: record.status,
            blockStatus: record.prompt?.blockStatus ?? null,
            blocks: Array.isArray(record.prompt?.blocks) ? record.prompt.blocks.length : 0,
            messages: record.prompt?.messages?.length || 0,
            hasRequest: !!record.request,
            hasReply: !!record.reply,
            tokens: record.prompt?.tokens || 0,
            time: formatTime(record.at),
            typeLabel: typeLabel(record.genType),
        })),
        state: () => ({ paused: state.paused, chatFilter: state.chatFilter, blockOrder: state.blockOrder, persist: !!settings.persist, maxRecords: settings.maxRecords }),
        /** 最近事件流水：排查「这一轮为什么没记上 / 记了两条」 */
        debug: () => state.eventLog.map(entry => ({ ...entry })),
    });
}

boot();

export { VERSION };
