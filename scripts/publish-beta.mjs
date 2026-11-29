#!/usr/bin/env node
/**
 * Release verification & npm @beta publish helper.
 *
 * Usage:
 *   node scripts/publish-beta.mjs --check     # Verify npm tarball + linux-release.tgz without publishing
 *   node scripts/publish-beta.mjs             # Run checks, publish to npm @beta, and update index.json
 *   node scripts/publish-beta.mjs --sync-index # Update index.json ONLY after confirming version exists on npm
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const pkgPath = path.join(rootDir, 'package.json')
const indexPath = path.join(rootDir, 'index.json')
const linuxArchivePath = path.join(rootDir, 'generated/linux-release.tgz')
const linuxShaPath = path.join(rootDir, 'generated/linux-release.sha256')

const ABS_PATH_RE = /(?:\/Users\/|\/home\/)[^\s'"`*)}\]]+/g
const FORBIDDEN_TAR_ENTRY_RE = /(?:^|\/)(?:test\/|.*\.test\.[cm]?[jt]sx?$|\.env(?:\.|$)|id_ed25519|id_rsa)/i
const REPO_PRIVACY_PATTERNS = [
  { label: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'api-key', re: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { label: 'feishu-webhook', re: /https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{12,}/ },
  { label: 'dingtalk-webhook', re: /https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=[A-Za-z0-9_-]{12,}/ },
  { label: 'wecom-webhook', re: /https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[A-Za-z0-9_-]{12,}/ },
  { label: 'telegram-bot-token', re: /https:\/\/api\.telegram\.org\/bot[0-9]{6,}:[A-Za-z0-9_-]{16,}/ },
  { label: 'slack-webhook', re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+/ },
  { label: 'macos-home-path', re: /\/Users\/[A-Za-z0-9._-]+\// },
  { label: 'leaked-prod-server-id', re: new RegExp('b7b1' + '7209cfd4', 'i') },
  { label: 'leaked-private-host-alias', re: new RegExp('MyCloud' + 'Server') },
  { label: 'private-backup-name', re: new RegExp('\\bbase' + '-backup\\b', 'i') }
]

function scanRepoPrivacy() {
  const dirs = ['src', 'linux', 'docs', 'test']
  const textExts = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.py', '.sh', '.json', '.yaml', '.yml', '.md', '.css'])
  const violations = []
  let scanned = 0

  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '__pycache__' || entry.startsWith('.')) continue
      const full = path.join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) {
        walk(full)
      } else if (st.isFile() && textExts.has(path.extname(entry))) {
        scanned++
        const rel = path.relative(rootDir, full)
        const content = readFileSync(full, 'utf8')
        for (const { label, re } of REPO_PRIVACY_PATTERNS) {
          const m = content.match(re)
          if (m) {
            violations.push(`${rel}: matched ${label} (${m[0].slice(0, 40)})`)
          }
        }
      }
    }
  }

  for (const relDir of dirs) {
    const absDir = path.join(rootDir, relDir)
    try {
      if (statSync(absDir).isDirectory()) walk(absDir)
    } catch {
      // skip missing optional dir
    }
  }

  if (violations.length > 0) {
    throw new Error(`Repository privacy scan failed:\n  - ${violations.join('\n  - ')}`)
  }
  console.log(`[ok] repo privacy scan (src/linux/docs/test): ${scanned} files scanned cleanly`)
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function scanTarball(tarballPath, label) {
  const pyCheck = `
import re, sys, tarfile

tar_path = sys.argv[1]
abs_re = re.compile(rb'(?:/Users/|/home/)[^\\s\\'"\`*)}\\]]+')
secret_re = re.compile(rb'(?:\\bsk-[A-Za-z0-9]{20,}\\b|https://open\\.feishu\\.cn/open-apis/bot/v2/hook/[A-Za-z0-9_-]{12,}|https://oapi\\.dingtalk\\.com/robot/send\\?access_token=[A-Za-z0-9_-]{12,}|https://qyapi\\.weixin\\.qq\\.com/cgi-bin/webhook/send\\?key=[A-Za-z0-9_-]{12,}|https://api\\.telegram\\.org/bot[0-9]{6,}:[A-Za-z0-9_-]{16,}|https://hooks\\.slack\\.com/services/T[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]+)')
pem_re = re.compile(rb'-----BEGIN [A-Z ]*PRIVATE KEY-----')
forbidden_name_re = re.compile(r'(?:^|/)(?:test/|.*\\.test\\.[cm]?[jt]sx?$|\\.env(?:\\.|$)|id_ed25519|id_rsa)', re.I)

errors = []
count = 0
with tarfile.open(tar_path, 'r:gz') as tar:
    for m in tar.getmembers():
        if not m.isfile():
            continue
        count += 1
        if forbidden_name_re.search(m.name):
            errors.append(f'Forbidden file in archive: {m.name}')
        # Skip nested binary tarballs (verified separately)
        if m.name.endswith('.tgz') or m.name.endswith('.tar.gz'):
            continue
        raw = tar.extractfile(m).read()
        hit = abs_re.search(raw)
        if hit:
            errors.append(f'Absolute path leaked in {m.name}: {hit.group(0).decode("utf-8", errors="replace")}')
        sec_hit = secret_re.search(raw)
        if sec_hit:
            errors.append(f'Secret/Webhook leaked in {m.name}')
        # dist/plugin.js bundles ssh2 which includes OpenSSH PEM header parser literals;
        # check PEM private key headers strictly on every other file (including linux-release.tgz & dist/server.js).
        if m.name != 'package/dist/plugin.js' and pem_re.search(raw):
            errors.append(f'Private key header leaked in {m.name}')

if errors:
    for e in errors:
        sys.stderr.write(e + '\\n')
    sys.exit(1)
print(f'{count} files scanned cleanly')
`
  const out = execFileSync('/usr/bin/python3', ['-I', '-c', pyCheck, tarballPath], {
    encoding: 'utf8'
  }).trim()
  console.log(`[ok] ${label}: ${out}`)
}

function runReleaseChecks(pkg) {
  scanRepoPrivacy()
  const linuxStat = statSync(linuxArchivePath)
  if (linuxStat.size >= 1024 * 1024) {
    throw new Error(`generated/linux-release.tgz (${linuxStat.size} bytes) exceeds 1 MiB`)
  }
  const actualLinuxSha = sha256File(linuxArchivePath)
  const expectedLinuxSha = readFileSync(linuxShaPath, 'utf8').trim().split(/\s+/)[0]
  if (actualLinuxSha !== expectedLinuxSha) {
    throw new Error(`linux-release.sha256 mismatch: ${actualLinuxSha} != ${expectedLinuxSha}`)
  }
  scanTarball(linuxArchivePath, `linux-release.tgz (${linuxStat.size} bytes)`)

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-pack-check-'))
  try {
    const packOut = execFileSync(
      'npm',
      ['pack', '--pack-destination', tmpDir, '--ignore-scripts'],
      { cwd: rootDir, encoding: 'utf8' }
    )
    const tgzName = packOut.trim().split('\n').pop()?.trim()
    if (!tgzName) {
      throw new Error('npm pack did not report output tarball filename')
    }
    const tgzPath = path.join(tmpDir, tgzName)
    scanTarball(tgzPath, `${tgzName} (${statSync(tgzPath).size} bytes)`)

    // Confirm dist/ has no forbidden absolute paths either
    const distFiles = ['dist/plugin.js', 'dist/workspace-tool.js', 'dist/client.js', 'dist/server.js']
    for (const rel of distFiles) {
      const content = readFileSync(path.join(rootDir, rel), 'utf8')
      const hit = content.match(ABS_PATH_RE)
      if (hit) {
        throw new Error(`Absolute path leaked in ${rel}: ${hit[0]}`)
      }
      if (FORBIDDEN_TAR_ENTRY_RE.test(rel)) {
        throw new Error(`Forbidden entry: ${rel}`)
      }
    }
    return { tgzName, npmSha256: sha256File(tgzPath), linuxSha256: actualLinuxSha }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

function verifyPublishedOnNpm(pkg) {
  const out = execFileSync('npm', ['view', `${pkg.name}@${pkg.version}`, 'version'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
  if (out !== pkg.version) {
    throw new Error(`npm registry returned version "${out}" instead of "${pkg.version}"`)
  }
}

function updateIndexJson(pkg) {
  const index = JSON.parse(readFileSync(indexPath, 'utf8'))
  const plugin = index.plugins?.find((p) => p.name === pkg.name)
  if (!plugin) {
    throw new Error(`Plugin "${pkg.name}" not found in index.json`)
  }
  const entry = {
    version: pkg.version,
    publishTimestamp: Math.floor(Date.now() / 1000),
    engines: {
      dsh: pkg.engines?.dsh
    },
    compatibility: pkg.dsh?.compatibility,
    source: {
      type: 'npm',
      registry: pkg.publishConfig?.registry ?? 'https://registry.npmjs.org/'
    }
  }
  const remaining = (plugin.versions ?? []).filter((v) => v.version !== pkg.version)
  plugin.versions = [entry, ...remaining]
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
  console.log(`[ok] Updated index.json with verified npm version ${pkg.version}`)
}

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const args = new Set(process.argv.slice(2))

if (args.has('--check')) {
  runReleaseChecks(pkg)
  process.exit(0)
}

if (args.has('--sync-index')) {
  verifyPublishedOnNpm(pkg)
  updateIndexJson(pkg)
  process.exit(0)
}

// Full publish flow: requires active npm login
try {
  const whoami = execFileSync('npm', ['whoami'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
  console.log(`[ok] npm authenticated as ${whoami}`)
} catch {
  console.error(
    'npm is not logged in (E401). Please run `npm login` first, then re-run:\n' +
      '  node scripts/publish-beta.mjs\n' +
      'index.json was NOT modified so it never advertises an unpublished npm version.'
  )
  process.exit(1)
}

runReleaseChecks(pkg)
execFileSync('npm', ['publish', '--tag', 'beta', '--access', 'public'], {
  cwd: rootDir,
  stdio: 'inherit'
})
verifyPublishedOnNpm(pkg)
updateIndexJson(pkg)
console.log(
  `\nPublished ${pkg.name}@${pkg.version} to npm @beta and updated index.json.\n` +
    `Next: git add index.json && git commit -m "chore: advertise ${pkg.version} in index.json" && git push`
)
