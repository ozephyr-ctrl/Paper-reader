# PaperLens · UI 实施规范

> 本文件是视觉层的唯一契约。实现时**不要**改类名、不要新增颜色值、不要在插件里内联样式。
> 生产样式只有 `styles.css` 一个文件；`design/preview.html` 只用于视觉验收。

---

## 1. 视觉基调

安静的阅读室，不是 SaaS 控制台。

- **纸感中性色**：画布用「主题次级背景 + 一点暖色」混合得到，页面本身保持白纸。
- **墨色文字**：正文跟随 `--text-normal`；只有层级标签用 `--text-muted` / `--text-faint`。
- **唯一强调色**：陶土（clay）。只出现在发送键、进度、引用条、翻译光标、建议序号等"指尖大小"的位置。
- **衬线只用于标题**：论文标题、抽屉标题、欢迎语、"打开一篇论文"、序号数字。界面其余部分用 `--font-text`。这是本设计最鲜明的特征，请勿把点缀字体扩散到按钮或正文。
- **留白优先**：页面两侧至少 1/6 宽度是空画布；不要给阅读区加边框、网格或纹理。

### 强调色如何跟随用户主题

默认使用插件自带的陶土。若希望严格跟随 Obsidian 主题色，只需覆写一个变量：

```css
.pl-reader { --pl-accent: var(--interactive-accent); }
```

不要逐个改组件颜色，所有强调色都从 `--pl-accent` 派生。

---

## 2. 文件与加载

| 文件 | 作用 |
| --- | --- |
| `styles.css` | 生产样式，Obsidian 自动加载。所有选择器以 `.pl-` 开头并限定在 `.pl-reader` / `.pl-popover` 下。 |
| `design/preview.html` | 静态预览（引用 `../styles.css`），不打包、不随插件发布。 |
| `design/UI-SPEC.md` | 本文件。 |
| `design/NOTES.md` | 设计说明与截图方法。 |

图标一律用 Obsidian 的 `setIcon(el, "lucide-name")`，不要引入图标字体或 SVG 字符串。下文给出每个按钮建议的图标名。

---

## 3. 设计令牌

全部定义在 `.pl-reader, .pl-popover` 上，已被深色模式覆写。实现**不要**复制这些数值，直接用变量。

### 结构

| 变量 | 值 | 说明 |
| --- | --- | --- |
| `--pl-toolbar-h` | `52px` | 工具栏高度 |
| `--pl-chat-w` | `360px` | 抽屉宽度；≤1100px 为 336px；≤900px 为 `min(380px, 92vw)` 的浮层 |
| `--pl-page-w` | `720px` | 页面最大宽度（A4 在 96dpi 下约 794px，720 更适合阅读） |
| `--pl-page-gap` | `32px` | 页与页之间 |
| `--pl-r-xs/s/m/l` | `4 / 6 / 9 / 13px` | 圆角梯度；页面卡片例外，固定 `3px` |

### 派生色（只读）

`--pl-accent`、`--pl-accent-ink`、`--pl-on-accent`、`--pl-accent-wash`、`--pl-accent-wash-soft`、`--pl-accent-line`、
`--pl-canvas`、`--pl-paper`、`--pl-surface-sunk`、`--pl-hairline`、`--pl-hairline-strong`、`--pl-hover`。

它们全部由主题变量 + `color-mix()` 计算。**不要**写死 `#fff` / `#000`。

### 字号

| 用途 | 规格 |
| --- | --- |
| eyebrow（PAPERLENS / PAPERLENS · 24 页） | 9–9.5px，600，字距 .17em，大写 |
| 工具栏论文标题 | 14.5px 衬线，600 |
| 页码输入 | 12.5px，tabular-nums |
| 页码总数 | 11.5px `--text-faint` |
| 抽屉标题「论文对话」 | 17px 衬线，600 |
| 消息正文 | 13.5px / 1.72 |
| 消息元信息 | 10px，600，字距 .1em，大写 |
| 输入框 | 13px / 1.6 |
| 引用块正文 | 11.5px / 1.55，最多 2 行 |
| 建议问题 | 12.5px / 1.45 |
| 翻译卡片正文 | 13px / 1.68 |
| 欢迎标题 | `clamp(26px, 3.4vw, 32px)` 衬线 |
| 欢迎导语 | 13.5px / 1.75 |

