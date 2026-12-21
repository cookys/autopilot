// scripts/lib/ts-ext-hooks.js — ESM resolve hook that retries an extensionless relative import with `.ts` appended.
// The mods/* render chain imports extensionlessly (the plugin test runner resolves that way); bare node does not.
// Used by scripts that drive the real render code from plain node, e.g. `node --import ./scripts/lib/ts-ext-register.js mods/live/three-col-width-check.mts`.
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context)
  } catch (e) {
    const rel = specifier.startsWith('.') || specifier.startsWith('/')
    if ((e?.code === 'ERR_MODULE_NOT_FOUND' || e?.code === 'ERR_UNKNOWN_FILE_EXTENSION') && rel) return await next(specifier + '.ts', context)
    throw e
  }
}
