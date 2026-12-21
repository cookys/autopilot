// mods/live/i18n.ts — the live mod's string tables and locale choice (evidence/2026-10-10-tui-v2/i18n.md).
//
// A hooks module can import only code files, never .json, so `locales/en.json` and `locales/zh-TW.json` (the editable sources) are
// compiled into `locales.ts` by `gen-locales.js` (`node mods/live/gen-locales.js` writes it, `--check` fails on drift, a missing id,
// a placeholder mismatch or an id the code uses but en lacks; run-tests.sh runs the check first). This file stays pure: no `$`,
// no fs. register.ts reads the config / env / Claude Code language once per tick and hands the answer to `resolveLocale`.
// Locale choice itself lives in mods/core/locale.ts so every-seat mods import core, not the pane.

import { EN, ZH_TW } from './locales.ts'
import type { Locale, Vars } from '../core/locale.ts'
export type { Locale, Vars, LocaleInputs } from '../core/locale.ts'
export { localeFromLanguage, localeFromPosix, resolveLocale } from '../core/locale.ts'

export type T = (id: string, vars?: Vars) => string

const TABLES: Record<Locale, Record<string, string>> = { en: EN, 'zh-TW': ZH_TW }

// The text of one id. Order: the active locale, then en, then the id itself (visible and greppable, never throws).
// `{name}` placeholders take a value from `vars`; an unknown placeholder stays as written. A counted noun has `<id>.one` / `<id>.other`
// in the table, chosen by `vars.n` (en: 1 = one, else other; zh-TW repeats the same text for both).
export function makeT(locale: Locale): T {
  const own = TABLES[locale]
  return (id: string, vars?: Vars): string => {
    let key = id
    if (vars !== undefined && typeof vars.n === 'number') {
      const form = id + (vars.n === 1 ? '.one' : '.other')
      if (own[form] !== undefined || EN[form] !== undefined) key = form
    }
    const text = own[key] ?? EN[key] ?? key
    return vars === undefined ? text : text.replace(/\{(\w+)\}/g, (m, name: string) => (vars[name] === undefined ? m : String(vars[name])))
  }
}

export const T_EN: T = makeT('en')