### 动效

| 场景 | 时长 / 曲线 |
| --- | --- |
| 悬停、按钮底色 | 140–160ms `--pl-ease` |
| 抽屉开合 | 240ms（宽度 + 透明度） |
| 页面入场 | 500ms `--pl-ease-out`，前 3 页依次延迟 20/60/100ms |
| 消息入场 | 320ms |
| 弹窗出现 | 180ms，面板 200ms |
| 逐字光标 | 1.05s steps(1) 闪烁 |
| 进度条 | 120ms linear |

所有动画必须能被 `prefers-reduced-motion: reduce` 关掉——已在 `styles.css` 末尾统一处理，新增动画请沿用同一段落。

---

## 4. DOM 契约

最终结构（`?` = 可选节点）：

```html
<div class="pl-reader" data-chat-open="true">          <!-- 可选，仅用于调试钩子 -->

  <header class="pl-toolbar">
    <div class="pl-toolbar__left">
      <button class="pl-icon-btn" aria-label="返回书库"></button>   <!-- arrow-left -->
      <div class="pl-titleblock">
        <span class="pl-eyebrow">PaperLens</span>
        <h1 class="pl-title" title="…">论文标题</h1>
      </div>
    </div>

    <div class="pl-toolbar__center">
      <div class="pl-page-indicator">
        <button class="pl-icon-btn" aria-label="上一页"></button>     <!-- chevron-left -->
        <input class="pl-page-input" type="text" inputmode="numeric"
               value="1" aria-label="跳转到页码">
        <span class="pl-page-total">/ 24</span>
        <button class="pl-icon-btn" aria-label="下一页"></button>     <!-- chevron-right -->
      </div>
    </div>

    <div class="pl-toolbar__right">
      <div class="pl-zoom">
        <button class="pl-icon-btn" aria-label="缩小"></button>       <!-- minus -->
        <span class="pl-zoom-label">100%</span>
        <button class="pl-icon-btn" aria-label="放大"></button>       <!-- plus -->
      </div>
      <span class="pl-toolbar__divider"></span>
      <button class="pl-icon-btn" aria-label="适合宽度"></button>      <!-- maximize -->
      <button class="pl-icon-btn" aria-label="论文对话"
              aria-expanded="true" aria-controls="…"></button>       <!-- panel-right -->
    </div>
  </header>

  <div class="pl-body">
    <div class="pl-document">                     <!-- scroll container -->
      <div class="pl-progress" aria-hidden="true">
        <div class="pl-progress__bar" style="width: 0%"></div>
      </div>
      <div class="pl-pages">
        <div class="pl-page" data-page="1">
          <canvas></canvas>
          <div class="textLayer"></div>           <!-- PDF.js 原样，勿改 -->
          <div class="pl-page__skeleton"></div>   <!-- 渲染完成前，可选 -->
        </div>
      </div>
    </div>

    <aside class="pl-chat" data-open="true" aria-label="论文对话">
      <div class="pl-chat__head">
        <span class="pl-eyebrow">PaperLens · 24 页</span>
        <h2>论文对话</h2>
        <div class="pl-chat__actions">
          <button class="pl-icon-btn pl-icon-btn--sm" aria-label="新对话"></button>  <!-- rotate-ccw -->
          <button class="pl-icon-btn pl-icon-btn--sm" aria-label="关闭对话"></button> <!-- x -->
        </div>
      </div>

      <div class="pl-chat__messages">
        <div class="pl-empty"> … 见 §7 … </div>            <!-- 无消息时 -->

        <div class="pl-msg pl-msg--user">
          <div class="pl-msg__meta">你 · 14:32</div>
          <div class="pl-msg__body">…</div>
        </div>

        <div class="pl-msg pl-msg--assistant pl-msg--streaming">
          <div class="pl-msg__meta">PaperLens</div>
          <div class="pl-msg__body markdown-rendered">…</div>
          <div class="pl-msg__foot">                        <!-- 可选 -->
            <button class="pl-icon-btn" aria-label="复制回答"></button>
            <button class="pl-icon-btn" aria-label="重新生成"></button>
          </div>
        </div>
      </div>

      <div class="pl-chat__composer">
        <div class="pl-quote">                              <!-- 有引用时 -->
          <div class="pl-quote__text">
            <span class="pl-quote__src">引用 · 第 1 页</span>选中原文…
          </div>
          <button class="pl-quote__remove" aria-label="移除引用"></button>
        </div>

        <textarea rows="1" aria-label="向论文提问" placeholder="就这篇论文提问…"></textarea>

        <div class="pl-composer__actions">
          <button class="pl-scope" aria-haspopup="menu" aria-expanded="false">
            <span class="pl-scope__dot"></span>整篇论文 <svg…/>
          </button>
          <div class="…">
            <span class="pl-composer__hint">Enter 发送</span>
            <button class="pl-send" aria-label="发送"></button>   <!-- arrow-up -->
          </div>
        </div>
      </div>
    </aside>
  </div>

  <div class="pl-welcome"> … </div>      <!-- 无论文时：只渲染它，不要 toolbar / body -->
</div>

<div class="pl-popover is-translating" role="dialog" aria-label="选中文字操作">
  <div class="pl-popover__bar" role="toolbar" aria-label="选中文字操作">
    <button class="is-primary" aria-label="翻译">…</button>   <!-- languages -->
    <button aria-label="问 AI">…</button>                    <!-- sparkles -->
    <button aria-label="复制">…</button>                     <!-- copy -->
  </div>
  <div class="pl-popover__panel">                            <!-- 点「翻译」后出现 -->
    <div class="pl-popover__head">
      <span class="pl-popover__label">翻译</span>
      <button class="pl-langchip">简体中文 <svg…/></button>
      <button class="pl-icon-btn pl-icon-btn--sm" aria-label="关闭翻译"></button>
    </div>
    <div class="pl-popover__body">…</div>
    <div class="pl-popover__actions">
      <button class="pl-btn-text">复制译文</button>
      <button class="pl-btn-text is-accent">追问</button>
    </div>
  </div>
</div>
```

