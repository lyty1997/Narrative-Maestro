/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：配置项目 TypeScript 与 JavaScript 的静态检查范围和规则。
 */

import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "coverage/**",
      ".vitest/**",
      ".claude/skills/archify/**",
      "apps/**/.next/**",
      "commitlint.config.cjs",
      "eslint.config.js",
      // TS 源码目录里的编译产物（误跑 tsc 的 emit），与 .gitignore / .prettierignore 同步——不参与 lint
      "packages/*/src/**/*.js",
      "packages/*/src/**/*.d.ts",
      "packages/*/src/**/*.js.map"
    ]
  },
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": ["error", { prefer: "type-imports" }],
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-unnecessary-condition": "error",
      "@typescript-eslint/prefer-nullish-coalescing": "error",
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        {
          allowBoolean: false,
          allowNumber: true
        }
      ],
      "@typescript-eslint/switch-exhaustiveness-check": "error"
    }
  },
  {
    // 工具脚本（纯 Node，不纳入 app tsconfig 类型图）：保留语法 lint，关掉依赖类型信息的 type-checked 规则
    files: ["scripts/**/*.{mjs,js}"],
    ...tseslint.configs.disableTypeChecked
  }
);
