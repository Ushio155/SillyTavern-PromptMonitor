/**
 * 提示词监视器 · 纯函数层（零 import）
 * =====================================================================
 * 这一层只做「数据整形」，不碰 DOM、不碰宿主：
 *   - 记录怎么建（buildRecord）、请求体怎么拆（buildRequest）
 *   - 分块（promptManager 的 itemization）和消息能不能对上（normalizeBlocks）
 *   - 两轮/两阶段的消息差异（diffMessages）
 *   - 列表摘要、时间/字符/token 估算、脱敏、持久化打包
 *
 * 为什么要单独一层：Node 里可以直接 import 同一份源码跑离线回归（见
 * `.promptmon-test/trace.test.mjs`），不需要浏览器、不需要 mock 酒馆。
 */

export const MODULE_NAME = 'PromptMonitor';
export const STORAGE_KEY = 'PromptMonitor:records:v1';
export const PERSIST_VERSION = 1;

/** 记录条数硬上限（设置里也按这个夹） */
export const MAX_RECORDS_LIMIT = 200;
/** 持久化只留最近这么多条：localStorage 有 5MB 量级的配额 */
export const PERSIST_MAX_RECORDS = 10;
/** 持久化单份 JSON 的字节上限（按 UTF-8 字节算，中文 3 字节/字） */
export const PERSIST_MAX_BYTES = 1_500_000;

/**
 * 默认设置。**只补缺失字段，绝不覆盖已存值**（CardLore 技术总结 §2.4 的教训：
 * `Object.assign(target, DEFAULTS, target)` 里第三个参数就是 target，是空操作）。
 */
export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    maxRecords: 20,
    captureReply: true,
    captureWorldInfo: true,
    captureBypass: true,
    persist: false,
    redactWords: '',
});

/** 生成类型 → 列表徽标文案 */
export const GEN_TYPE_LABELS = Object.freeze({
    normal: '普通',
    continue: '继续',
    regenerate: '重新生成',
    swipe: '重 roll',
    impersonate: '扮演',
    quiet: '静默生成',
    first_message: '开场白',
    bypass: '旁路调用',
    raw: '直接调用',
    unknown: '未知来源',
});

/** 角色中文名 */
export const ROLE_LABELS = Object.freeze({
    system: '系统',
    user: '用户',
    assistant: '助手',
    tool: '工具',
    function: '函数',
});

/** promptManager 的 identifier → 中文块名。认不出来的原样显示 identifier。 */
export const BLOCK_LABELS = Object.freeze({
    main: '主提示词',
    worldInfoBefore: '世界书（角色前）',
    worldInfoAfter: '世界书（角色后）',
    charDescription: '角色描述',
    charPersonality: '角色人格',
    scenario: '场景',
    personaDescription: '用户人设',
    dialogueExamples: '示例对话',
    chatHistory: '对话历史',
    jailbreak: '越狱/后置指令',
    newChat: '新对话提示',
    newMainChat: '新对话提示',
    newGroupChat: '新群聊提示',
    newExampleChat: '示例对话提示',
    groupNudge: '群聊引导',
    quietPrompt: '静默提示',
    impersonate: '扮演提示',
    continueNudge: '继续提示',
    nudge: '提示注入',
    extensionPrompts: '扩展注入',
    nsfw: '辅助提示词',
    'worldInfoBefore-d': '世界书（深度注入）',
});

/**
 * 带下标的 identifier（ST 会把对话历史拆成 `chatHistory-0/1/2…`）按前缀认领。
 * 顺序有意义：先长前缀后短前缀。
 */
export const BLOCK_PREFIX_LABELS = Object.freeze([
    ['chatHistory', '对话历史'],
    ['worldInfo', '世界书'],
    ['extensionPrompts', '扩展注入'],
    ['personaDescription', '用户人设'],
]);

/* ------------------------------------------------------------------ */
/* 文本与估算                                                          */
/* ------------------------------------------------------------------ */

const HTML_ESCAPES = Object.freeze({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
});

/** HTML 转义。渲染层唯一允许的插值方式。 */
export function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);
}

/** 按 Unicode 码点数字符（for...of 不会把代理对拆成两个）。 */
export function countChars(text) {
    const value = String(text ?? '');
    let count = 0;
    for (const _ of value) count++;
    return count;
}

/**
 * 粗估 token：CJK 按 1 字 1 token，其余按 1/3.5。
 * 和 AstrBot 监视器同一套口径 —— 只用来排序和看体量，**不是精确值**。
 */
const CJK_RE = /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