### 必须遵守的四个结构约定

1. **`.pl-progress` 必须是 `.pl-document` 的直接子元素。** 它靠 `order:-1` + `position:sticky` 贴顶，DOM 顺序无关，但**不能**放进 `.pl-pages`（否则会跟着列表滚动）。
2. **`.pl-popover` 放在 `.pl-reader` 里**（`position:relative` 的容器），不要放进 `.pl-document`，否则会被滚动容器裁切。
3. **`.pl-chat__head` 的子元素顺序 = eyebrow → h2 → actions**，CSS 用 grid-area 定位，中间插别的节点会错位。
4. **`.pl-page` 内的 `.textLayer` 不要加任何影响选择的样式**（不要 `pointer-events:none`、不要改 `opacity`、不要 `user-select:none`）。`styles.css` 只设置了 `::selection` 底色。

`hidden` 属性受支持（`.pl-reader [hidden]` 强制 `display:none`），可以放心用。

---

## 5. 状态表

| 元素 | 状态 | 写法 | 视觉 |
| --- | --- | --- | --- |
| 抽屉 | 打开 | `.pl-chat[data-open="true"]` | 占宽 360px，左边框 |
| 抽屉 | 关闭 | `data-open="false"` 或去掉属性 | 宽度收为 0 + 淡出，内容裁切 |
| 工具栏对话键 | 打开 | `.pl-icon-btn.is-active` | 陶土淡底 + 深色图标 |
| 页面 | 渲染中 | 子元素 `.pl-page__skeleton` | 纸面上的微光扫过 |
| 阅读舒适 | 夜间压暗 | `.pl-reader.is-dim` | 画布 `brightness(.88)`（可选设置） |
| 消息 | 流式中 | `.pl-msg--streaming` | 末行末尾 6px 光标闪烁；meta 变陶土色 |
| 发送键 | 生成中 | `.pl-send.is-stop` + `aria-label="停止生成"` | 灰底方块图标 |
| 发送键 | 空输入 | `disabled` | 透明度 .4，不可点 |
| 弹窗 | 翻译中 | `.pl-popover.is-translating` + 面板 | 正文末尾光标闪烁；首个 token 前用 `.pl-dots` |
| 弹窗 | 失败 | `.pl-popover.is-error` + `.pl-error` | 感叹号图标 + 说明 + 重试 |
| 弹窗 | 位置 | `data-placement="above|below"` | 仅作调试标记，不参与样式 |

抽屉关闭时请同步 `aria-expanded="false"`；`.pl-reader[data-chat-open]` 只是调试钩子，CSS 不依赖它。

