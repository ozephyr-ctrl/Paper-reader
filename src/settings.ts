import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import { AIError } from "./ai/client";
import type PaperLensPlugin from "./main";
import type { ReasoningEffort } from "./types";

const TARGET_LANGUAGES = ["简体中文", "繁體中文", "English", "日本語"];

const CONTEXT_OPTIONS: Record<string, number> = {
  短: 8000,
  标准: 24000,
  长: 60000,
};

function contextLabel(maxChars: number): string {
  if (maxChars <= 12000) return "短";
  if (maxChars <= 40000) return "标准";
  return "长";
}

function clampHistoryTurns(value: number): number {
  if (!Number.isFinite(value)) return 8;
  return Math.min(20, Math.max(0, Math.round(value)));
}

function clampChatWidthPercent(value: number): number {
  if (!Number.isFinite(value)) return 30;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function describeConnectionError(error: unknown): string {
  if (error instanceof AIError) {
    if (error.code === "not-configured") {
      return "连接失败：请先填写接口地址、API Key 与模型。";
    }
    if (error.code === "aborted") return "连接已取消。";
    if (error.status) {
      const labels: Record<number, string> = {
        400: "400 请求格式有误",
        401: "401 未授权",
        403: "403 禁止访问",
        404: "404 接口不存在",
        429: "429 请求过多",
      };
      const label = labels[error.status];
      if (label) return `连接失败：${label}。`;
      const detail = error.message.replace(
        /^AI request failed with HTTP \d+:?\s*/i,
        "",
      );
      return `连接失败：${error.status} ${detail || "请求被拒绝。"}`;
    }
    if (error.code === "network") return "连接失败：网络不可用。";
    if (error.code === "empty") return "连接成功，但模型没有返回内容。";
    return `连接失败：${error.message}`;
  }
  return "连接失败：未知错误。";
}

export class PaperLensSettingTab extends PluginSettingTab {
  private readonly plugin: PaperLensPlugin;
  private promptSaveTimer: number | null = null;

  constructor(app: App, plugin: PaperLensPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("AI 接口").setHeading();

    new Setting(containerEl)
      .setName("接口地址")
      .setDesc("兼容 OpenAI 格式的 Base URL。")
      .addText((text) =>
        text
          .setPlaceholder("https://api.openai.com/v1")
          .setValue(this.plugin.settings.apiBaseUrl)
          .onChange(async (value) => {
            this.plugin.settings.apiBaseUrl = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("API Key")
      .setDesc("保存在本机 Obsidian SecretStorage 中，不会写入 data.json。")
      .addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "off";
        text
          .setPlaceholder("sk-…")
          .setValue(this.plugin.settings.apiKey)
          .onChange((value) => {
            this.plugin.settings.apiKey = value.trim();
          });
        text.inputEl.addEventListener("blur", () => {
          void this.plugin.saveSettings();
        });
        text.inputEl.addEventListener("keydown", (event) => {
          if (event.key === "Enter") text.inputEl.blur();
        });
      });

    new Setting(containerEl)
      .setName("模型")
      .setDesc("例如 gpt-4o-mini、deepseek-chat。")
      .addText((text) =>
        text
          .setPlaceholder("gpt-4o-mini")
          .setValue(this.plugin.settings.model)
          .onChange(async (value) => {
            this.plugin.settings.model = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    let resultEl: HTMLElement | null = null;
    new Setting(containerEl)
      .setName("测试连接")
      .setDesc("保存设置后检查接口、密钥与模型是否可用。")
      .addButton((button) => {
        button.setButtonText("测试").onClick(async () => {
          const original = button.buttonEl.textContent ?? "测试";
          button.setDisabled(true);
          button.setButtonText("测试中…");
          if (resultEl) {
            resultEl.hidden = false;
            resultEl.setText("正在连接…");
          }

          try {
            await this.plugin.saveSettings();
            const model = await this.plugin.ai.testConnection();
            const message = `连接成功，模型可用${model ? `（${model}）` : ""}。`;
            if (resultEl) resultEl.setText(message);
            new Notice(message);
          } catch (error) {
            const message = describeConnectionError(error);
            if (resultEl) resultEl.setText(message);
            new Notice(message);
          } finally {
            button.setDisabled(false);
            button.setButtonText(original);
          }
        });
      });

    resultEl = containerEl.createDiv({
      cls: "setting-item-description paper-lens-test-result",
    });
    resultEl.hidden = true;
    resultEl.setAttribute("aria-live", "polite");

    new Setting(containerEl).setName("翻译").setHeading();

    new Setting(containerEl)
      .setName("目标语言")
      .setDesc("翻译结果会显示在选中的文字旁边。")
      .addDropdown((dropdown) => {
        for (const language of TARGET_LANGUAGES) {
          dropdown.addOption(language, language);
        }
        const current = TARGET_LANGUAGES.includes(
          this.plugin.settings.targetLanguage,
        )
          ? this.plugin.settings.targetLanguage
          : "简体中文";
        dropdown.setValue(current).onChange(async (value) => {
          this.plugin.settings.targetLanguage = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl).setName("对话").setHeading();

    new Setting(containerEl)
      .setName("上下文长度")
      .setDesc("决定每次发送的正文规模。")
      .addDropdown((dropdown) => {
        for (const [label, _chars] of Object.entries(CONTEXT_OPTIONS)) {
          dropdown.addOption(label, label);
        }
        dropdown
          .setValue(contextLabel(this.plugin.settings.maxContextChars))
          .onChange(async (value) => {
            const chars = CONTEXT_OPTIONS[value];
            if (chars) {
              this.plugin.settings.maxContextChars = chars;
              await this.plugin.saveSettings();
            }
          });
      });

    new Setting(containerEl)
      .setName("流式输出")
      .setDesc("逐字显示回答，可随时停止。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.stream).onChange(async (value) => {
          this.plugin.settings.stream = value;
          await this.plugin.saveSettings();
        }),
      );

    const chatWidthSetting = new Setting(containerEl)
      .setName("对话栏宽度")
      .setDesc("占阅读器宽度百分比（0–100）；窄屏浮层不受影响。");
    chatWidthSetting.addSlider((slider) =>
      slider
        .setLimits(0, 100, 1)
        .setValue(clampChatWidthPercent(this.plugin.settings.chatWidthPercent))
        .onChange(async (value) => {
          this.plugin.settings.chatWidthPercent =
            clampChatWidthPercent(value);
          await this.plugin.saveSettings();
          this.plugin.applyChatWidth();
        }),
    );

    new Setting(containerEl)
      .setName("追问轮数上限")
      .setDesc("仅开启“追问”时生效；一轮=提问+回答；0=不携带历史。")
      .addSlider((slider) =>
        slider
          .setLimits(0, 20, 1)
          .setValue(clampHistoryTurns(this.plugin.settings.historyTurns))
          .onChange(async (value) => {
            this.plugin.settings.historyTurns = clampHistoryTurns(value);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("系统提示词")
      .setDesc(
        "留空使用内置提示词；填写后将替换内置 system 指令，文档上下文仍会自动附加；对下一次提问生效。",
      )
      .addTextArea((text) => {
        text.inputEl.rows = 6;
        text
          .setPlaceholder("例如：用中文回答，先给结论再给证据…")
          .setValue(this.plugin.settings.systemPrompt)
          .onChange((value) => {
            this.plugin.settings.systemPrompt = value;
            this.schedulePromptSave();
          });
        text.inputEl.addEventListener("blur", () => {
          this.savePromptNow();
        });
      });

    new Setting(containerEl)
      .setName("思考强度")
      .setDesc(
        "仅对支持推理强度的接口生效（DeepSeek、OpenAI、OpenRouter）；其他兼容接口会自动忽略此设置。",
      )
      .addDropdown((dropdown) => {
        const options: Array<[ReasoningEffort, string]> = [
          ["default", "默认（模型决定）"],
          ["low", "低"],
          ["medium", "中"],
          ["high", "高"],
          ["max", "最高"],
        ];
        for (const [value, label] of options) {
          dropdown.addOption(value, label);
        }
        dropdown
          .setValue(this.plugin.settings.reasoningEffort)
          .onChange(async (value) => {
            this.plugin.settings.reasoningEffort = value as ReasoningEffort;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("DeepSeek 缓存")
      .setDesc(
        "DeepSeek 会自动缓存稳定的提示词前缀，无需额外配置；命中情况会显示在回答下方。",
      );

    new Setting(containerEl).setName("关于").setHeading();

    new Setting(containerEl)
      .setName(`PaperLens ${this.plugin.manifest.version}`)
      .setDesc("PDF 解析在本地完成，只有提问与翻译会联网。")
      .addButton((button) =>
        button.setButtonText("查看使用说明").onClick(() => {
          new Notice("使用说明见插件目录中的 README.md。");
        }),
      );
  }

  private schedulePromptSave(): void {
    const win = this.containerEl.ownerDocument.defaultView;
    if (!win) {
      void this.plugin.saveSettings();
      return;
    }
    if (this.promptSaveTimer !== null) win.clearTimeout(this.promptSaveTimer);
    this.promptSaveTimer = win.setTimeout(() => {
      this.promptSaveTimer = null;
      void this.plugin.saveSettings();
    }, 500);
  }

  private savePromptNow(): void {
    const win = this.containerEl.ownerDocument.defaultView;
    if (this.promptSaveTimer !== null) {
      win?.clearTimeout(this.promptSaveTimer);
      this.promptSaveTimer = null;
    }
    void this.plugin.saveSettings();
  }
}
