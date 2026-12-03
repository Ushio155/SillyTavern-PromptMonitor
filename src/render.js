/**
 * 提示词监视器 · 渲染层（纯函数，不碰 DOM）
 * =====================================================================
 * 只把记录渲染成 HTML 字符串，由 index.js 一次性塞进面板。
 * 好处：渲染逻辑可以在 Node/jsdom 里断言（转义、字段、徽标、空态），
 * 不用起浏览器；也避免把大段模板混进事件接线里。
 *
 * 安全约束：所有来自记录/宿主的文本都必须经 escapeHtml；只有静态骨架用裸 HTML。
 */

import {
    escapeHtml,
    firstLine,
    countChars,
    formatNumber,
    formatTime,
    formatDuration,
    clipText,
    diffMessages,
    diffLines,
    blockLabel,
    blockShare,
    summarizeBlockShares,
    ROLE_LABELS,
    typeLabel,
    characterLabel,
} from './trace.js';

export const TABS = Object.freeze([
    { id: 'blocks', label: '构成' },
    { id: 'messages', label: '消息' },
    { id: 'request', label: '请求体' },
    { id: 'world', label: '世界书' },
    { id: 'reply', label: '回复' },
    { id: 'diff', label: '对比' },
    { id: 'raw', label: '原始 JSON' },
]);

export function roleLabel(role) {
    return ROLE_LABELS[role] || role || '未知';
}

export { blockLabel };

function tokensText(tokens) {
    return `${formatNumber(tokens)} tok`;
}

function badge(text, kind = '') {
    return `<span class="pm-badge${kind ? ` pm-badge-${kind}` : ''}">${escapeHtml(text)}</span>`;
}

function muted(text) {
    return `<span class="pm-muted">${escapeHtml(text)}</span>`;
}

function preBlock(text, extraClass = '') {
    return `<pre class="pm-pre${extraClass ? ` ${extraClass}` : ''}">${escapeHtml(text)}</pre>`;
}

/* ------------------------------------------------------------------ */
/* 左栏列表                                                            */
/* ------------------------------------------------------------------ */

function itemClass(record, selectedId) {
    const classes = ['pm-item'];
    if (record.id === selectedId) classes.push('pm-item-active');
    if (record.sample) classes.push('pm-item-sample');
    if (record.genType === 'bypass') classes.push('pm-item-bypass');
    return classes.join(' ');
}

export function renderList(records, { selectedId = null } = {}) {
    const list = Array.isArray(records) ? records : [];
    if (list.length === 0) {
        return '<div class="pm-list-empty">还没有记录。<br>发一条消息，或点底部「示例记录」。</div>';
    }

    return list
        .map(record => {
            const messageCount = Array.isArray(record?.prompt?.messages) ? record.prompt.messages.length : 0;
            const summary = {
                time: formatTime(record.at),
                type: typeLabel(record.genType),
                character: characterLabel(record),
                preview: firstLine(lastUserText(record) || record?.prompt?.text || record?.reply?.text || '', 60),
                model: record.model || '—',
                tokens: record?.prompt?.tokens || 0,
                chars: record?.prompt?.chars || 0,
                badges: [],
            };
            if (record.sample) summary.badges.push('示例');
            if (record.genType === 'bypass') summary.badges.push('旁路');
            if (record.kind === 'text') summary.badges.push('文本补全');
            if (record.reply) summary.badges.push('有回复');

            return `<button type="button" class="${itemClass(record, selectedId)}" data-id="${Number(record.id) || 0}"
                aria-pressed="${record.id === selectedId ? 'true' : 'false'}" title="查看这一轮的提示词">
                <span class="pm-item-top">
                    <span class="pm-item-time">${escapeHtml(summary.time)}</span>
                    ${badge(summary.type, 'type')}
                    ${summary.badges.map(text => badge(text)).join('')}
                    <span class="pm-item-char">${escapeHtml(summary.character)}</span>
                </span>
                <span class="pm-item-preview">${escapeHtml(summary.preview || '（无正文）')}</span>
                <span class="pm-item-meta">${escapeHtml(summary.model)} · ${messageCount} 条消息 · ${tokensText(summary.tokens)} · ${formatNumber(summary.chars)} 字</span>
            </button>`;
        })
        .join('');
}

function lastUserText(record) {
    const messages = Array.isArray(record?.prompt?.messages) ? record.prompt.messages : [];
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user' && messages[i].text) return messages[i].text;
    }
    return '';
}