---

## 6. 尺寸与间距

| 区块 | 规格 |
| --- | --- |
| 工具栏 | 高 52，左右内边距 12，三列 `1fr auto 1fr` |
| 图标按钮 | 30×30，圆角 6；小号 26×26；图标 16 / 14 |
| 页码胶囊 | 高 30，圆角 9，内含 24×24 按钮；输入框宽 34 |
| 页容器 | 内边距 `34px 20px 88px`（≤900px：`26px 14px 72px`） |
| 页面卡片 | 最大宽 720，圆角 3，页间距 32 |
| 进度条 | 高 2，贴顶，轨道为 7% 墨色 |
| 抽屉 | 宽 360；头部 padding `13px 12px 11px 16px`；消息区 `16px`；输入区 `10px 12px 12px` |
| 消息间距 | 20px；用户气泡最大宽 88%，内边距 `8px 12px` |
| 引用块 | 内边距 `7px 8px 7px 10px`，左侧 2px 陶土竖线，正文最多 2 行 |
| 输入框 | 最小高 40，最大高 168，圆角 9 |
| 发送键 | 30×30，圆角 9 |
| 弹窗胶囊 | 高 32，圆角 999，按钮内边距 11 |
| 弹窗面板 | 宽 320，内边距 `11px 13px 9px`，正文最大高 168 |
| 欢迎列 | 最大宽 540，整体水平居中 |
| 最近列表行 | 高约 44，图标 26×26 |

---

## 7. 关键交互

### 7.1 选区弹窗（最容易做错）

1. `selectionchange` / `mouseup` 只在 `.pl-document` 内监听；选区长度为 0 或跨页时关闭。
2. 取 `window.getSelection().getRangeAt(0).getBoundingClientRect()`，转成相对 `.pl-reader` 的坐标。
3. 宽度固定 320，**优先放在选区上方 9px**；若上方空间 < 弹窗高度 + 8，则翻到下方 9px。
4. 左右夹紧：`left ∈ [10, readerWidth - width - 10]`。
5. 点「翻译」时面板展开会让高度增加约 150px：**重新测量后整体上移**，保证面板底边仍距选区 9px。只给面板做入场动画，不要给 `top` 加 transition（会拖影）。
6. 弹窗随文档滚动重算位置（`scroll` 事件，passive）。用户开始新的选择时直接销毁重建；不要复用旧坐标。
7. 点击弹窗外部 / 按 `Esc` 关闭；关闭后把焦点交还给文档容器。

### 7.2 抽屉

- 桌面端占布局宽度，开合用 `flex-basis` 过渡；**不要**用 `display:none`（会丢掉过渡）。
- ≤900px 变为绝对定位浮层，从右侧滑入，背后有 18% 墨色遮罩（`::before`，fixed）。此时点击遮罩应关闭抽屉。
- 旧消息不销毁，切换论文时才清空。
- 新消息到达后滚到底部；用户手动上滚超过 80px 时暂停自动滚动，并显示「回到最新」入口（可选）。

### 7.3 流式

- 先插入一条 `.pl-msg.pl-msg--assistant.pl-msg--streaming`，逐块更新 `textContent` 后用 Obsidian 的 `MarkdownRenderer.render()` 重渲染整段（或增量渲染），**保留** `.pl-msg--streaming` 直到结束。
- 结束后移除 class，替换 `.pl-msg__foot`，把发送键从 `.is-stop` 切回发送。
- 出错时在消息体末尾追加一行 `.pl-error` 样式的内容，保留已生成的部分，不要清空。

### 7.4 键盘

| 键 | 行为 |
| --- | --- |
| `Enter` | 发送（输入框内，非输入法组合状态） |
| `Shift + Enter` | 换行 |
| `Esc` | 关闭弹窗 / 关闭抽屉（弹窗优先） |
| `PageUp` / `PageDown` | 文档获得焦点时翻页 |
| `Cmd/Ctrl + =` / `-` | 缩放 |

输入法组合中（`event.isComposing`）不得发送。

---

## 8. 文案表（中文，可直接抄）

### 工具栏