export function estimateTokens(text) {
    const value = String(text ?? '');
    if (!value) return 0;
    let cjk = 0;
    let other = 0;
    for (const ch of value) {
        if (CJK_RE.test(ch)) cjk++;
        else other++;
    }
    return Math.ceil(cjk + other / 3.5);
}

/** 数字加千分位（不依赖 locale，测试里稳定）。 */
export function formatNumber(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '0';
    return Math.trunc(num).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 时间戳 → HH:MM:SS */
export function formatTime(ts) {
    const date = new Date(Number(ts) || 0);
    if (Number.isNaN(date.getTime())) return '--:--:--';
    const pad = n => String(n).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 毫秒 → 人类可读时长 */
export function formatDuration(ms) {
    if (ms === null || ms === undefined || ms === '') return '—';
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return '—';
    if (value < 1000) return `${Math.round(value)} ms`;
    if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
    return `${Math.floor(value / 60_000)} 分 ${Math.round((value % 60_000) / 1000)} 秒`;
}

/** 取首行做摘要；空白折叠成单空格。 */
export function firstLine(text, max = 90) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!value) return '';
    return countChars(value) > max ? `${value.slice(0, max)}…` : value;
}

/** 截断到 max 个码点（保留换行），用于预览。 */
export function clipText(text, max = 800) {
    const value = String(text ?? '');
    if (countChars(value) <= max) return value;
    return `${value.slice(0, max)}\n…（已截断，共 ${countChars(value)} 字）`;
}

/**
 * 把 chat 消息的 content 统一成可显示文本。
 * 兼容：字符串 / 多模态数组（text、image_url…）/ 对象 / 空。
 */
export function messageText(message) {
    const content = message?.content;
    if (typeof content === 'string') return content;
    if (content == null) return '';
    if (Array.isArray(content)) {
        const parts = [];
        for (const part of content) {
            if (part == null) continue;
            if (typeof part === 'string') {
                parts.push(part);
                continue;
            }
            if (typeof part.text === 'string') {
                parts.push(part.text);
                continue;
            }
            if (part.type === 'image_url' || part.image_url) {
                parts.push('[图片]');
                continue;
            }
            if (part.type === 'video_url' || part.video_url) {
                parts.push('[视频]');
                continue;
            }
            if (part.type === 'audio_url' || part.audio_url) {
                parts.push('[音频]');
                continue;
            }
            if (part.type) {
                parts.push(`[${part.type}]`);
                continue;
            }
            try {
                parts.push(JSON.stringify(part));
            } catch {
                parts.push('[附件]');
            }
        }
        return parts.join('\n');
    }
    if (typeof content === 'object') {
        try {
            return JSON.stringify(content);
        } catch {
            return '';
        }
    }
    return String(content);
}

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

/**
 * 只补缺失字段。stored 里的未知键保留（向前兼容），默认值不覆盖它。
 * @param {object} defaults
 * @param {any} stored
 */
export function mergeSettings(defaults, stored) {
    const base = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
    for (const key of Object.keys(defaults)) {
        if (base[key] === undefined) base[key] = defaults[key];
    }
    return base;
}

/** 把常见「假值」写法统一成布尔；缺省/空值用 fallback。 */
function toBool(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    if (value === false || value === 0 || value === '0' || value === 'false') return false;
    if (value === true || value === 1 || value === '1' || value === 'true') return true;
    return Boolean(value);
}

/** 把任意输入夹成合法设置。 */
export function sanitizeSettings(raw) {
    const merged = mergeSettings(DEFAULT_SETTINGS, raw);
    merged.enabled = toBool(merged.enabled, true);
    merged.captureReply = toBool(merged.captureReply, true);
    merged.captureWorldInfo = toBool(merged.captureWorldInfo, true);
    merged.captureBypass = toBool(merged.captureBypass, true);
    // persist 只认真正的 true：把完整提示词写进 localStorage 是敏感操作，
    // 不接受 'yes' / 1 这种"看起来像开"的值。
    merged.persist = merged.persist === true;

    let max = Math.trunc(Number(merged.maxRecords));
    if (!Number.isFinite(max)) max = DEFAULT_SETTINGS.maxRecords;
    merged.maxRecords = Math.min(MAX_RECORDS_LIMIT, Math.max(1, max));

    merged.redactWords = String(merged.redactWords ?? '').slice(0, 2000);
    return merged;
}

/** 逗号/换行分隔的隐藏词 → 去重数组 */
export function parseRedactWords(value) {
    const words = String(value ?? '')
        .split(/[,，\n]/)
        .map(word => word.trim())
        .filter(Boolean);
    return [...new Set(words)].slice(0, 50);
}

