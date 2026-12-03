# PaperLens

一个「小而美」的 Obsidian 阅读插件：在书库里打开本地 PDF 或 Markdown 笔记，选中即译，随时就文档追问 AI。

本地解析文档，只把**选中的文字**与**你的提问**发送到你配置的 OpenAI 兼容接口。没有账号、没有遥测、没有向量数据库。

## English

PaperLens is a focused reader for local PDF papers and Markdown notes inside Obsidian. Select text to translate it in place, ask questions about the whole document, highlight passages, and keep a separate reading position and chat history per file.

### Features

- Continuous PDF scrolling with fit-width/zoom and page jump; Markdown notes rendered with paper-like typography; both remember your last position.
- Selection translation with streaming output, copy, and follow-up, in Simplified/Traditional Chinese, English, or Japanese.
- Document chat drawer with streaming answers, stop, regenerate, and copy; PDF scope can be narrowed to the current page.
- Optional follow-up chain with a configurable turn limit; the document context is still sent (and cached by DeepSeek) even when follow-ups are off.
- Adjustable chat drawer width (0–100% of the reader width), persisted across restarts.
- Configurable system prompt and reasoning effort, mapped to provider-specific fields.
- Token rate, cache hit rate, and cache/token breakdown under each answer.
- DeepSeek automatic prefix caching; collapsible reasoning traces.
- Highlights: local overlay for PDFs, `==highlight==` written back to Markdown source.
- Local-only sessions; no account, no telemetry, no vector database.

### Installation

1. Run `npm install && npm run build` to produce `main.js`.
2. Create `.obsidian/plugins/paper-lens/` in your vault.
3. Copy `main.js`, `manifest.json`, and `styles.css` into it.
4. In Obsidian, disable Safe Mode under Settings → Community plugins and enable **PaperLens**.

### Configuration and network use

PaperLens talks only to the OpenAI-compatible Chat Completions endpoint you configure (for example DeepSeek, OpenAI, OpenRouter, SiliconFlow, DashScope, or a local Ollama server). The API key is stored in Obsidian's SecretStorage when available, otherwise in the plugin's local `data.json`.

### Privacy

- PDF parsing, page rendering, the text layer, and Markdown rendering all happen locally.
- Only the selected text, your questions, and the relevant document context are sent to the endpoint you configure.
- No analytics, tracking, or remote configuration.
- Chat history is stored locally in the plugin data; "New chat" clears it per document.

### Payment

PaperLens itself is free and MIT licensed, but it requires your own third-party API key. Most hosted providers charge for usage, so the plugin is classified as **optional payment**. A local Ollama server can be used without a paid key.

### License

MIT. See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

---

## 功能

- **专注阅读器**：PDF 连续滚动、适应宽度/缩放、页码跳转；Markdown 笔记以论文级排版呈现；两者都有阅读进度，记住上次位置。
- **大纲侧栏**：左侧可折叠大纲；Markdown 按标题层级生成，PDF 读取书签；点击跳转，滚动或翻页时高亮当前章节；开关状态会记住。
- **划词翻译**：选中 PDF 或 Markdown 文字弹出小工具栏；翻译流式显示在原文上方，可复制、可追问，支持简中/繁中/英文/日文。
- **文档对话**：右侧对话抽屉默认读整篇文档；PDF 可收窄到当前页，Markdown 按整篇笔记；选中文字可直接「问 AI」带入引用；支持流式输出、停止、重新生成、复制回答。
- **追问链**：默认只发本次问题；点「追问」后从上次未追问的那轮开始合并上下文，轮数上限可调；全文仍默认发送并利用 DeepSeek 前缀缓存。
- **可调对话栏**：拖动对话栏左边缘的分隔条即可调整宽度（占阅读器宽度 0–100%），设置中也有百分比滑块；桌面宽度会记住，窄屏保持浮层。
- **系统提示词**：设置中可替换内置 system 指令；留空使用内置。
- **思考强度**：设置中可选默认/低/中/高/最高，按 DeepSeek `reasoning_effort`、OpenAI `reasoning_effort` 或 OpenRouter `reasoning.effort` 发送。
- **用量与缓存**：回答下方显示输出 token 速率与缓存命中率；悬停查看输入缓存、输入未缓存、输出 token。
- **可复制对话**：对话头部可一键复制整段 Markdown 对话；每条提问/回答也有复制按钮，正文本身也可直接选中复制。
- **DeepSeek 缓存**：利用 DeepSeek 自动上下文缓存，稳定前缀优先；全文缓存在关闭追问时仍然有效。
- **思考过程**：兼容 DeepSeek `reasoning_content` 流式推理，默认折叠，点击展开。
- **高亮**：PDF 划词后点「高亮」添加本地覆盖层，点击高亮可移除；Markdown 划词会把选区写成 `==高亮==`，直接写入笔记源码。
- **本地会话**：每个 PDF/笔记的阅读位置与对话历史独立保存在本机，切换文档自动恢复。
- **文件选择器**：Ribbon 打开欢迎页/当前文档，不再自动弹窗；欢迎页一个「打开文件」按钮，也支持右键菜单、拖入文件与最近文档。

## 安装

### 手动安装（推荐先用这个）

1. 运行 `npm install && npm run build`，得到根目录的 `main.js`。
2. 在 Vault 下创建 `.obsidian/plugins/paper-lens/`。
3. 把 `main.js`、`manifest.json`、`styles.css` 复制进去。
4. 在 Obsidian「设置 → 第三方插件」中关闭安全模式并启用 **PaperLens**。

### 开发

```bash
npm install
npm run dev      # watch 构建
npm run build    # 类型检查 + 生产构建
npm run test:ai  # AI 客户端 / SSE / 提示词 / 会话存储测试
```