/* ------------------------------------------------------------------ */
/* 详情：头部 + 标签栏                                                  */
/* ------------------------------------------------------------------ */

function tabCount(record, tabId) {
    if (tabId === 'blocks') {
        if (record.kind === 'text') return record.prompt?.text ? 1 : 0;
        return Array.isArray(record.prompt?.blocks) ? record.prompt.blocks.length : 0;
    }
    if (tabId === 'messages') return Array.isArray(record.prompt?.messages) ? record.prompt.messages.length : 0;
    if (tabId === 'request') return record.request ? 1 : 0;
    if (tabId === 'world') return Array.isArray(record.worldInfo) ? record.worldInfo.length : 0;
    if (tabId === 'reply') return record.reply ? 1 : 0;
    return null;
}

export function renderTabs(record, active = 'blocks') {
    return TABS.map(tab => {
        const isActive = tab.id === active;
        const count = tabCount(record, tab.id);
        const countHtml = count == null ? '' : `<span class="pm-tab-count">${formatNumber(count)}</span>`;
        return `<button type="button" class="pm-tab${isActive ? ' pm-tab-active' : ''}"
            role="tab" data-tab="${tab.id}" aria-selected="${isActive ? 'true' : 'false'}"
            tabindex="${isActive ? '0' : '-1'}">${escapeHtml(tab.label)}${countHtml}</button>`;
    }).join('');
}

function renderHead(record) {
    const messages = Array.isArray(record.prompt?.messages) ? record.prompt.messages : [];
    const chips = [
        `模型 ${record.model || '—'}`,
        record.kind === 'text' ? '文本补全' : `${messages.length} 条消息`,
        `${tokensText(record.prompt?.tokens || 0)}（粗估）`,
    ];
    if (record.kind !== 'text') {
        if (record.prompt?.blockStatus === 'exact') chips.push(`分块 ${tokensText(record.prompt.blockTokens || 0)}`);
        if (record.prompt?.blockStatus === 'squashed') chips.push('分块已被合并');
        if (record.request) chips.push('请求体已记录');
    }
    if (record.reply) chips.push(`回复 ${formatDuration(record.ms)}`);
    if (record.status === 'prompt' && !record.sample) chips.push('尚未发送');

    const notes = [];
    if (record.sample) notes.push('<div class="pm-note pm-note-warn">示例记录：不是真实请求，只用来查看界面。</div>');
    if (record.note) notes.push(`<div class="pm-note">${escapeHtml(record.note)}</div>`);
    if (record.genType === 'bypass') {
        notes.push('<div class="pm-note pm-note-warn">旁路调用：由扩展直接走 ST 的后端转发，不派发提示词事件。这里没有分块信息，也不记录回复。</div>');
    }

    return `<div class="pm-detail-head">
        <div class="pm-detail-title">
            ${badge(typeLabel(record.genType), 'type')}
            <b class="pm-detail-char">${escapeHtml(characterLabel(record))}</b>
            ${muted(`@ ${formatTime(record.at)}`)}
        </div>
        <div class="pm-chips">${chips.map(text => `<span class="pm-chip">${escapeHtml(text)}</span>`).join('')}</div>
        ${notes.join('')}
    </div>`;
}

/* ------------------------------------------------------------------ */
/* 消息列表                                                            */
/* ------------------------------------------------------------------ */

function renderMessageBody(message, compact) {
    const text = String(message?.text ?? '');
    if (!text) {
        return '<div class="pm-msg-empty">（空正文）</div>';
    }
    if (compact && countChars(text) > 160) {
        return `<div class="pm-msg-compact">${escapeHtml(firstLine(text, 140))}</div>`;
    }
    if (countChars(text) > 1200) {
        return `<details class="pm-msg-details"><summary>${escapeHtml(firstLine(text, 100))}</summary>${preBlock(text)}</details>`;
    }
    return preBlock(text);
}

function renderMessageList(messages, { compact = false, emptyText = '（没有消息）' } = {}) {
    const list = Array.isArray(messages) ? messages : [];
    if (list.length === 0) return `<div class="pm-hint">${escapeHtml(emptyText)}</div>`;

    return list
        .map((message, index) => {
            const role = message.role || 'unknown';
            const meta = [
                `${formatNumber(message.chars || 0)} 字`,
                tokensText(message.tokens || 0),
            ];
            if (message.name) meta.unshift(message.name);
            if (message.toolCalls) meta.push(`工具调用 ×${message.toolCalls}`);
            if (message.hasReasoning) meta.push('含思考链');

            return `<article class="pm-msg">
                <div class="pm-msg-head">
                    <span class="pm-index">#${index + 1}</span>
                    <span class="pm-role pm-role-${escapeHtml(role)}">${escapeHtml(roleLabel(role))}</span>
                    <span class="pm-msg-meta">${meta.map(item => escapeHtml(String(item))).join(' · ')}</span>
                </div>
                ${renderMessageBody(message, compact)}
            </article>`;
        })
        .join('');
}

