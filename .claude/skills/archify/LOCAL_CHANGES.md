# Local integration changes

Upstream: `https://github.com/tt-a1i/archify`

Pinned release: `v2.16.0`

Pinned commit: `c826e6c3a7abad19c0f3cd1ca57207d54b1ad8de`

This vendored runtime differs from the pinned upstream release in four intentional ways:

1. `assets/template.html` does not load Google Fonts. Generated artifacts use the existing system-font fallback stack and make no font-network request; bundled rendered examples are regenerated from this offline template.
2. `SKILL.md` disables the automatic update-awareness request. Upgrades are explicit maintenance work, not a side effect of authoring a diagram.
3. `SKILL.md` defines the boundary with `plantuml-in-markdown` and requires documentation PNGs to use the Viewer-native canonical **Export → PNG** path; `visual-check` screenshots remain temporary evidence only.
4. `package.json` retains only zero-install runtime identity and engine metadata. Upstream development scripts, dev dependencies, tests, and lockfiles are not vendored into the application repository.

Reapply and revalidate these changes whenever the pinned source is updated. The upstream MIT license remains unchanged in `LICENSE`.
