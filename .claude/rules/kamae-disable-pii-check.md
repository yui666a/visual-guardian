---
name: disable-pii-check
description: Disable PII protection check (no personal data is handled)
applies-to: kamae-review
type: check-toggle
check: pii-protection
enabled: false
alwaysApply: false
---

This project handles no personal information. Site configs and results hold
company names and public page URLs only. Skip the PII protection check during
reviews. Do not flag bare `string` fields as missing `Sensitive<T>`.