/* ------------------------------------------------------------------ */
/* 各标签面板                                                          */
/* ------------------------------------------------------------------ */

function panel(tabId, active, inner) {
    const hidden = tabId === active ? '' : ' hidden';
    return `<section class="pm-panel" data-panel="${tabId}" role="tabpanel"${hidden}>${inner}</section>`;
}

/* ------------------------------------------------------------------ */
/* 构成排序                                                            */
/* ------------------------------------------------------------------ */

/**
 * 按 token 从大到小排；**同 token 保持原顺序**（稳定），空块（0 token）自然垫底。
 * 返回新数组，不改记录里的 blocks。
 */
export function sortBlocksByTokens(blocks) {
    const list = Array.isArray(blocks) ? blocks : [];
    return list
        .map((block, index) => ({ block, index, tokens: Number(block?.tokens) || 0 }))
        .sort((left, right) => (left.tokens === right.tokens ? left.index - right.index : right.tokens - left.tokens))
        .map(item => item.block);
}

function renderBlockRow(block, totalTokens) {
    const label = blockLabel(block.identifier);
    const known = label !== block.identifier;
    const classes = ['pm-block'];
    if (!known) classes.push('pm-block-unknown');
    if (!block.chars) classes.push('pm-block-empty');
    return `<details class="${classes.join(' ')}">
        <summary>
            <span class="pm-block-name">${escapeHtml(label)}</span>
            ${known && block.identifier ? muted(block.identifier) : ''}
            <span class="pm-role pm-role-${escapeHtml(block.role)}">${escapeHtml(roleLabel(block.role))}</span>
            <span class="pm-block-count">${tokensText(block.tokens)} · ${formatNumber(block.chars)} 字</span>
            <span class="pm-block-share">${escapeHtml(formatShare(blockShare(block.tokens, totalTokens)))}</span>
        </summary>
        ${preBlock(block.text || '（空块）')}
    </details>`;
}

/* ------------------------------------------------------------------ */
/* 构成占比                                                            */
/* ------------------------------------------------------------------ */

/** 顶部汇总最多列几类；超出部分并成「其余 N 类」，免得 143 条历史把汇总撑爆。 */
const MAX_SHARE_GROUPS = 6;

/** 0..1 → '10.2%'。null（分母无效）→ '—'，0 → '0%'，非 0 的极小值 → '<0.1%'。 */
export function formatShare(share) {
    if (share == null || !Number.isFinite(share)) return '—';
    if (share <= 0) return '0%';
    const percent = Math.round(share * 1000) / 10;
    if (percent >= 99.95) return '100%';
    if (percent >= 0.1) return `${percent.toFixed(1)}%`;
    return '<0.1%';
}

function renderSharesSummary(summary) {
    if (!summary || summary.count === 0) return '';
    const chips = summary.groups
        .slice(0, MAX_SHARE_GROUPS)
        .map(group => `<span class="pm-chip">${escapeHtml(group.label)} ${escapeHtml(formatShare(group.share))}</span>`);
    const rest = summary.groups.slice(MAX_SHARE_GROUPS);
    if (rest.length > 0) {
        const restTokens = rest.reduce((acc, group) => acc + group.tokens, 0);
        const restShare = summary.total > 0 ? restTokens / summary.total : null;
        chips.push(`<span class="pm-chip">其余 ${rest.length} 类 ${escapeHtml(formatShare(restShare))}</span>`);
    }
    return `<div class="pm-shares">
        <div class="pm-shares-head">合计 ${tokensText(summary.total)} · ${formatNumber(summary.count)} 块（同类合并后算占比，四舍五入到 0.1%）</div>
        <div class="pm-chips">${chips.join('')}</div>
    </div>`;
}