/** 文本替换（捕获时执行，页面里不会出现原文）。 */
export function redact(text, words) {
    let value = String(text ?? '');
    if (!Array.isArray(words) || words.length === 0) return value;
    for (const word of words) {
        if (!word) continue;
        value = value.split(word).join('***');
    }
    return value;
}

/**
 * 深走记录，把所有字符串里的隐藏词替换掉。
 * 原始 JSON 也走这条路 —— 否则「原始 JSON」标签会把敏感词漏回来。
 * 返回新对象，不改入参。
 */
export function redactRecord(record, words) {
    if (!Array.isArray(words) || words.length === 0) return record;
    const walk = (value, depth) => {
        if (depth > 16) return value;
        if (typeof value === 'string') return redact(value, words);
        if (Array.isArray(value)) return value.map(item => walk(item, depth + 1));
        if (value && typeof value === 'object') {
            const out = {};
            for (const [key, item] of Object.entries(value)) {
                // 指纹是「请求归属」用的，不参与脱敏：否则隐藏词碰巧出现在十六进制里会把配对弄坏
                if (key === 'fingerprint') {
                    out[key] = item;
                    continue;
                }
                out[key] = walk(item, depth + 1);
            }
            return out;
        }
        return value;
    };
    return walk(record, 0);
}

/* ------------------------------------------------------------------ */
/* 消息 / 分块 / 请求体                                                */
/* ------------------------------------------------------------------ */

export function normalizeMessages(chat) {
    const list = Array.isArray(chat) ? chat : [];
    return list.map((message, index) => {
        const text = messageText(message);
        return {
            index,
            role: String(message?.role || 'unknown'),
            name: String(message?.name || ''),
            text,
            chars: countChars(text),
            tokens: estimateTokens(text),
            toolCalls: Array.isArray(message?.tool_calls) ? message.tool_calls.length : 0,
            hasReasoning: typeof message?.reasoning === 'string' && message.reasoning.length > 0,
        };
    });
}

export function sumChars(messages) {
    return (Array.isArray(messages) ? messages : []).reduce((total, m) => total + (Number(m?.chars) || 0), 0);
}

export function sumTokens(messages) {
    return (Array.isArray(messages) ? messages : []).reduce((total, m) => total + (Number(m?.tokens) || 0), 0);
}

function joinRoleText(items, role) {
    return items
        .filter(item => item.role === role)
        .map(item => item.text)
        .join('\n');
}

function pairwiseMatches(blocks, messages) {
    if (blocks.length !== messages.length) return false;
    for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].role !== messages[i].role) return false;
        if (blocks[i].text.slice(0, 80) !== messages[i].text.slice(0, 80)) return false;
    }
    return true;
}

/**
 * 判断宿主给的「分块」能不能和本轮 chat 对上。
 *
 * 为什么要判：`promptManager.messages` 是**全局最后一个** chatCompletion 的分块，
 * 而 `CHAT_COMPLETION_PROMPT_READY` 也可能来自 `generateRaw`（扩展自己塞 messages，
 * 根本不经过提示词构建）。不核对就会把上一轮的块冒充成本轮 —— 那时页面会一本正经地说错话。
 *
 * @returns {{status:'exact'|'squashed'|'mismatch'|'empty', blocks:object[]}}
 */
export function normalizeBlocks(rawBlocks, chat) {
    const blocks = (Array.isArray(rawBlocks) ? rawBlocks : [])
        .map(block => {
            const text = messageText({ content: block?.content });
            return {
                identifier: String(block?.identifier || ''),
                role: String(block?.role || 'unknown'),
                text,
                chars: countChars(text),
                tokens: Number.isFinite(block?.tokens) ? Number(block.tokens) : estimateTokens(text),
                toolCalls: 0,
            };
        })
        .filter(block => block.text.length > 0 || block.identifier);

    const messages = normalizeMessages(chat);
    const nonEmptyBlocks = blocks.filter(block => block.text.length > 0);

    if (nonEmptyBlocks.length === 0) return { status: 'empty', blocks };

    if (pairwiseMatches(nonEmptyBlocks, messages.filter(m => m.text.length > 0))) {
        return { status: 'exact', blocks };
    }

    // 开了「合并连续系统提示」(squash_system_messages) 时，构建期是 N 个 system 块，
    // 发送前被并成 1 条 —— 非 system 部分仍一一对应、system 拼起来相同就认。
    // 前提是**角色集合一致**：否则「少了一整条 assistant 消息」也会被误判成 squash。
    const blockRoles = new Set(nonEmptyBlocks.map(block => block.role));
    const messageRoles = new Set(messages.filter(m => m.text.length > 0).map(m => m.role));
    const sameRoles = blockRoles.size === messageRoles.size
        && [...blockRoles].every(role => messageRoles.has(role));

    if (sameRoles) {
        let squashedOk = true;
        for (const role of blockRoles) {
            if (role === 'system') continue;
            if (!pairwiseMatches(nonEmptyBlocks.filter(b => b.role === role), messages.filter(m => m.role === role && m.text.length > 0))) {
                squashedOk = false;
                break;
            }
        }
        if (squashedOk && joinRoleText(nonEmptyBlocks, 'system') === joinRoleText(messages, 'system')) {
            return { status: 'squashed', blocks };
        }
    }

    return { status: 'mismatch', blocks };
}

