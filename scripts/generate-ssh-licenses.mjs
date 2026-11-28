import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const rootRequire = createRequire(path.join(rootDir, 'package.json'))

const LICENSE_FILES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENSE-MIT', 'LICENSE.MIT']

function collectDependencyGraph(entryName, fromRequire, seen = new Map()) {
  let pkgJsonPath
  try {
    pkgJsonPath = fromRequire.resolve(`${entryName}/package.json`)
  } catch {
    return seen
  }
  const pkgDir = path.dirname(pkgJsonPath)
  const key = pkgDir
  if (seen.has(key)) return seen

  const pkg = JSON.parse(fromRequire('node:fs').readFileSync(pkgJsonPath, 'utf8'))
  seen.set(key, { name: pkg.name ?? entryName, version: pkg.version ?? '', dir: pkgDir })

  const childRequire = createRequire(pkgJsonPath)
  const deps = Object.keys(pkg.dependencies ?? {})
  for (const dep of deps) {
    collectDependencyGraph(dep, childRequire, seen)
  }
  return seen
}

async function readLicense(pkgDir) {
  for (const filename of LICENSE_FILES) {
    const candidate = path.join(pkgDir, filename)
    if (existsSync(candidate)) {
      return (await readFile(candidate, 'utf8')).trim()
    }
  }
  return null
}

async function main() {
  const graph = collectDependencyGraph('ssh2', rootRequire)
  const entries = [...graph.values()].sort((a, b) => a.name.localeCompare(b.name))
  if (entries.length === 0) {
    throw new Error('Failed to resolve ssh2 package for license generation')
  }

  const notices = []
  for (const entry of entries) {
    const license = await readLicense(entry.dir)
    if (!license) continue
    notices.push(`${entry.name}${entry.version ? `@${entry.version}` : ''}\n${license}`)
  }

  if (notices.length === 0) {
    throw new Error('No license texts collected for ssh2 dependency graph')
  }

  const generatedDir = path.join(rootDir, 'generated')
  await mkdir(generatedDir, { recursive: true })
  const outPath = path.join(generatedDir, 'ssh-licenses.txt')
  await writeFile(outPath, `${notices.join('\n\n')}\n`, 'utf8')
  console.log(`Generated ${path.relative(rootDir, outPath)} (${notices.length} packages)`)
}

await main()