function renderBlocksPanel(record, active, order = 'source') {
    if (record.kind === 'text') {
        const text = String(record.prompt?.text || '');
        const inner = `<div class="pm-hint">文本补全接口把整段提示词当字符串发出去，宿主不提供分块信息。下面就是完整 prompt（${formatNumber(countChars(text))} 字 / ${tokensText(record.prompt?.tokens || 0)}）。</div>
            ${preBlock(text, 'pm-pre-large')}`;
        return panel('blocks', active, inner);
    }

    const status = record.prompt?.blockStatus;
    const blocks = Array.isArray(record.prompt?.blocks) ? record.prompt.blocks : [];

    if ((status === 'exact' || status === 'squashed') && blocks.length > 0) {
        const sorted = order === 'tokens';
        const note = status === 'squashed'
            ? '<div class="pm-hint pm-hint-warn">本轮开启了「合并连续系统提示」：下面是构建期分块，发送前 ST 会把连续 system 块并成一条（内容不变）。</div>'
            : '<div class="pm-hint">来自宿主提示词管理器的分块，token 用 ST 自己的 tokenizer 计数。发送前 ST 还可能再改，见「对比」。</div>';
        const sortHint = sorted
            ? '<div class="pm-hint">已按 token 从大到小排序，同 token 保持原顺序，空块在最后。</div>'
            : '';

        const summary = summarizeBlockShares(blocks, record.prompt?.blockTokens);
        const list = (sorted ? sortBlocksByTokens(blocks) : blocks)
            .map(block => renderBlockRow(block, summary.total))
            .join('');

        const inner = `${note}${renderSharesSummary(summary)}${sortHint}
            <div class="pm-tools">
                <button type="button" class="pm-linkbtn" data-pm="expand-all">展开全部</button>
                <button type="button" class="pm-linkbtn" data-pm="collapse-all">收起全部</button>
                <button type="button" class="pm-linkbtn" data-pm="sort-tokens" aria-pressed="${sorted ? 'true' : 'false'}"
                    title="找到最占 token 的块：按 token 从大到小排，空块在最后">${sorted ? '恢复原顺序' : '按 token 排序'}</button>
            </div>
            <div class="pm-blocks">${list}</div>`;
        return panel('blocks', active, inner);
    }

    const reason = status === 'mismatch'
        ? '宿主给出的分块与本轮消息对不上（可能不是由提示词构建流程产生），为避免说错，这里不显示分块。'
        : '宿主没有提供分块信息（本轮可能来自扩展直接构造的 messages）。';
    const inner = `<div class="pm-hint pm-hint-warn">${escapeHtml(reason)}</div>
        <div class="pm-hint">下面按最终消息展示；「消息」标签里有完整列表。</div>
        ${renderMessageList(record.prompt?.messages, { compact: true })}`;
    return panel('blocks', active, inner);
}

function renderMessagesPanel(record, active) {
    if (record.kind === 'text') {
        const text = String(record.prompt?.text || '');
        return panel('messages', active, `<div class="pm-hint">文本补全没有 role 概念，整段 prompt 在「构成」里。</div>${preBlock(text, 'pm-pre-large')}`);
    }
    return panel('messages', active, renderMessageList(record.prompt?.messages, { emptyText: '这一轮没有消息。' }));
}

function renderRequestPanel(record, active) {
    if (!record.request) {
        return panel('request', active, '<div class="pm-hint">还没有请求体：可能仍在生成、被中断，或这一轮没有走 ST 的发送流程。</div>');
    }

    const params = Array.isArray(record.request.params) ? record.request.params : [];
    const paramsHtml = params.length
        ? `<dl class="pm-params">${params
              .map(item => `<dt>${escapeHtml(item.key)}</dt><dd>${escapeHtml(item.value)}</dd>`)
              .join('')}</dl>`
        : '<div class="pm-hint">请求体里没有额外参数。</div>';

    const sourceNote = record.kind === 'text'
        ? '请求体来自 GENERATE_AFTER_DATA，是文本补全接口真正发出去的内容。'
        : '请求体来自 CHAT_COMPLETION_SETTINGS_READY，是真正 POST 到 /api/backends/chat-completions/generate 的 JSON。';

    const inner = `<div class="pm-hint">${escapeHtml(sourceNote)}</div>
        ${paramsHtml}
        <div class="pm-hint">消息 ${formatNumber(record.request.messages?.length || 0)} 条 · ${tokensText(record.request.tokens || 0)}（粗估）。完整内容在「原始 JSON」。</div>`;
    return panel('request', active, inner);
}

