/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：配置双语 Conventional Commit 的类型、scope 与正文校验规则。
 */

module.exports = {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "body-max-line-length": [0],
    "footer-max-line-length": [0],
    "subject-empty": [2, "never"],
    "subject-full-stop": [2, "never", "."],
    "type-enum": [2, "always", ["feat", "fix", "docs", "style", "refactor", "test", "chore"]],
    "scope-enum": [
      2,
      "always",
      ["api", "web", "shared", "agents", "data", "llm", "docs", "infra", "tests", "repo"]
    ]
  }
};