function formatParamValue(value) {
    if (value === undefined) return null;
    if (value === null) return 'null';
    if (typeof value === 'string') return countChars(value) > 200 ? `${value.slice(0, 200)}…` : value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) {
        if (value.length > 0 && typeof value[0] === 'object') return `[${value.length} 项]`;
        const text = value.join(', ');
        return countChars(text) > 200 ? `${text.slice(0, 200)}…` : text;
    }
    if (typeof value === 'object') return `{${Object.keys(value).length} 个键}`;
    return String(value);
}

/** 请求体里除 messages 外的参数，拆成 [{key, value}] 给界面看。 */
export function pickParams(body) {
    if (!body || typeof body !== 'object') return [];
    const out = [];
    for (const key of Object.keys(body)) {
        if (key === 'messages') continue;
        const value = formatParamValue(body[key]);
        if (value === null) continue;
        out.push({ key, value });
    }
    return out;
}

/** 请求体 → 归一化结构（messages 供对比，raw 供「原始 JSON」）。 */
export function buildRequest(body) {
    const messages = normalizeMessages(body?.messages);
    return {
        params: pickParams(body),
        messages,
        chars: sumChars(messages),
        tokens: sumTokens(messages),
        raw: body && typeof body === 'object' ? body : {},
    };
}

/** 分块 identifier → 中文块名（未知的保留原名）。 */
export function blockLabel(identifier) {
    const value = String(identifier || '');
    if (!value) return '（未命名块）';
    if (BLOCK_LABELS[value]) return BLOCK_LABELS[value];
    for (const [prefix, label] of BLOCK_PREFIX_LABELS) {
        if (value.startsWith(prefix)) return label;
    }
    return value;
}

/* ------------------------------------------------------------------ */
/* 分块占比                                                            */
/* ------------------------------------------------------------------ */

/** 单个块占「分块合计」的比例（0..1）；合计无效时返回 null，交给渲染层显示「—」。 */
export function blockShare(tokens, totalTokens) {
    const value = Number(tokens) || 0;
    const total = Number(totalTokens) || 0;
    if (total <= 0) return null;
    return value / total;
}

/**
 * 分块占比汇总：同类块按中文块名并成一组（chatHistory-0/1/2… 只算「对话历史」一组），
 * 所以 143 条历史不会把顶部汇总撑成 143 行。
 * 排序：token 多的在前，同 token 保持首次出现的顺序（稳定）。
 *
 * @param {object[]} blocks 已归一化的分块（带 identifier / tokens）
 * @param {number} [totalTokens] 分母；缺省（或非正数）时用所有块 token 求和
 * @returns {{total:number, count:number, groups:{label:string,tokens:number,count:number,share:number|null}[]}}
 */
export function summarizeBlockShares(blocks, totalTokens) {
    const list = Array.isArray(blocks) ? blocks : [];
    const sum = list.reduce((acc, block) => acc + (Number(block?.tokens) || 0), 0);
    const given = Number(totalTokens);
    const total = Number.isFinite(given) && given > 0 ? given : sum;

    const groups = new Map();
    for (const block of list) {
        const label = blockLabel(block?.identifier);
        const entry = groups.get(label) || { label, tokens: 0, count: 0, order: groups.size };
        entry.tokens += Number(block?.tokens) || 0;
        entry.count += 1;
        groups.set(label, entry);
    }

    const sorted = [...groups.values()]
        .sort((left, right) => (left.tokens === right.tokens ? left.order - right.order : right.tokens - left.tokens))
        .map(({ order, ...group }) => ({ ...group, share: total > 0 ? group.tokens / total : null }));

    return { total, count: list.length, groups: sorted };
}

/* ------------------------------------------------------------------ */
/* 请求归属指纹                                                        */
/* ------------------------------------------------------------------ */

function hashString(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16);
}