function renderWorldPanel(record, active) {
    const entries = Array.isArray(record.worldInfo) ? record.worldInfo : [];
    if (entries.length === 0) {
        return panel('world', active, `<div class="pm-hint">本轮没有世界书条目被激活（或设置里关闭了「记录世界书命中」）。</div>
            <div class="pm-hint">条目列表来自 WORLD_INFO_ACTIVATED；条目最终插到哪一段，以「构成」里的块为准。</div>`);
    }

    const list = entries
        .map(entry => {
            const keys = entry.keys?.length ? entry.keys.join('、') : '（无关键词）';
            const flags = [entry.constant ? '常驻' : '关键词触发', entry.position != null ? `位置 ${entry.position}` : ''].filter(Boolean).join(' · ');
            return `<details class="pm-wi">
                <summary>
                    <b>${escapeHtml(entry.comment || '（无标题）')}</b>
                    ${muted(`uid ${entry.uid ?? '?'} · ${flags}`)}
                    <span class="pm-block-count">${tokensText(entry.tokens)} · ${formatNumber(entry.chars)} 字</span>
                </summary>
                <div class="pm-wi-keys">${escapeHtml(keys)}</div>
                ${preBlock(entry.content || '（空内容）')}
            </details>`;
        })
        .join('');

    return panel('world', active, `<div class="pm-hint">本轮激活 ${entries.length} 条 · 共 ${tokensText(entries.reduce((total, entry) => total + (entry.tokens || 0), 0))}（粗估）。条目列表来自 WORLD_INFO_ACTIVATED。</div>${list}`);
}

function renderReplyPanel(record, active) {
    if (!record.reply) {
        return panel('reply', active, `<div class="pm-hint">还没有回复：可能仍在生成、被停止，或设置里关闭了「记录模型回复」。</div>
            <div class="pm-hint">ST 不向扩展暴露 provider 的 usage；这里即使有回复，token 也只是粗估。</div>`);
    }

    const meta = [
        `${formatNumber(record.reply.chars || 0)} 字`,
        tokensText(record.reply.tokens || 0),
        `生成耗时 ${formatDuration(record.ms)}`,
    ];
    if (record.reply.messageId != null) meta.push(`消息 #${record.reply.messageId}`);
    if (record.reply.interrupted) meta.push('可能被中断');

    return panel('reply', active, `<div class="pm-hint">${meta.map(item => escapeHtml(String(item))).join(' · ')}</div>
        ${preBlock(record.reply.text || '（空回复）', 'pm-pre-large')}
        <div class="pm-hint">精确 token 只在模型返回的 usage 里，ST 没有把它交给扩展。</div>`);
}

function renderDiffOps(diff, emptyText) {
    if (!diff || diff.ops.length === 0) return `<div class="pm-hint">${escapeHtml(emptyText)}</div>`;
    const changed = diff.ops.filter(item => item.op !== 'same');
    const summary = `<div class="pm-diff-summary">新增 <b class="pm-diff-add-text">${diff.added}</b> · 删除 <b class="pm-diff-del-text">${diff.removed}</b> · 未变 ${diff.same}${diff.truncated ? '（消息过多，已退化成集合比较）' : ''}</div>`;
    if (changed.length === 0) return `${summary}<div class="pm-hint">${escapeHtml(emptyText)}</div>`;

    const rows = changed
        .map(item => {
            const message = item.message || {};
            const text = String(message.text || '');
            const role = roleLabel(message.role);
            const mark = item.op === 'add' ? '+' : '−';
            const full = countChars(text) > 200
                ? `<details class="pm-diff-details"><summary>${escapeHtml(firstLine(text, 120))}</summary>${preBlock(text)}</details>`
                : `<div class="pm-diff-text">${escapeHtml(firstLine(text, 160) || '（空正文）')}</div>`;
            return `<div class="pm-diff-row pm-diff-${item.op}">
                <span class="pm-diff-mark">${mark}</span>
                <span class="pm-role pm-role-${escapeHtml(message.role || 'unknown')}">${escapeHtml(role)}</span>
                <span class="pm-muted">${formatNumber(countChars(text))} 字</span>
                ${full}
            </div>`;
        })
        .join('');

    return `${summary}<div class="pm-diff-list">${rows}</div>`;
}

