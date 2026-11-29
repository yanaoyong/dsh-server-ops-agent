import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_ARCHIVE_BYTES = 1024 * 1024 // 1 MiB hard cap

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const generatedDir = path.join(rootDir, 'generated')
const outputArchive = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(generatedDir, 'linux-release.tgz')

await mkdir(path.dirname(outputArchive), { recursive: true })

const pkg = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'))
const releaseManifest = JSON.stringify(
  {
    name: pkg.name,
    version: pkg.version,
    protocolVersion: 1
  },
  null,
  2
)

const entries = [
  ['dist/server.js', 'server.js', 0o644],
  ['linux/install-linux.sh', 'install-linux.sh', 0o755],
  ['linux/dsh-server-ops', 'dsh-server-ops', 0o755],
  ['linux/linux-bridge.py', 'linux-bridge.py', 0o755],
  ['linux/job-runner.py', 'job-runner.py', 0o755],
  ['linux/catalog-export.py', 'catalog-export.py', 0o755],
  ['linux/container-probe.py', 'container-probe.py', 0o755],
  ['linux/profile.example.yaml', 'profile.example.yaml', 0o644],
  ['linux/rules.example.yaml', 'rules.example.yaml', 0o644],
  ['linux/units/server-ops-agent.service', 'units/server-ops-agent.service', 0o644],
  ['linux/units/server-ops-oncall.service', 'units/server-ops-oncall.service', 0o644],
  ['linux/units/server-ops-jobs.path', 'units/server-ops-jobs.path', 0o644],
  ['linux/units/server-ops-jobs.service', 'units/server-ops-jobs.service', 0o644],
  ['linux/units/server-ops-catalog-export.timer', 'units/server-ops-catalog-export.timer', 0o644],
  ['linux/units/server-ops-catalog-export.service', 'units/server-ops-catalog-export.service', 0o644],
  ['linux/units/server-ops-container-probe.timer', 'units/server-ops-container-probe.timer', 0o644],
  ['linux/units/server-ops-container-probe.service', 'units/server-ops-container-probe.service', 0o644],
  ['linux/probes/linux-probe.py', 'probes/linux-probe.py', 0o644],
  ['linux/probes/log-evidence.py', 'probes/log-evidence.py', 0o644],
  ['linux/probes/retained-probe.py', 'probes/retained-probe.py', 0o644],
  ['linux/probes/readonly-inspect.py', 'probes/readonly-inspect.py', 0o755],
  ['linux/probes/backup-advisor.py', 'probes/backup-advisor.py', 0o755],
  ['DSH-Linux-首次连接.md', 'DSH-Linux-首次连接.md', 0o644],
  ['LICENSE', 'LICENSE', 0o644]
]

const pyScript = `
import gzip, io, json, sys, tarfile
from pathlib import Path

root = Path(sys.argv[1])
dest = Path(sys.argv[2])
manifest = json.loads(sys.argv[3])
release_meta = sys.argv[4].encode('utf-8')

with dest.open('wb') as fh:
    with gzip.GzipFile(filename='', fileobj=fh, mode='wb', mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode='w', format=tarfile.USTAR_FORMAT) as tar:
            items = list(manifest) + [(None, 'manifest.json', 0o644)]
            for src_rel, arc_name, mode in sorted(items, key=lambda item: item[1]):
                if src_rel is None:
                    info = tarfile.TarInfo(arc_name)
                    info.size = len(release_meta)
                    info.mode = mode
                    tar.addfile(info, io.BytesIO(release_meta))
                    continue
                src = root / src_rel
                if src.is_symlink() or not src.is_file():
                    raise ValueError(f'Invalid Linux release file: {src_rel}')
                info = tarfile.TarInfo(arc_name)
                info.size = src.stat().st_size
                info.mode = mode
                with src.open('rb') as body:
                    tar.addfile(info, body)
`

execFileSync(
  '/usr/bin/python3',
  ['-c', pyScript, rootDir, outputArchive, JSON.stringify(entries), `${releaseManifest}\n`],
  { stdio: 'inherit' }
)

const archiveBytes = await readFile(outputArchive)
if (archiveBytes.length >= MAX_ARCHIVE_BYTES) {
  throw new Error(
    `Linux release archive (${archiveBytes.length} bytes) exceeds 1 MiB cap (${MAX_ARCHIVE_BYTES} bytes)`
  )
}

const digest = createHash('sha256').update(archiveBytes).digest('hex')
const sha256Path = path.join(generatedDir, 'linux-release.sha256')
await writeFile(sha256Path, `${digest}  ${path.basename(outputArchive)}\n`, 'utf8')

const manifestPath = path.join(generatedDir, 'linux-release.json')
await writeFile(
  manifestPath,
  `${JSON.stringify(
    {
      version: pkg.version,
      bytes: archiveBytes.length,
      digest,
      files: entries.map((e) => e[1]).concat(['manifest.json']).sort()
    },
    null,
    2
  )}\n`
)
console.log(`Packed ${path.relative(rootDir, outputArchive)} (${archiveBytes.length} bytes, sha256: ${digest.slice(0, 12)}...)`)