/**
 * 消息指纹：只取正文前 120 字（**忽略 role**）。
 * 忽略 role 是刻意的：o1/gpt-5 一类来源会把 system 改写成 user，
 * 那是 ST 在发送前的正常改写，不能因此判成「另一份请求」。
 */
export function messageFingerprint(messages) {
    const list = Array.isArray(messages) ? messages : [];
    return `fp:${hashString(list.map(message => String(message.text || '').slice(0, 120)).join('\u0001'))}`;
}

/** 文本补全指纹：prompt 前 200 字。 */
export function textFingerprint(text) {
    return `fp:${hashString(String(text ?? '').trim().slice(0, 200))}`;
}

/**
 * 判断一份请求体是不是「刚才那条提示词记录」真正发出去的请求。
 *
 * 为什么需要：ST 1.18 在连接配置档（Connection Profile）绑定了预设时，
 * 主聊天会走 `ChatCompletionService.processRequest → sendRequest`，
 * **不派发** CHAT_COMPLETION_SETTINGS_READY。所以旁路包装成了主要来源。
 * 但旁路包装也会抓到扩展自己发的请求 —— 用指纹把它和主请求分开。
 *
 * 用指纹而不是直接比正文：**脱敏会把记录里的正文改成 `***`**，之后再比就永远
 * 对不上（真实踩过：打开隐藏词后，每条主请求都被额外记成一条旁路）。
 * 指纹在建记录时就算好、脱敏时跳过，两边都稳定。
 */
export function requestMatchesPrompt(record, body) {
    if (!record || !body || typeof body !== 'object') return false;

    const expected = record.prompt?.fingerprint;
    if (expected) {
        const actual = record.kind === 'text'
            ? textFingerprint(body.prompt)
            : messageFingerprint(normalizeMessages(body.messages));
        return actual === expected;
    }

    // 老记录没有指纹时退回逐条比正文
    if (record.kind === 'text') {
        const promptText = String(record.prompt?.text ?? '').trim();
        const bodyText = String(body.prompt ?? '').trim();
        if (!promptText || !bodyText) return false;
        if (promptText === bodyText) return true;
        const shorter = promptText.length < bodyText.length ? promptText : bodyText;
        const longer = promptText.length < bodyText.length ? bodyText : promptText;
        if (shorter.length > 200) return promptText.slice(0, 200) === bodyText.slice(0, 200);
        return longer.startsWith(shorter);
    }

    const promptMessages = Array.isArray(record.prompt?.messages) ? record.prompt.messages : [];
    const bodyMessages = normalizeMessages(body.messages);
    if (promptMessages.length === 0 || promptMessages.length !== bodyMessages.length) return false;

    for (let i = 0; i < promptMessages.length; i++) {
        const left = String(promptMessages[i].text || '').slice(0, 120);
        const right = String(bodyMessages[i].text || '').slice(0, 120);
        if (left !== right) return false;
    }
    return true;
}

/* ------------------------------------------------------------------ */
/* 世界书                                                              */
/* ------------------------------------------------------------------ *//**
 * WORLD_INFO_ACTIVATED 的条目 → 展示结构。
 * 字段口径按 ST 世界书 entry（uid / comment / key / content / constant / position）。
 */
