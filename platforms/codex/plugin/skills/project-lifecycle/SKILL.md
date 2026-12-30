---
name: project-lifecycle
description: >
  Bootstrap, organize, or archive project docs and INDEX.
  Use when: "archive this project", "歸檔這個專案".
  Not for: authoring plans (→ references/plan-template.md), next work (→ next), quality gates (→ quality-pipeline).
---

> 不選引擎：派工由呼叫端經 scripts/dispatch.js 或 scripts/resolve-dispatch.sh 依 scripts/lib/routing-table.json 決定，本檔不寫死引擎或順序。

# Project Lifecycle

## Project Config (auto-injected)
!`cat .claude/project-lifecycle-config.md 2>/dev/null || true`

| Phase | Reference | When |
|-------|-----------|------|
| **Bootstrap** | [references/plan-bootstrap.md](references/plan-bootstrap.md) | After plan approval for L/XL projects |
| **Structure** | [references/project-structure.md](references/project-structure.md) | Creating project dirs, organizing docs |
| **Archive** | [references/project-archive.md](references/project-archive.md) | Finishing a development branch, user says "archive" |
