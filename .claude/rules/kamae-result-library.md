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
or `option-t` patterns. Add `@praha/byethrow` to `package.json` (with pnpm) in
the first change that actually returns a Result.
