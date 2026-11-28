import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const distDir = path.resolve(__dirname, '../dist')
const ABS_PATH_RE = /(?:\/Users\/|\/home\/)[^\s'"`*)}\]]+/g

const files = await readdir(distDir)
for (const name of files) {
  if (!name.endsWith('.js') && !name.endsWith('.mjs') && !name.endsWith('.cjs') && !name.endsWith('.d.ts')) {
    continue
  }
  const fullPath = path.join(distDir, name)
  const original = await readFile(fullPath, 'utf8')
  // Strip tsdown/rolldown region comments (which may include module paths)
  const cleaned = original.replace(/^[ \t]*\/\/#(?:region|endregion)\b[^\r\n]*\r?\n?/gm, '')
  if (cleaned !== original) {
    await writeFile(fullPath, cleaned, 'utf8')
  }
  const leaked = cleaned.match(ABS_PATH_RE)
  if (leaked) {
    throw new Error(`Absolute machine path leaked in dist/${name}: ${leaked[0]}`)
  }
}
console.log('Verified dist/*: stripped region comments and confirmed zero /Users/ or /home/ absolute paths')
