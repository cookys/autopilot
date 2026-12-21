// mods/core/locale.ts — locale choice shared by every-seat mods (viewer) and the pane.
// Pure: no `$`, no fs. Callers read config / env / language and hand the inputs to `resolveLocale`.

export type Locale = 'en' | 'zh-TW'
export type Vars = Record<string, string | number>

// Claude Code's own language setting is free text ("正體中文台灣用語", "Traditional Chinese", "zh-TW", "English"…): map by pattern.
// No other Chinese variant is claimed until someone ships it, so everything else is en.
export function localeFromLanguage(text: string): Locale {
  return /正體|繁體|台灣|zh[-_]?tw|zh[-_]?hant|traditional/i.test(text) ? 'zh-TW' : 'en'
}

// LANG / LC_ALL style value: zh_TW.UTF-8, zh_TW, zh-TW -> zh-TW; anything else -> en
export function localeFromPosix(text: string): Locale {
  return /^zh[-_]TW/i.test(text) ? 'zh-TW' : 'en'
}

const asLocale = (v: unknown): Locale | null => (v === 'en' || v === 'zh-TW' ? v : null)

export type LocaleInputs = {
  config: unknown // ~/.autopilot/config.json ui.locale: "en" | "zh-TW" | "auto"
  env: string | null | undefined // AUTOPILOT_LOCALE
  language: string | null | undefined // Claude Code's language setting (the /config row or settings.json)
  lang: string | null | undefined // LC_ALL, else LANG
}

// ui.locale (explicit) > AUTOPILOT_LOCALE (explicit) > the Claude Code language setting > LC_ALL / LANG > en. "auto" / absent / unknown falls through.
export function resolveLocale(i: LocaleInputs): Locale {
  const c = asLocale(i.config)
  if (c !== null) return c
  const e = asLocale(i.env)
  if (e !== null) return e
  if (typeof i.language === 'string' && i.language.trim() !== '') return localeFromLanguage(i.language)
  if (typeof i.lang === 'string' && i.lang.trim() !== '') return localeFromPosix(i.lang.trim())
  return 'en'
}