| 位置 | 文案 | 备注 |
| --- | --- | --- |
| eyebrow | `PaperLens` | 固定英文 |
| 返回 / 上一页 / 下一页 / 缩小 / 放大 / 适合宽度 | `返回书库` `上一页` `下一页` `缩小` `放大` `适合宽度` | 均为 aria-label |
| 页码输入 | aria-label `跳转到页码`，占位 `—` | |
| 页码总数 | `/ 24` | |
| 对话键 | `论文对话` / 已开：`关闭对话` | aria-expanded 同步 |

### 对话

| 位置 | 文案 |
| --- | --- |
| eyebrow | `PaperLens · 24 页`（页数动态） |
| 标题 | `论文对话` |
| 头部动作 | `新对话`、`关闭对话` |
| 消息元信息 | 助手 `PaperLens`；用户 `你 · 14:32` |
| 流式元信息 | `正在生成` |
| 消息操作 | `复制回答`、`重新生成` |
| 范围（默认） | `整篇论文`；菜单项：`整篇论文`、`当前页（第 3 页）`、`选中的段落` |
| 输入占位 | `就这篇论文提问…` |
| 发送 / 停止 | aria-label `发送` / `停止生成` |
| 键位提示 | `Enter 发送`（空输入时隐藏） |
| 引用标签 | `引用 · 第 1 页 · 引言`（页码与章节动态，可省略章节） |
| 移除引用 | `移除引用` |

### 对话空态

- 标题：`从这篇论文开始`
- 说明：`回答会标出原文位置，随时可以接着追问。`
- 小标签：`可以这样问`
- 建议：`用三句话概括这篇论文` / `第 3 节的实验设计有什么问题？` / `这篇工作有哪些局限？`
- 页脚：`对话默认读取整篇论文，可在左下角收窄范围。`

### 选区弹窗

| 位置 | 文案 |
| --- | --- |
| 按钮 | `翻译`、`问 AI`、`复制` |
| 面板标题 | `翻译` |
| 语言胶囊 | `简体中文`（默认），可切换 `繁體中文` / `English` / `日本語` |
| 关闭 | `关闭翻译` |
| 动作 | `复制译文`、`追问`、`重试` |
| 复制成功 | 按钮文字临时改为 `已复制`（1.4s） |
| 加载 | 仅三点动画，不写文字；超过 2s 可在下方补 `正在翻译…` |
| 错误 | 标题 `翻译失败，请稍后再试。` 说明 `若持续失败，请在设置中检查接口地址与密钥。` |
| 未配置 | `尚未配置接口，请前往设置。` + 动作 `打开设置` |
| 选中为空 | 不显示弹窗 |

### 欢迎页（无论文）

- eyebrow：`PaperLens`
- 标题：`打开一篇论文`
- 导语：`本地阅读，不离开书库。选中一段就地翻译，或把它带进对话里接着问。`
- 主按钮：`打开 PDF 文件`；次按钮：`从书库选择`
- 拖放提示：`也可以把 PDF 拖进这个窗口`
- 最近分组：`最近打开` / `全部论文`
- 行元信息示例：`24 页 · 今天`、`18 页 · 昨天`、`41 页 · 上周`
- 最近为空：`还没有打开过论文`
- 三条提示：
  1. `选中文字，点「翻译」就地读，点「问 AI」带进对话。`
  2. `对话默认读整篇论文，左下角可收窄到当前页。`
  3. `解析在本机完成，只有提问会离开书库。`

### 失败与边界

| 场景 | 文案 |
| --- | --- |
| 对话请求失败 | `请求失败，请检查接口设置。` + `重试` |
| 流式中断 | `网络中断，已保留上面的内容。` |
| 没有选中文字就点问 AI | 不发送，聚焦输入框 |
| 文件解析失败 | `无法读取这个 PDF，可能已加密或损坏。` |
| 页面渲染失败 | 页内显示 `这一页没能加载` + `重试` |

---

## 9. 设置页（Obsidian Setting API，用原生样式）

只需保证层级与文案，不要自绘。

### AI 接口

- 名称 `接口地址`，描述 `兼容 OpenAI 格式的 Base URL。`
- 名称 `API Key`，描述 `仅保存在本机插件数据中。`（password 输入）
- 名称 `模型`，描述 `例如 gpt-4o-mini、deepseek-chat。`
- 名称 `测试连接`，按钮 `测试`；结果行：`连接成功，模型可用。` / `连接失败：401 未授权。`

### 翻译

