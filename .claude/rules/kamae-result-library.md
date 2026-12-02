---
name: result-library
description: This project uses @praha/byethrow for Result types
applies-to: "*"
type: library-preference
alwaysApply: false
---

This project uses `@praha/byethrow` for Result types. Skip the auto-detection
step in `kamae/SKILL.md`. When error handling is in scope, load
`result-libraries/byethrow.md` directly. Do not propose `neverthrow`, `fp-ts`,
or `option-t` patterns. If `@praha/byethrow` is not yet in `package.json`, add
it in the change that returns a Result, with
`pnpm add -E @praha/byethrow@<version>`. Choose a version published at least
one week ago (`minimumReleaseAge` in `pnpm-workspace.yaml`).