## 配置

打开「设置 → PaperLens」，填写兼容 OpenAI Chat Completions 的接口：

| 服务 | Base URL | 模型示例 |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| 阿里云百炼 / DashScope | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` |
| SiliconFlow | `https://api.siliconflow.cn/v1` | `Qwen/Qwen2.5-7B-Instruct` |
| Ollama（本机） | `http://localhost:11434/v1` | `qwen2.5:7b` |
| OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini` |

> 接口地址只需写到 `/v1` 这一级，插件会自动补 `/chat/completions`；直接粘贴完整的 `/chat/completions` 地址也可以。

> 本地 Ollama 等服务若不需要密钥，API Key 填一个非空占位值即可（例如 `local`）。

API Key 优先保存在 Obsidian 的 **SecretStorage**（本机、不随 Vault 同步）；若当前版本不支持，则退回插件 `data.json`。填好后点「测试连接」。

## 使用

- 点击左侧 Ribbon 的书本图标：打开欢迎页；已有文档时只唤回当前阅读页，不自动弹选择器。
- 欢迎页点「打开文件」打开 PDF / Markdown 选择器；命令面板也可搜索「选择文件…」。
- 也可以右键任意 PDF / Markdown →「在 PaperLens 中打开」。
- 在阅读器里选中文字：**翻译**就地查看；**问 AI**把引用带进右侧对话；**高亮**按当前文档处理。
- PDF 高亮存在插件本地数据中，点击高亮可移除；Markdown 高亮会直接写入 `==...==`，会修改原笔记。
- PDF 对话左下角可切换「整篇论文 / 当前页」；Markdown 固定读取整篇笔记，Markdown 下会隐藏无意义的分页范围按钮。`Enter` 发送，`Shift+Enter` 换行。
- 输入框左侧的「追问」默认关闭：关闭时只发当前问题；开启时从上次未追问的那轮开始携带上下文。设置 → 对话 可调整追问轮数上限、系统提示词与思考强度。
- 对话栏左边缘可左右拖动调整宽度；也可在设置 → 对话 → 对话栏宽度 按 0–100% 精确调整。宽度写入插件设置，重启后保留。
- 左上角「大纲」按钮切换左侧大纲；Markdown 按标题、PDF 按书签，点击条目跳转，滚动/翻页会同步高亮。
- 回答下方显示输出速率与缓存命中率；悬停查看输入缓存、输入未缓存、输出 token。
- 复制：对话头部「复制对话」复制整段 Markdown；每条消息悬停时出现复制按钮；触屏上复制按钮常显。

### DeepSeek 缓存说明

DeepSeek 的上下文缓存默认开启，不需要特殊请求参数。PaperLens 会把系统提示词、文档上下文放在稳定前缀，把当前页、选区、问题放在末尾。**即使关闭「追问」、只发本次问题，全文仍会发送；稳定前缀仍可命中 DeepSeek 缓存。** 回答下方会显示输出速率与缓存命中率，悬停可查看输入缓存、输入未缓存和输出 token。

## 隐私

- PDF 解析、页码、文本层与 Markdown 渲染全部在本机完成。
- 只有划词翻译的文本、对话中的问题与文档上下文片段会发送到你配置的接口。
- 不包含任何统计、埋点或远程配置。
- 对话历史保存在本机插件数据中；可通过「新对话」清除单个文档的对话。

## 已知限制

- 仅支持带文本层的 PDF；扫描版 PDF 没有可提取的文字，暂不支持 OCR。
- Markdown 以只读方式呈现；编辑请使用 Obsidian 自身编辑器。
- **最低支持 Obsidian 1.11.4；推荐 1.15.1 或更新版本。** Obsidian 1.14.x 存在“阅读视图在窗口/标签未激活时一直空白”的已知渲染调度问题；PaperLens 已加入先激活标签、渲染重试与纯文本兜底，但升级 Obsidian 仍是更稳的修复。
- PDF.js 由 Obsidian 自带（当前 5.x），不随插件打包；阅读体验会随 Obsidian 更新。
- 移动端可安装，但大文档（>200 页）建议在桌面端阅读。
- 翻译/对话质量取决于你配置的模型。
- DeepSeek 缓存命中取决于其服务端前缀缓存状态，best-effort，不保证每次命中。
- 思考过程是模型返回的推理内容（如 DeepSeek `reasoning_content`），可能不完整；默认折叠，不参与对话历史。
- PDF 高亮是本地覆盖层，不写入 PDF 文件，也不随 PDF 重命名自动迁移。
- Markdown 高亮会修改笔记源码；若选中文字在源码中出现多次或无法定位，插件不会写入并提示。
- 首版高亮为单色，不支持备注、颜色分类或导出。

## 技术

- TypeScript + esbuild，无 UI 框架；样式遵循 Obsidian 主题变量。
- PDF 渲染使用 Obsidian 公共 API `loadPdfJs()`，自绘连续滚动与文本层，不使用内置 PDF 视图的内部结构。
- Markdown 通过 Obsidian 原生 `.markdown-preview-view` / `.markdown-preview-sizer` 容器 + `MarkdownRenderer.render()` 渲染，支持内链、外链与标准排版；PaperLens 只叠加自己的阅读排版。
- AI 客户端为原生 `fetch` + SSE 流式；网络受限时自动退回 `requestUrl` 非流式请求。
- 目录结构与接口见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)；视觉契约见 [`design/UI-SPEC.md`](design/UI-SPEC.md)。

## License

MIT. Third-party notices (PDF.js text-layer CSS, build conventions) are in
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