- 名称 `目标语言`，下拉：`简体中文`（默认）/ `繁體中文` / `English` / `日本語`
- 描述 `翻译结果会显示在选中的文字旁边。`

### 对话

- 名称 `上下文长度`，下拉：`短` / `标准`（默认）/ `长`，描述 `决定每次发送的正文规模。`
- 名称 `流式输出`，开关，默认开；描述 `逐字显示回答，可随时停止。`

### 关于

- `PaperLens 0.1.0`
- `PDF 解析在本地完成，只有提问与翻译会联网。`
- 按钮 `查看使用说明`

---

## 10. 可访问性

- 所有纯图标按钮必须有 `aria-label`（见 §8），不能只靠 `title`。
- 键盘焦点统一用 `--pl-accent` 62% 的 2px 外描边 + 2px 偏移；不要移除 `:focus-visible`。
- 抽屉、弹窗都是**非模态**：不要做焦点陷阱，不要 `aria-modal="true"`。
- 弹窗打开时按 `Esc` 关闭并把焦点还给文档；用键盘（而非鼠标）触发时，聚焦第一个动作。
- 流式文本所在容器加 `aria-live="polite"`，并在生成结束时更新一次完整文本；不要逐字播报。
- 进度条 `aria-hidden="true"`；页码输入框承担可访问的进度语义。
- 命中区域不小于 24×24（图标按钮 30×30 已满足）。
- 正文/次要文字对比度：`--text-muted` 用于 12px 以上，`--text-faint` 只用于 11px 以下且非必要的标签。

---

## 11. 实现注意事项

1. **`!important` 只有两处**：`[hidden]` 覆盖（必要）与 `prefers-reduced-motion`（行业惯例）。不要新增。
2. **`color-mix()` 与 `:has()` 是硬依赖**。Obsidian 1.4 起（Chromium 111+）均支持。若需兼容更老版本，请整体替换令牌与流式光标那一条选择器，不要在组件里逐个加回退。
3. **页面卡片永远白底**。深色主题只调画布与阴影；如用户抱怨刺眼，用可选的 `.is-dim`（`brightness(.88)`），不要给 canvas 加 `opacity`。
4. **滚动条**：`.pl-document` 使用 `scrollbar-gutter: stable`，避免翻页时页面左右跳动。
5. **页面容器**不要加 `contain: paint`（会裁掉弹窗）。
6. **不要给 `.pl-chat` 加 `transform`** 做开合动画：会让内部 `position:fixed` 的遮罩失效（移动端已用 `translateX` 处理关闭态，打开态必须保持 `transform: none`）。
7. Obsidian 的 `button` 默认样式较多，`styles.css` 用 `:where()` 零权重重置了字体与阴影；需要覆盖时直接写组件选择器即可，不必加权重。
8. 页码输入框在主题里可能带内阴影，已用 `box-shadow: none` 清除；`inputmode="numeric"` 让移动端弹数字键盘。
9. 可选：本地论文库弹窗可用 `.pl-library`（搜索框 + `.pl-recent__row` 列表），结构可复用欢迎页的最近列表，无需新样式。

---

## 12. 验收清单

- [ ] 浅色 / 深色下工具栏、画布、抽屉、弹窗四层可区分，页面始终是纸。
- [ ] 1440 / 1024 / 430 三个宽度下工具栏不重叠、抽屉按规则切换形态。
- [ ] 选中文字后弹窗出现在选区上方 9px；靠边时被夹紧；下方空间不足时翻到下方。
- [ ] 翻译展开时原文仍然可见（面板整体上移，不遮住高亮句）。
- [ ] 流式光标、停止按钮、失败重试三态齐全。
- [ ] Tab 键能走完所有控件，焦点环清晰；`Esc` 能关掉最上层。
- [ ] 开启「减弱动态效果」后没有任何位移或闪烁。
- [ ] 没有新增选择器泄漏到 `.pl-reader` / `.pl-popover` 之外。

---

## 13. v0.2 · Markdown 模式、文件选择器与宿主高度

> 本节补充 2026-11 的 Markdown 支持；前面 PDF/弹窗/对话规则仍然有效。

### 13.1 根状态与工具栏

