# 提示词监视器 · SillyTavern 扩展

> 把**每一轮真正发给模型的东西**留下来：提示词被拆成哪几块、真正 POST 出去的请求体、命中了哪些世界书条目、模型回了什么，以及「这一轮和上一轮差在哪」。

**0.1.2** · `main` 分支即测试版 · 只在 **SillyTavern 1.18.0** 上实测过（桌面 1280×900 + 手机 390×844）。新增「构成 → 按 token 排序」与「构成占比」。

![桌面端：构成标签](screenshots/desktop-blocks.png)

<p align="center">
  <img src="screenshots/mobile-list.png" width="300" alt="手机端：记录列表">
  <img src="screenshots/mobile-detail.png" width="300" alt="手机端：记录详情">
</p>

---

## 它解决什么问题

SillyTavern 里出问题时你通常只能看到最终那一坨提示词：

- 「世界书到底注入没有？命中的是哪几条？」
- 「角色卡、人格、场景、后历史指令各自占了多少 token？」
- 「为什么这轮模型像是失忆了？—— 历史被截断到哪一条？」
- 「我改了预设，真正发出去的请求体长什么样？」
- 「模型回了什么？生成花了多久？」

本扩展**只读观察**：不改请求、不改消息、不发消息。所有钩子里的异常都被吃掉并记日志，单个钩子出错不会影响这一轮生成。

---

## 安装

### 方式 A：扩展面板（推荐）

SillyTavern → 「扩展程序」（Extensions）→ **Install extension** → 粘贴：

```text
https://github.com/Ushio155/SillyTavern-PromptMonitor
```

勾选「Install just for me」→ Install → 刷新页面。

### 方式 B：手动

`git clone`（或下载仓库 ZIP）后，把整个目录放到下面**其中一个**位置，目录名保持 `SillyTavern-PromptMonitor`：

| 位置 | 适用 |
|---|---|
| `SillyTavern/data/<user>/extensions/SillyTavern-PromptMonitor/` | 只给自己用（扩展面板安装也是装到这里） |
| `SillyTavern/public/scripts/extensions/third-party/SillyTavern-PromptMonitor/` | 所有用户都能加载 |

> ⚠️ **只留一份副本。** SillyTavern 的静态目录优先级高于用户目录：两处同名副本同时存在时，实际加载的是 `public/.../third-party/` 那份，但扩展列表只显示一条 —— 于是「明明更新了却没生效」。

放好后刷新页面（普通 F5 就够；扩展静态资源是 `cache-control: max-age=0` + ETag）。

### 更新

扩展列表里点 **Update**；或进扩展目录 `git pull`，然后刷新页面。

### 打开

- 输入框右边的**魔法棒菜单** → 图标「提示词监视器」；
- 或「扩展程序」设置里的「提示词监视器」抽屉 → **打开监视器**。

面板打开后：

- 左边是最近若干轮（时间 / 类型 / 角色 / 首句 / 模型 / token）；
- 右边七个标签（见下）；
- 底部工具栏：暂停捕获 / 示例记录 / 清空（连点两次）/ 导出 JSON / 复制当前。

**没有发消息也想看界面**：点「示例记录」。它是一条合成的完整记录（带请求体、分块、世界书、回复），不会发任何请求。

---

## 七个标签

| 标签 | 内容 | 数据来源 |
|---|---|---|
| **构成** | 提示词被拆成哪几块（主提示词 / 世界书 / 角色描述 / 对话历史 / 后置指令…），每块的 token、字数、**占比**、正文；可一键**按 token 从大到小排序** | 宿主提示词管理器 `promptManager` |
| **消息** | 最终 role / name / 正文列表，逐条字数与 token | `CHAT_COMPLETION_PROMPT_READY` |
| **请求体** | 真正 POST 到 `/api/backends/chat-completions/generate` 的 JSON 参数（模型、温度、max_tokens、工具…） | `CHAT_COMPLETION_SETTINGS_READY` 或 `ChatCompletionService.sendRequest`（旁路包装） |
| **世界书** | 这一轮命中了哪几条条目：标题、关键词、常驻/位置、token、正文 | `WORLD_INFO_ACTIVATED` |
| **回复** | 模型回了什么、字数/token（粗估）、生成耗时、消息序号 | `GENERATION_ENDED` / `MESSAGE_RECEIVED` |
| **对比** | ① 构建期消息 → 实际请求消息的差异；② 与上一条同会话记录的差异 | 本地 LCS |
| **原始 JSON** | 完整记录，想自己 grep 就复制走 | — |

关于「对比」：它回答的是两个最常见的问题 ——「发送前有没有别的东西改了我的消息？」和「这轮为什么少了一段？历史是不是被截断了 / 世界书是不是没命中？」。新增为绿色、删除为红色。

关于「构成」的排序：块列表上方有「**按 token 排序**」，点一下把块按 token 从大到小重排（同 token 保持原顺序，空块垫底），再点回发送顺序。历史很长的会话里，143 个 `chatHistory-N` 块按原顺序翻很慢，排序后头几条就是最贵的；排序只在本次会话生效，不写进设置。

关于「构成」的占比：每块行尾标出它占「分块合计」的百分比；块列表上方先给一行「合计 N tok · M 块」，再按**块名**汇总（143 条 `chatHistory-N` 只算「对话历史」一类，最多列 6 类，其余并成「其余 N 类」）。分母用宿主给出的分块合计，一位小数、四舍五入，所以各类相加可能是 99.9% / 100.1%。想知道「token 花在哪儿」时看这一行：历史上限、世界书常驻、角色卡各占多少一眼就够。

---

## 设置

