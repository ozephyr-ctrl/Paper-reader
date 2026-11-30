import obsidianmd from "eslint-plugin-obsidianmd";

export default [
  {
    ignores: [
      "node_modules/**",
      "main.js",
      "main.js.map",
      "tools/**",
      "design/**",
      "docs/**",
      "release/**",
      "**/*.d.ts",
    ],
  },
  ...obsidianmd.configs.recommended,
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // Streaming requires the browser fetch API; Obsidian's requestUrl cannot
    // stream. Node-based store tests have no window, so the bare timer fallback
    // is intentional.
    files: ["src/ai/client.ts", "src/store.ts"],
    rules: {
      "no-restricted-globals": "off",
      "obsidianmd/prefer-window-timers": "off",
    },
  },
  {
    // The plugin supports Obsidian 1.11.4 for SecretStorage, while the
    // declarative settings API (and its settings search integration) starts at
    // 1.13.0. Classic PluginSettingTab is intentional for now.
    files: ["src/settings.ts"],
    rules: {
      "obsidianmd/settings-tab/prefer-setting-definitions": "off",
    },
  },
];
