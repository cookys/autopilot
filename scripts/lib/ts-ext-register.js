// scripts/lib/ts-ext-register.js — installs ts-ext-hooks (see that file). usage: node --import ./scripts/lib/ts-ext-register.js <script>
import { register } from 'node:module'
register('./ts-ext-hooks.js', import.meta.url)
