// BL-0451: a look card with no look_target opens the first LOCAL attachment only.
// URI-scheme attachments (https, file:, …) are not passed to the viewer as paths.
// Run: HOME=$(mktemp -d) timeout 600 heavy-run -- node --test mods/live/look-attach.test.js
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

let ui
test.before(async () => {
  ui = await import(path.join(__dirname, 'ui.ts'))
})

test('firstLocalAttachTarget skips URI schemes and strips a trailing :<line> or :end', () => {
  assert.equal(ui.firstLocalAttachTarget(undefined), null)
  assert.equal(ui.firstLocalAttachTarget([]), null)
  assert.equal(ui.firstLocalAttachTarget(['https://example.com/a']), null)
  assert.equal(ui.firstLocalAttachTarget(['file:///tmp/x', 'javascript:alert(1)']), null)
  assert.deepEqual(ui.firstLocalAttachTarget(['https://example.com/a', ' mods/live/ui.ts:12 ']), { path: 'mods/live/ui.ts', line: 12 })
  assert.deepEqual(ui.firstLocalAttachTarget(['notes/a.md:end']), { path: 'notes/a.md', line: 'end' })
  assert.deepEqual(ui.firstLocalAttachTarget(['ui.ts:end']), { path: 'ui.ts', line: 'end' })
  assert.deepEqual(ui.firstLocalAttachTarget(['src/plain.ts']), { path: 'src/plain.ts', line: null })
  assert.equal(ui.firstLocalAttachTarget(['https:12', 'FILE:3', 'data:end', 'ftp:12', 'tel:5']), null)
  assert.deepEqual(ui.firstLocalAttachTarget(['./Makefile:12']), { path: './Makefile', line: 12 })
})

test('LOOK_PRESS wiring uses firstLocalAttachTarget and does not open attachments[0] raw', () => {
  const src = fs.readFileSync(path.join(__dirname, 'register.ts'), 'utf8')
  assert.match(src, /firstLocalAttachTarget\(/)
  assert.doesNotMatch(src, /attachments as string\[\]\)\[0\]/)
})
