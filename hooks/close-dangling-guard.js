#!/usr/bin/env node
'use strict';
// 已刪 hook 的墓碑，讓未重載的席位不報錯。刪除日期：2026-12-08。
if (require.main === module) {
  try { require('fs').readFileSync(0); } catch (_) { /* drain stdin; missing fd is still a silent pass */ }
  process.exit(0);
}
