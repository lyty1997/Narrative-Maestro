---
name: markdown-plantuml
description: Validate PlantUML diagrams embedded in Markdown. Use when Codex needs to create, edit, debug, or verify Markdown documents containing PlantUML fenced blocks, or when PlantUML rendering errors need to be diagnosed.
---

<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：说明《Markdown PlantUML》技能的适用范围、执行流程与验证方式。
-->

# Markdown PlantUML

Use this skill when the user explicitly chooses PlantUML, an existing Markdown document contains fenced PlantUML, or the selected illustration needs an inline, text-diff-friendly PlantUML source. Polished standalone interactive illustrations use the project Archify workflow instead; never maintain equivalent sources in both tools.

## Core Workflow

1. Locate the target Markdown file.
2. If the file contains PlantUML diagrams, run `scripts/compile-plantuml.ps1`.
3. Fix syntax errors using the PlantUML compiler output.
4. Re-run compilation until every diagram produces a non-empty PNG or SVG.
5. Report whether PlantUML compilation actually succeeded.

## PlantUML Validation

Run from the current project root:

```powershell
powershell -ExecutionPolicy Bypass -File <skill-dir>/scripts/compile-plantuml.ps1 <markdown-path>
```

Useful variants:

```powershell
powershell -ExecutionPolicy Bypass -File <skill-dir>/scripts/compile-plantuml.ps1 <markdown-path> -ExtractOnly
powershell -ExecutionPolicy Bypass -File <skill-dir>/scripts/compile-plantuml.ps1 <markdown-path> -JarPath C:\tools\plantuml.jar -Format svg
```

The script writes generated files to `.plantuml/<markdown-stem>/` next to the Markdown file.

Jar lookup order:

1. `-JarPath`
2. `PUML_JAR`
3. `PLANTUML_JAR`
4. `tools/plantuml.jar` relative to the current project root
5. Chocolatey and common local paths

If Java or PlantUML jar is missing, say that local PlantUML compilation was not completed. Do not claim the diagram was verified.

## Diagram Rules

- Use fenced `plantuml` blocks.
- Use PlantUML for inline architecture, flow, sequence, state, relationship, ERD, and swimlane diagrams selected by the project routing rule.
- Do not default to swimlane diagrams. Pick the diagram type based on what the image must explain.
- Keep directory trees as plain text when they are just directory trees.
- After editing diagrams, compile all diagrams in the file before calling the work done.
- Markdown visual preview is handled outside Codex, for example by pasting the Markdown source into SiYuan Note. This skill only validates PlantUML assets.