| 键 | 默认 | 说明 |
|---|---|---|
| 启用捕获 | 开 | 总开关 |
| 最多保留 | 20 条 | 内存环形缓冲；每条是**完整提示词**，别调太大 |
| 记录模型回复 | 开 | 关掉只记请求侧 |
| 记录世界书命中 | 开 | 关掉少存一份条目正文 |
| 记录旁路调用 | 开 | 扩展直接调 ST 后端转发（不派发提示词事件）的请求，带「旁路」徽标 |
| 持久化到浏览器 | 关 | 刷新后仍在；最近 10 条写进 `localStorage`，**含完整提示词** |
| 隐藏词 | 空 | 逗号分隔；**捕获时就替换为 `***`**，原始 JSON / 导出文件里也不会出现原文 |

---

## 数据从哪来（以及拿不到什么）

全部使用宿主公开能力，不碰服务器、不 hook `fetch`：

| 想看的 | 用的事件 / 接口 |
|---|---|
| 这一轮是什么类型（普通/继续/重 roll/静默/扮演） | `GENERATION_STARTED` |
| 构建完成的提示词消息 | `CHAT_COMPLETION_PROMPT_READY` |
| 提示词分块与 token | `import('../../../openai.js')` 里的 `promptManager.messages` |
| 真正发出的请求体 | `CHAT_COMPLETION_SETTINGS_READY`（`sendOpenAIRequest` 路径）/ `ChatCompletionService.sendRequest`（连接配置档绑定预设时的路径） |
| 世界书命中 | `WORLD_INFO_ACTIVATED` |
| 回复 | `GENERATION_ENDED` / `MESSAGE_RECEIVED` |
| 文本补全接口的两阶段 | `GENERATE_AFTER_COMBINE_PROMPTS` + `GENERATE_AFTER_DATA` |

**拿不到的（宿主边界，不是偷懒）：**

- **provider 报的精确 token / 缓存命中**：ST 不向扩展暴露 `usage`，本扩展里所有 token 都是粗估（CJK 1 字 = 1 token，其余 /3.5）；只有「构成」里的分块 token 是宿主 tokenizer 算的。
- **工具循环的中间轮次**：ST 只在一轮最终结束时派发事件，中间几次请求没有单独事件。
- **扩展直接 `fetch` 自建接口的请求**：不经过 ST，谁也看不见。
- **分块信息**：如果某个请求不是由 ST 提示词构建流程产生（扩展自己塞 `messages`），分块标签会明确写「对不上 / 不显示分块」，而不是拿上一轮的分块冒充。

---

## 隐私

- 记录里是**完整的人格、世界书、对话正文**。分享截图或导出 JSON 前先确认。
- 「持久化」默认关闭；打开后完整提示词会留在浏览器 `localStorage`（只留最近 10 条，超 1.5 MB 自动丢最旧的）。
- 需要截图/分享时，先填「隐藏词」，它会**在捕获那一刻**替换所有字符串（包括原始 JSON），之后打开持久化也不会留原文。
- 「清空」要连点两次；它同时清掉 localStorage 里的副本。

---

## 移动端

- ≤768px 时**列表和详情二选一**（点记录进详情，左上角返回），任何时刻只有一个纵向滚动容器 —— 避开真机上嵌套滚动失效的老问题。
- ≤640px 底部工具栏固定「5 个按钮、3+2 两行」（暂停/示例/清空 · 导出/复制），按钮强制单行不塌。
- `100dvh` 处理地址栏伸缩、`touch-action: pan-y` 对抗酒馆全局的 `touch-action: none`、`env(safe-area-inset-*)` 避让刘海/手势条、输入框 16px 防 iOS 聚焦放大。

---

## 验证

0.1.x 的验收在 SillyTavern **1.18.0** 上完成：

| 层 | 内容 | 结果 |
|---|---|---|
| 离线 | 纯函数、渲染、静态契约、jsdom 集成 | **106/106** |
| 真实宿主 | 无头 Edge 跑共享实验室，桌面 1280×900 + 手机 390×844，共 33 项断言 | **33/33**（0.1.0 基线） |
| 反向验证 | 修复退回后断言必须变红（排序 + 占比共 10 次变异） | **10/10 符合预期** |

测试套件与实验室脚本依赖本机环境（jsdom、共享实验室），**不随本仓库发布**；仓库里的 CI 只做语法与清单一致性检查（`node scripts/check.mjs`）。截图见 [`screenshots/`](screenshots)。

---

## 开发

- `index.js`：扩展入口、事件钩子、面板交互；
- `src/trace.js`：纯函数核心（零依赖），记录构建、分块对齐、指纹归属、脱敏、持久化；
- `src/render.js`：纯渲染（零依赖），七个标签的 HTML；
- `prompt-monitor.css`：面板与移动端布局；
- `node scripts/check.mjs`：校验 `manifest.json` 引用、版本一致、`index.js` 的静态 import 是否可解析。

---

## 已知限制

- 只在 SillyTavern **1.18.0** 上实测（`manifest.json` 的 `minimum_client_version` 也标了 1.18.0）。依赖的宿主入口（`openai.js` 的 `promptManager`、`ChatCompletionService`）在别的版本里改名/移除时：
  - 分块不可用 → 自动退化成「按消息展示」，不报错；
  - 旁路包装不可用 → 旁路调用看不见，主流程不受影响。
- 「构成」里的 token 与「消息」里的 token 口径不同（前者宿主精确值、后者粗估），不要相加。
- 记录是内存环形缓冲（默认 20 条）；发得很多时旧记录会被挤掉，要长期盯一个会话请打开持久化或调大上限。
- 「示例记录」不是真实请求，只用于看界面。

---

## 许可

MIT。见 [`LICENSE`](LICENSE)。AI 结对与验收口径见 [`AI-DISCLOSURE.md`](AI-DISCLOSURE.md)。