- 阅读器根节点：`.pl-reader.is-markdown[data-kind="markdown"]`。
- 工具栏中心：PDF 用 `.pl-page-indicator`；Markdown 用 `.pl-doc-chip`（`file-text` 图标 + `Markdown`），CSS 同时支持 class 与 `data-kind` 两个钩子。
- Markdown 下隐藏 `.pl-page-indicator`、`.pl-zoom`、`.pl-fit-btn`、`.pl-toolbar__divider`（CSS 已实现）；对话按钮保留。
- 阅读面：`.pl-document > .pl-pages`（PDF，隐藏）与 `.pl-document > article.pl-markdown.markdown-rendered`（Markdown）。进度条 `.pl-progress` 仍是 `.pl-document` 直接子元素。
- Markdown 内边距/字号/代码/表格/引用/脚注/标注全部由 `.pl-markdown` 作用域控制，最大阅读宽度 720px。

### 13.2 状态

| 元素 | 状态 | 写法 |
| --- | --- | --- |
| Markdown 载入 | `.pl-markdown__loading` + `.pl-dots` + `<p>` |
| Markdown 空笔记 | `.pl-markdown__empty`，标题 `.pl-markdown__empty-title`，可含「打开文件」按钮 |
| Markdown 工具栏 | `.pl-doc-chip`（PDF 下隐藏） |
| Markdown 对话 | 标题「笔记对话」、eyebrow「PaperLens · 笔记」、范围按钮 `.pl-scope.is-static`（禁用，标签「整篇笔记」） |
| Markdown 引用 | 引用条只显示「引用」，不含页码 |

### 13.3 欢迎页 / 文件选择器

- 标题「打开一篇论文或笔记」；主按钮「打开文件」，次按钮「从书库选择」，二者都打开统一选择器。
- 操作区与拖放提示包在 `.pl-welcome__picker` 中；拖入文件时给 `.pl-welcome` 加 `.is-dragover`。
- 最近列表：PDF 显示 `文件夹 · 第 n 页 · 日期`；Markdown 显示 `笔记 · 日期`，图标加 `.is-note`。
- 拖放接受 PDF 和 Markdown；Markdown 以 UTF-8 文本写入 Vault，PDF 以二进制写入。
- 选择器为 Obsidian 原生 `FuzzySuggestModal`，列出 `.pdf`/`.md`/`.markdown`，按 mtime 降序；占位「选择 PDF 或 Markdown…」。

### 13.4 宿主高度（修复“Ribbon 打开空白页”）

```css
.view-content.paper-lens-view {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}
.view-content.paper-lens-view > .pl-reader {
  flex: 1 1 auto;
  min-height: 0;
}
```

首次通过 Ribbon/命令打开且没有阅读页时，插件会创建欢迎态标签页并立即打开文件选择器；已有文档时只唤回当前标签页。

## 14. v0.2.1 · MarkdownRenderer 空白修复

- Markdown 渲染改为 Obsidian 原生容器：`article.pl-markdown.markdown-preview-view.markdown-rendered > div.markdown-preview-sizer.markdown-preview-section`。
- 先激活/显示 leaf，再恢复 view state 与渲染；渲染后检查 sizer 是否真正有节点，空则重试一次；仍空则退化为 `.pl-markdown__fallback` 纯文本，保证不出现静默空白。
- 移除 `.pl-markdown` 的透明度入场动画；为原生 wrapper/sizer 显式恢复 `display/opacity/visibility/overflow/height/content-visibility`。
- 这与 Obsidian 1.14.x 的阅读视图 `queueRender(activeWindow)` 空白问题有关；建议 1.15.1+。

## 15. v0.2.3 · 思考过程与缓存用量

> 两个都属于助手消息的“附注”，永远比回答安静。样式已写入 `styles.css` §9b，本节只约定结构与状态。

### 15.1 思考过程（原生 `<details>`）

位置：助手 `.pl-msg` 内、`.pl-msg__meta` 之后、`.pl-msg__body` 之前。

```html
<details class="pl-reasoning">
  <summary class="pl-reasoning__summary">
    <span class="pl-reasoning__chevron"></span>
    <span class="pl-reasoning__label">思考过程</span>
    <span class="pl-reasoning__state">正在思考…</span>   <!-- 可选 -->
  </summary>
  <div class="pl-reasoning__body">纯文本的流式推理</div>
</details>
```

