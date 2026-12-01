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
    rules: {
      // The community scanner prefers Obsidian's DOM helpers over
      // document.createElement(); create from the real parent element so
      // popout windows keep the right document.
      "obsidianmd/prefer-create-el": "error",
      // The community scanner rejects static inline styles; keep them in
      // styles.css and clear dynamic ones with removeProperty().
      "obsidianmd/no-static-styles-assignment": "error",
      // This plugin version of the rule misses two scanner-reported shapes:
      // clearing with setProperty(prop, "") and static CSS custom properties.
      // Both belong in styles.css or removeProperty(), so reject them here.
      "no-restricted-syntax": [
        "error",
        {
          selector:
            'CallExpression[callee.property.name="setProperty"][arguments.1.value=""]',
          message:
            'Clear inline styles with style.removeProperty("<prop>"), not setProperty(<prop>, "").',
        },
        {
          selector:
            'CallExpression[callee.property.name="setProperty"][arguments.0.value=/^--/][arguments.1.type="Literal"]',
          message:
            "Static CSS custom properties belong in styles.css; only set custom properties whose value is computed.",
        },
      ],
    },
  },
  {
    // Streaming requires the browser fetch API; Obsidian's requestUrl cannot
    // stream.
    files: ["src/ai/client.ts"],
    rules: {
      "no-restricted-globals": "off",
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