export function normalizeWorldInfo(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const seen = new Set();
    const out = [];
    for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const content = String(entry.content ?? '');
        const uid = entry.uid ?? null;
        const key = `${uid}|${entry.comment ?? ''}|${content.slice(0, 40)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const keys = Array.isArray(entry.key) ? entry.key : Array.isArray(entry.keyprimary) ? entry.keyprimary : [];
        out.push({
            uid,
            comment: String(entry.comment || ''),
            keys: keys.map(String),
            constant: !!entry.constant,
            position: entry.position ?? null,
            chars: countChars(content),
            tokens: estimateTokens(content),
            content,
        });
    }
    return out;
}

/* ------------------------------------------------------------------ */
/* 记录                                                                */
/* ------------------------------------------------------------------ */

function nextIdFactory() {
    let seq = 0;
    return () => {
        seq += 1;
        return Date.now() * 1000 + (seq % 1000);
    };
}

const nextId = nextIdFactory();

/**
 * 建一条记录。所有输入都当"已经属于自己"的数据，不再深拷贝。
 *
 * @param {object} input
 * @param {number} [input.id]
 * @param {number} [input.at]
 * @param {'chat'|'text'} [input.kind]
 * @param {string} [input.genType]
 * @param {string} [input.character]
 * @param {string} [input.userName]
 * @param {string|null} [input.chatId]
 * @param {string} [input.model]
 * @param {string} [input.source]
 * @param {any[]} [input.chat]
 * @param {string} [input.text]            文本补全的完整 prompt
 * @param {any[]|null} [input.blocks]      promptManager 分块
 * @param {any} [input.requestBody]        真正的请求体（generate_data）
 * @param {any[]} [input.worldInfo]
 * @param {string} [input.note]
 * @param {boolean} [input.sample]
 */
export function buildRecord(input = {}) {
    const at = Number(input.at) || Date.now();
    const chat = Array.isArray(input.chat) ? input.chat : [];
    const kind = input.kind === 'text' ? 'text' : 'chat';
    const messages = normalizeMessages(chat);
    const blockInfo = Array.isArray(input.blocks) ? normalizeBlocks(input.blocks, chat) : null;
    const request = input.requestBody ? buildRequest(input.requestBody) : null;

    const record = {
        id: Number(input.id) || nextId(),
        at,
        sample: !!input.sample,
        kind,
        genType: String(input.genType || 'unknown'),
        character: String(input.character || ''),
        userName: String(input.userName || ''),
        chatId: input.chatId == null || input.chatId === '' ? null : String(input.chatId),
        model: String(input.model || ''),
        source: String(input.source || ''),
        status: request ? 'sent' : 'prompt',
        prompt: {
            messages,
            chars: sumChars(messages),
            tokens: sumTokens(messages),
            text: typeof input.text === 'string' ? input.text : null,
            fingerprint: kind === 'text' ? textFingerprint(input.text) : messageFingerprint(messages),
            blocks: blockInfo ? blockInfo.blocks : null,
            blockStatus: blockInfo ? blockInfo.status : null,
            blockTokens: blockInfo ? blockInfo.blocks.reduce((total, block) => total + block.tokens, 0) : 0,
        },
        request,
        worldInfo: Array.isArray(input.worldInfo) && input.worldInfo.length > 0 ? normalizeWorldInfo(input.worldInfo) : null,
        reply: null,
        ms: null,
        note: String(input.note || ''),
    };

    if (kind === 'text' && typeof input.text === 'string') {
        record.prompt.chars = countChars(input.text);
        record.prompt.tokens = estimateTokens(input.text);
    }

    return record;
}

/** 给记录补请求体（幂等：同一条重复补只保留最新）。 */
export function withRequest(record, body) {
    const request = buildRequest(body);
    return {
        ...record,
        request,
        status: 'sent',
        model: record.model || String(body?.model || ''),
    };
}

/** 给记录补回复；返回新对象。 */
export function withReply(record, { text, at = Date.now(), messageId = null, interrupted = false } = {}) {
    const replyText = String(text ?? '');
    return {
        ...record,
        status: 'done',
        reply: {
            text: replyText,
            chars: countChars(replyText),
            tokens: estimateTokens(replyText),
            at: Number(at) || Date.now(),
            messageId: messageId == null ? null : messageId,
            interrupted: !!interrupted,
        },
        ms: Math.max(0, (Number(at) || Date.now()) - record.at),
    };
}

/** 找「上一条可对比的记录」：同类型、非示例、非旁路、同会话优先。 */
export function findPrevious(records, record) {
    if (!Array.isArray(records) || !record) return null;
    for (const candidate of records) {
        if (!candidate || candidate.id === record.id) continue;
        if (candidate.kind !== record.kind) continue;
        if (candidate.genType === 'bypass') continue;
        if (record.genType === 'bypass') continue;
        if (candidate.chatId !== record.chatId) continue;
        return candidate;
    }
    return null;
}

/* ------------------------------------------------------------------ */
/* 摘要                                                                */
/* ------------------------------------------------------------------ */

export function typeLabel(genType) {
    return GEN_TYPE_LABELS[genType] || GEN_TYPE_LABELS.unknown;
}

export function characterLabel(record) {
    return record?.character || record?.userName || '未选择角色';
}

/** 列表摘要：只算一次，避免每次渲染重扫大文本。 */
export function summarizeRecord(record) {
    const messages = Array.isArray(record?.prompt?.messages) ? record.prompt.messages : [];
    let preview = '';
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user' && messages[i].text) {
            preview = messages[i].text;
            break;
        }
    }
    if (!preview && record?.kind === 'text') preview = String(record?.prompt?.text || '');
    if (!preview && messages.length > 0) preview = messages[messages.length - 1].text;
    if (!preview && record?.reply?.text) preview = `（回复）${record.reply.text}`;

    const badges = [];
    if (record.sample) badges.push('示例');
    if (record.genType === 'bypass') badges.push('旁路');
    if (record.kind === 'text') badges.push('文本补全');
    if (record.prompt?.blockStatus === 'exact') badges.push('分块');
    if (record.reply) badges.push('有回复');

    return {
        id: record.id,
        at: record.at,
        time: formatTime(record.at),
        typeLabel: typeLabel(record.genType),
        character: characterLabel(record),
        model: record.model || '—',
        preview: firstLine(preview, 60) || '（无正文）',
        tokens: record.prompt?.tokens || 0,
        chars: record.prompt?.chars || 0,
        badges,
        replyTokens: record.reply?.tokens || 0,
    };
}

/* ------------------------------------------------------------------ */
/* 差异                                                                */
/* ------------------------------------------------------------------ */

const LCS_MAX_ITEMS = 400;

function messageKey(message) {
    return `${message.role}\u0000${message.text}`;
}

/**
 * 消息级差异（LCS）。同一角色 + 同一正文才算「没变」。
 * 超过 400 条时退化成多重集合差异（避免 400×400 以上的 DP 表）。
 *
 * @returns {{ops:Array<{op:'same'|'add'|'del',message:object}>, added:number, removed:number, same:number, truncated:boolean}}
 */
export function diffMessages(oldMessages, newMessages) {
    const a = Array.isArray(oldMessages) ? oldMessages : [];
    const b = Array.isArray(newMessages) ? newMessages : [];

    if (a.length > LCS_MAX_ITEMS || b.length > LCS_MAX_ITEMS) {
        const count = new Map();
        for (const message of a) count.set(messageKey(message), (count.get(messageKey(message)) || 0) + 1);
        const ops = [];
        let same = 0;
        for (const message of b) {
            const key = messageKey(message);
            const left = count.get(key) || 0;
            if (left > 0) {
                count.set(key, left - 1);
                same++;
                ops.push({ op: 'same', message });
            } else {
                ops.push({ op: 'add', message });
            }
        }
        for (const message of a) {
            const key = messageKey(message);
            const left = count.get(key) || 0;
            if (left > 0) {
                count.set(key, left - 1);
                ops.push({ op: 'del', message });
            }
        }
        const added = ops.filter(item => item.op === 'add').length;
        const removed = ops.filter(item => item.op === 'del').length;
        return { ops, added, removed, same, truncated: true };
    }

    const n = a.length;
    const m = b.length;
    const width = m + 1;
    const dp = new Int32Array((n + 1) * width);
    const keysA = a.map(messageKey);
    const keysB = b.map(messageKey);

    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            const cell = i * width + j;
            if (keysA[i] === keysB[j]) {
                dp[cell] = dp[(i + 1) * width + j + 1] + 1;
            } else {
                const down = dp[(i + 1) * width + j];
                const right = dp[i * width + j + 1];
                dp[cell] = down >= right ? down : right;
            }
        }
    }

    const ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (keysA[i] === keysB[j]) {
            ops.push({ op: 'same', message: b[j] });
            i++;
            j++;
        } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
            ops.push({ op: 'del', message: a[i] });
            i++;
        } else {
            ops.push({ op: 'add', message: b[j] });
            j++;
        }
    }
    while (i < n) ops.push({ op: 'del', message: a[i++] });
    while (j < m) ops.push({ op: 'add', message: b[j++] });

    return {
        ops,
        added: ops.filter(item => item.op === 'add').length,
        removed: ops.filter(item => item.op === 'del').length,
        same: ops.filter(item => item.op === 'same').length,
        truncated: false,
    };
}

/** 文本按行差异（文本补全用）。返回同样的 ops 形状。 */
export function diffLines(oldText, newText) {
    const split = text => String(text ?? '').split('\n');
    const oldLines = split(oldText);
    const newLines = split(newText);
    const result = diffMessages(
        oldLines.map((line, index) => ({ role: 'line', text: line, index })),
        newLines.map((line, index) => ({ role: 'line', text: line, index })),
    );
    return result;
}

/* ------------------------------------------------------------------ */
/* 条数裁剪 / 持久化 / 导出                                            */
/* ------------------------------------------------------------------ */

/** 记录按「新→旧」存放；裁剪保留最新 max 条。 */
export function trimRecords(records, max) {
    const list = Array.isArray(records) ? records : [];
    const parsed = Math.trunc(Number(max));
    const limit = Number.isFinite(parsed)
        ? Math.min(Math.max(1, parsed), MAX_RECORDS_LIMIT)
        : DEFAULT_SETTINGS.maxRecords;
    return list.slice(0, limit);
}

function byteLength(text) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(String(text)).length;
    return Buffer.byteLength(String(text), 'utf8');
}

/**
 * 打包成持久化字符串。只留最近 N 条非示例记录，超字节上限就从最旧的开始丢。
 * 一条都装不下时返回 null（调用方应删掉旧存储）。
 */
export function packPersist(records, { limit = PERSIST_MAX_RECORDS, maxBytes = PERSIST_MAX_BYTES } = {}) {
    const candidates = (Array.isArray(records) ? records : [])
        .filter(record => record && !record.sample)
        .slice(0, Math.min(Math.max(1, Math.trunc(Number(limit)) || PERSIST_MAX_RECORDS), PERSIST_MAX_RECORDS));

    for (let count = candidates.length; count > 0; count--) {
        const payload = { v: PERSIST_VERSION, at: Date.now(), records: candidates.slice(0, count) };
        let text;
        try {
            text = JSON.stringify(payload);
        } catch {
            return null;
        }
        if (byteLength(text) <= maxBytes) return text;
    }
    return null;
}

/** 解持久化字符串；坏数据一律当空。 */
export function unpackPersist(text) {
    if (!text) return [];
    let payload;
    try {
        payload = JSON.parse(text);
    } catch {
        return [];
    }
    if (!payload || payload.v !== PERSIST_VERSION || !Array.isArray(payload.records)) return [];
    return payload.records.filter(record => record && typeof record === 'object' && record.id && record.prompt);
}

/** 导出 JSON 文件内容。 */
export function buildExportJson(records) {
    const list = Array.isArray(records) ? records : [];
    const payload = {
        app: 'SillyTavern-PromptMonitor',
        version: 1,
        exportedAt: new Date().toISOString(),
        count: list.length,
        note: '这里可能包含完整人格、世界书与对话内容，分享前先确认。',
        records: list,
    };
    try {
        return JSON.stringify(payload, null, 2);
    } catch {
        return '{"app":"SillyTavern-PromptMonitor","error":"序列化失败"}';
    }
}

/* ------------------------------------------------------------------ */
/* 示例记录                                                            */
/* ------------------------------------------------------------------ */

/**
 * 造一条示例记录：不发消息也能看界面（AstrBot 监视器的「示例记录」）。
 * 内容是与真实上下文无关的合成文本 —— 但角色名/用户名取当前会话，看起来更像真的。
 */
export function buildSampleRecord({ at = Date.now(), character = '示例角色', userName = '你', chatId = null, model = 'gpt-4o-mini', source = 'openai' } = {}) {
    const charName = character || '示例角色';
    const name = userName || '你';

    const blocks = [
        { identifier: 'main', role: 'system', content: `你是「${charName}」。始终保持角色设定，用第一人称回应，不要跳出角色。` },
        { identifier: 'worldInfoBefore', role: 'system', content: '【星港设定】星港位于环带三区，昼夜由人工穹顶调节。观景台在第七层，只在夜间开放。' },
        { identifier: 'charDescription', role: 'system', content: '银发，左眼有旧伤。说话简短，习惯先观察再开口。对陌生人的问题会先反问一句。' },
        { identifier: 'personaDescription', role: 'system', content: `${name}：刚到星港的旅客，随身带着一只旧相机。` },
        { identifier: 'scenario', role: 'system', content: '深夜的观景台，穹顶正在模拟一场流星雨。' },
        { identifier: 'chatHistory', role: 'user', content: '「这里每晚都有流星吗？」' },
        { identifier: 'jailbreak', role: 'system', content: '【格式要求】用中文回复，不要复述设定，不要替用户行动。' },
    ];

    const chat = blocks.map(block => ({ role: block.role, content: block.content }));
    const body = {
        chat_completion_source: 'openai',
        model,
        messages: chat,
        stream: true,
        temperature: 0.9,
        top_p: 1,
        max_tokens: 512,
        presence_penalty: 0,
        frequency_penalty: 0,
    };

    let record = buildRecord({
        at,
        genType: 'normal',
        character: charName,
        userName: name,
        chatId,
        model,
        source,
        chat,
        blocks,
        requestBody: body,
        worldInfo: [
            {
                uid: 1,
                comment: '星港·观景台',
                key: ['星港', '观景台'],
                constant: false,
                position: 1,
                content: '星港位于环带三区，昼夜由人工穹顶调节。观景台在第七层，只在夜间开放。',
            },
        ],
        note: '示例记录（不是真实请求）：用来在没有发消息时查看界面。',
        sample: true,
    });

    record = withReply(record, {
        text: '「不是每晚。」她侧过脸，穹顶的光落在旧伤上，「穹顶只在整点模拟，今天提前了。」',
        at: at + 2400,
        messageId: 9,
    });

    return record;
}