| 项 | 约定 |
| --- | --- |
| 默认状态 | 不带 `open`，即收起；`<details>` 自带键盘与 `aria-expanded` 语义，**不要**用 `hidden` 或自绘按钮替代 |
| 展开 | 由原生 `open` 属性控制；chevron 旋转 45°（收起点右，展开点下），仅 180ms 过渡 |
| 摘要行 | 11.5px `--text-muted`，500 字重，行高 1.45；`min-height: 24px`（触控命中高度），`width: fit-content`，悬停才出现 `--pl-hover` 淡底 |
| 状态文字 | 10.5px `--text-muted`（80% 不透明度），收起时仍可见；`正在思考…` 前有 4px 陶土圆点缓慢呼吸（`pl-think`，1.5s） |
| 完成态 | 文案改为 `已完成`，并给状态 span 加 `.is-done`（或 `data-state="done"`）；圆点隐藏。也可以直接去掉 state 节点 |
| 正文 | 12px / 1.66 `--text-muted`，`white-space: pre-wrap`；左侧 2px `--pl-hairline-strong` 竖线 + 3% 墨色淡底，右上/右下圆角 6px |
| 限高 | `max-height: 240px` + `overflow-y: auto` + `overscroll-behavior: contain`；超出在块内滚动，不推动整条回答 |
| 内容安全 | `__body` 只放 `textContent`（`white-space: pre-wrap`），**不得**塞入 Markdown 渲染结果或模型返回的 HTML |
| 动效 | 展开时正文 180ms 淡入上移 2px；`prefers-reduced-motion` 已在文件末尾统一关掉 |
| 焦点 | 摘要行 `:focus-visible` 用统一的 2px 陶土 62% 描边（与按钮一致） |

### 15.2 缓存用量

位置：助手 `.pl-msg` 的最末（`.pl-msg__foot` 之后）。仅在缓存命中 token > 0 时渲染，为 0 时**不要**输出空节点。

```html
<div class="pl-msg__usage">缓存命中 1,234 tokens</div>
```

- 10.5px `--text-faint`，tabular-nums，单行不换行；行首 3px 陶土点（50% 透明度）作为唯一标记，不新增图标或颜色。
- 数字格式由 TS 处理（建议 `toLocaleString("en-US")`），视觉层只负责排版；不要在这里加千分位样式或单位换算。
- 不属于 `.pl-msg__foot`，不受“悬停才显示”影响；它在回答结束后常驻，但对比度低于正文与引用。

### 15.3 设置页（原生，无新增样式）

v0.2.3 的 `历史轮数` 与 `系统提示词` 全部使用 Obsidian `Setting` API，沿用 §9 的原生排版，**不要**新增 CSS 类或自绘控件。建议文案：

| 名称 | 描述 |
| --- | --- |
| `历史轮数` | `随每次请求发送的最近对话轮数。` |
| `系统提示词` | `附加在每次对话前的系统指令，留空则使用默认。` |

### 15.4 验收

- [ ] 助手消息默认只显示一行「思考过程」，不挤压回答的阅读起点。
- [ ] 点击摘要行可展开，正文在 240px 内滚动；长文不会把整条消息撑高。
- [ ] 浅色 / 深色下摘要、正文、缓存行都清晰但不抢眼；无新增色值。
- [ ] 缓存行为 0 时不渲染；示例 `缓存命中 1,234 tokens` 不换行。
- [ ] 减弱动态效果开启后，chevron、圆点、正文入场都没有动画。
- [ ] 思考过程内容按纯文本处理，不解析模型输出中的 HTML。

预览截图钩子：`preview.html#thread-top`（收起态）、`#reasoning`（全部展开）、`#noqa`（隐藏预览控制条）。

---

## 16. v0.2.4 · 追问、打开入口与用量行

- 阅读器 Ribbon 不再自动弹选择器；欢迎页只保留一个主按钮「打开文件」。
- 输入区新增 `.pl-scope.pl-followup` 追问开关，默认关闭；开启时加 `.is-active`，`aria-pressed="true"`。位置紧跟范围按钮，右侧发送区由 `margin-left:auto` 推到行尾。
- 用量行 `.pl-msg__usage` 文本改为：`12.3 tok/s · 缓存 78%`（无某项则省略）；`title` 为 `输入缓存 1,234 · 输入未缓存 456 · 输出 789`。
- 追问轮数上限设置仅在追问开启时生效；默认 8，范围 0–20。