function renderDiffPanel(record, active, { previous } = {}) {
    let first;
    if (record.kind === 'text') {
        const before = String(record.prompt?.text || '');
        const after = record.request ? String(record.request.raw?.prompt || '') : '';
        first = `<h4 class="pm-h4">构建 → 实际请求</h4>
            <div class="pm-hint">比较 GENERATE_AFTER_COMBINE_PROMPTS 的 prompt 与 GENERATE_AFTER_DATA 真正发出去的 prompt。</div>
            ${record.request ? renderDiffOps(diffLines(before, after), '两阶段一致：ST 在发送前没有改动 prompt。') : '<div class="pm-hint">还没有请求体，无法比较。</div>'}`;
    } else {
        const before = record.prompt?.messages || [];
        const after = record.request?.messages || [];
        first = `<h4 class="pm-h4">构建 → 实际请求</h4>
            <div class="pm-hint">比较「提示词构建完成」与「真正 POST 出去」的消息。差异通常来自 ST 对特定来源的改写（例如把 system 改成 user）、扩展在发送前又改了一手。</div>
            ${record.request ? renderDiffOps(diffMessages(before, after), '两阶段一致：发送前没有消息被改动。') : '<div class="pm-hint">还没有请求体，无法比较。</div>'}`;
    }

    let second;
    if (!previous) {
        second = '<div class="pm-hint">没有上一条同会话记录可对比。</div>';
    } else if (record.kind === 'text') {
        second = `<div class="pm-hint">对比对象：${escapeHtml(formatTime(previous.at))} 的上一轮。</div>
            ${renderDiffOps(diffLines(previous.prompt?.text || '', record.prompt?.text || ''), '与上一轮完全一致。')}`;
    } else {
        second = `<div class="pm-hint">对比对象：${escapeHtml(formatTime(previous.at))} 的上一轮（${escapeHtml(typeLabel(previous.genType))}）。回答「这轮为什么少了一段」：历史被截断、条目没命中，都会在这里变成红色。</div>
            ${renderDiffOps(diffMessages(previous.prompt?.messages || [], record.prompt?.messages || []), '与上一轮完全一致。')}`;
    }

    return panel('diff', active, `${first}<h4 class="pm-h4">与上一条记录对比</h4>${second}`);
}

function renderRawPanel(record, active) {
    let text;
    try {
        text = JSON.stringify(record, null, 2);
    } catch {
        text = '（序列化失败）';
    }
    return panel('raw', active, `<div class="pm-hint">完整记录（含请求体）。分享截图前先确认里面没有私人设定。</div>${preBlock(text, 'pm-pre-large pm-raw')}`);
}

/** 详情区主入口。order 只影响「构成」里块的排列（source = 发送顺序，tokens = 按 token 降序）。 */
export function renderDetail(record, { previous = null, tab = 'blocks', order = 'source' } = {}) {
    if (!record) return renderEmpty();
    const active = TABS.some(item => item.id === tab) ? tab : 'blocks';
    const blockOrder = order === 'tokens' ? 'tokens' : 'source';

    const panels = [
        renderBlocksPanel(record, active, blockOrder),
        renderMessagesPanel(record, active),
        renderRequestPanel(record, active),
        renderWorldPanel(record, active),
        renderReplyPanel(record, active),
        renderDiffPanel(record, active, { previous }),
        renderRawPanel(record, active),
    ].join('');

    return `${renderHead(record)}
        <nav class="pm_tabs" role="tablist" aria-label="提示词视图">${renderTabs(record, active)}</nav>
        <div class="pm-panels">${panels}</div>`;
}

/** 空状态：没记录时也把「能看什么 / 看不到什么」讲清楚。 */
export function renderEmpty({ paused = false } = {}) {
    return `<div class="pm-empty">
        <div class="pm-empty-title"><i class="fa-solid fa-magnifying-glass-chart"></i> 还没有记录</div>
        <p class="pm-empty-p">${paused ? '捕获已暂停。点底部「继续捕获」后，下一轮请求会被记下来。' : '在酒馆里发一条消息，这里就会出现那一轮真正发给模型的东西。也可以点底部「示例记录」先看界面。'}</p>
        <ul class="pm-empty-list-items">
            <li><b>构成</b>：提示词被拆成哪几块、各占多少 token（来自宿主提示词管理器）</li>
            <li><b>消息</b>：最终 role / 正文列表</li>
            <li><b>请求体</b>：真正 POST 出去的 JSON 参数</li>
            <li><b>世界书</b>：这一轮命中了哪几条条目</li>
            <li><b>回复</b>：模型回了什么、生成多久</li>
            <li><b>对比</b>：构建与实际请求、这一轮与上一轮的差异</li>
        </ul>
        <p class="pm-empty-note">边界：扩展直接调 ST 后端转发的「旁路调用」只有请求体；ST 不暴露 provider 的 usage，token 都是粗估。</p>
    </div>`;
}

/** 给 index.js 用的重导出，省得两处各写一份。 */
export { diffMessages, diffLines, clipText };
