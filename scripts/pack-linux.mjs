import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const generatedDir = path.join(rootDir, 'generated')
const outputArchive = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(generatedDir, 'linux-release.tgz')

await mkdir(path.dirname(outputArchive), { recursive: true })

const entries = [
  ['dist/server.js', 'server.js', 0o644],
  ['linux/install-linux.sh', 'install-linux.sh', 0o755],
  ['linux/dsh-server-ops', 'dsh-server-ops', 0o755],
  ['linux/linux-bridge.py', 'linux-bridge.py', 0o644],
  ['linux/units/server-ops-agent.service', 'units/server-ops-agent.service', 0o644],
  ['linux/probes/linux-probe.py', 'probes/linux-probe.py', 0o644],
  ['linux/probes/log-evidence.py', 'probes/log-evidence.py', 0o644],
  ['linux/probes/retained-probe.py', 'probes/retained-probe.py', 0o644],
  ['DSH-Linux-首次连接.md', 'DSH-Linux-首次连接.md', 0o644],
  ['LICENSE', 'LICENSE', 0o644]
]

const pyScript = `
import gzip, json, sys, tarfile
from pathlib import Path

root = Path(sys.argv[1])
dest = Path(sys.argv[2])
manifest = json.loads(sys.argv[3])

with dest.open('wb') as fh:
    with gzip.GzipFile(filename='', fileobj=fh, mode='wb', mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode='w', format=tarfile.USTAR_FORMAT) as tar:
            for src_rel, arc_name, mode in sorted(manifest, key=lambda item: item[1]):
                src = root / src_rel
                if src.is_symlink() or not src.is_file():
                    raise ValueError(f'Invalid Linux release file: {src_rel}')
                info = tarfile.TarInfo(arc_name)
                info.size = src.stat().st_size
                info.mode = mode
                with src.open('rb') as body:
                    tar.addfile(info, body)
`

execFileSync('python3', ['-c', pyScript, rootDir, outputArchive, JSON.stringify(entries)], {
  stdio: 'inherit'
})

const pkg = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'))
const archiveBytes = await readFile(outputArchive)
const manifestPath = path.join(generatedDir, 'linux-release.json')
await writeFile(
  manifestPath,
  `${JSON.stringify(
    {
      version: pkg.version,
      bytes: archiveBytes.length,
      digest: createHash('sha256').update(archiveBytes).digest('hex')
    },
    null,
    2
  )}\n`
)
console.log(`Packed ${path.relative(rootDir, outputArchive)} (${archiveBytes.length} bytes)`)
