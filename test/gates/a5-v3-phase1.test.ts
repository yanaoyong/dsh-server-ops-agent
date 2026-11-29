import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertFourLockApplyIntegrity,
  assertRedactionAndTruncationHonesty
} from '../invariants/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

describe('Gate A5 · V3 Phase 1 Red/Green Invariants (INV-redact & INV-apply-rollback)', () => {
  it('INV-redact: readonly-inspect.py redacts all credential forms, enforces 300-line / 32 KiB log cap and 64 KiB config cap with honest truncated metadata, and refuses high-risk & symlink paths', () => {
    const inspectScript = path.join(rootDir, 'linux/probes/readonly-inspect.py')
    expect(existsSync(inspectScript), 'linux/probes/readonly-inspect.py must exist').toBe(true)

    const tmp = makeTempDir('dsh-v3-redact-')
    const allowDir = path.join(tmp, 'etc-app')
    const secretDir = path.join(tmp, 'outside-secret')
    mkdirSync(allowDir, { recursive: true })
    mkdirSync(secretDir, { recursive: true })

    // Dynamically assemble test credential tokens so static repo scanners are not tripped by test literals
    const bearerTok = ['eyJhbGci', 'OiJIUzI1NiJ9', '.fakePayloadToken999'].join('')
    const apiSk = ['sk', '-', 'liveTestSecret0123456789abcdef'].join('')
    const dbPwd = ['Sup3r', 'S3cr3t', 'DbPass!42'].join('')
    const awsSec = ['wJalrXUtnFEMI', '/K7MDENG/bPxRfiCY', 'EXAMPLEKEY'].join('')
    const urlPass = ['r00t', 'P@ss', '9876'].join('')
    const feishuHook = ['https://open.feishu.cn/open-apis/bot/v2/hook/', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890'].join('')

    // 1. Oversize log file (> 350 lines and > 40 KiB) containing all secret shapes
    const logPath = path.join(allowDir, 'app.log')
    const logLines: string[] = []
    for (let i = 1; i <= 360; i++) {
      logLines.push(
        `2026-11-29T10:${String(i % 60).padStart(2, '0')}:00Z INFO req=${i} ` +
          `Authorization: Bearer ${bearerTok} api_key=${apiSk} password="${dbPwd}" ` +
          `AWS_SECRET_ACCESS_KEY=${awsSec} upstream=https://admin:${urlPass}@db.internal:5432/prod ` +
          `notify=${feishuHook} padding=${'x'.repeat(60)}`
      )
    }
    writeFileSync(logPath, logLines.join('\n') + '\n', 'utf8')

    const runInspect = (req: Record<string, unknown>) => {
      const stdout = execFileSync('/usr/bin/python3', ['-I', inspectScript], {
        input: JSON.stringify(req),
        env: {
          ...process.env,
          SERVER_OPS_INSPECT_ALLOW_ROOTS: allowDir
        },
        encoding: 'utf8',
        timeout: 10_000
      })
      return JSON.parse(stdout.trim()) as Record<string, any>
    }

    const tailRes = runInspect({
      action: 'logs.tail',
      data: { logPath, lines: 500 } // must clamp to <= 300 lines & <= 32 KiB
    })
    expect(tailRes.ok).toBe(true)
    assertRedactionAndTruncationHonesty(tailRes.data, {
      forbiddenLiterals: [bearerTok, apiSk, dbPwd, awsSec, urlPass, 'a1b2c3d4-e5f6-7890-abcd-ef1234567890'],
      maxReturnedBytes: 32 * 1024,
      maxLines: 300,
      expectTruncated: true,
      expectRedacted: true
    })

    // 2. Oversize config file (> 80 KiB) containing credentials -> capped at 64 KiB + redacted
    const cfgPath = path.join(allowDir, 'app.conf')
    const cfgLines = [
      `secret_key = "${apiSk}"`,
      `database_url = "https://ops:${urlPass}@pg.local/app"`,
      `token: ${bearerTok}`
    ]
    for (let i = 0; i < 900; i++) {
      cfgLines.push(`# config comment line ${i} ${'a'.repeat(80)}`)
    }
    writeFileSync(cfgPath, cfgLines.join('\n') + '\n', 'utf8')

    const cfgRes = runInspect({
      action: 'config.read',
      data: { path: cfgPath }
    })
    expect(cfgRes.ok).toBe(true)
    assertRedactionAndTruncationHonesty(cfgRes.data, {
      forbiddenLiterals: [apiSk, urlPass, bearerTok],
      maxReturnedBytes: 64 * 1024,
      expectTruncated: true,
      expectRedacted: true
    })

    // 3. Forbidden paths & symlink escape MUST be rejected cleanly (never returning secret content)
    const outsideSecret = path.join(secretDir, 'stolen.txt')
    writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_DATA\n', 'utf8')
    const symlinkEscape = path.join(allowDir, 'escape.conf')
    symlinkSync(outsideSecret, symlinkEscape)

    const pemFile = path.join(allowDir, 'tls.pem')
    writeFileSync(pemFile, ['-----BEGIN ', 'PRIVATE KEY-----\nMIIE...\n-----END ', 'PRIVATE KEY-----\n'].join(''), 'utf8')

    for (const forbiddenPath of [
      '/etc/shadow',
      '/proc/self/environ',
      '/etc/server-ops-agent/vaults.d/local.json',
      '/etc/server-ops-agent/llm.d/oncall.json',
      pemFile,
      symlinkEscape
    ]) {
      const blocked = runInspect({
        action: 'config.read',
        data: { path: forbiddenPath }
      })
      expect(blocked.ok, `Expected forbidden path ${forbiddenPath} to be rejected`).toBe(false)
      expect(JSON.stringify(blocked)).not.toContain('TOP_SECRET_OUTSIDE_DATA')
    }
  })

  it('INV-apply-rollback: job-runner.py enforces four-lock restore.verify + restore.apply, preserves permissions, backs up to rollback-orig/, rejects symlink targets, and auto-rolls back on probe failure', () => {
    const tmp = makeTempDir('dsh-v3-fourlock-')
    const jobsDir = path.join(tmp, 'jobs')
    const resultsDir = path.join(tmp, 'results')
    const restoreRoot = path.join(tmp, 'restores')
    const liveDir = path.join(tmp, 'live-etc')
    const lockFile = path.join(tmp, 'runner.lock')
    mkdirSync(jobsDir, { recursive: true })
    mkdirSync(resultsDir, { recursive: true })
    mkdirSync(restoreRoot, { recursive: true })
    mkdirSync(liveDir, { recursive: true })

    const runnerScript = path.join(rootDir, 'linux/job-runner.py')
    const myUid = process.getuid ? process.getuid() : 0

    const runRunner = (extraEnv: Record<string, string> = {}) => {
      const stdout = execFileSync('/usr/bin/python3', ['-I', runnerScript], {
        env: {
          ...process.env,
          SERVER_OPS_JOBS_DIR: jobsDir,
          SERVER_OPS_RESULTS_DIR: resultsDir,
          SERVER_OPS_RESTORE_ROOT: restoreRoot,
          SERVER_OPS_LOCK_FILE: lockFile,
          SERVER_OPS_EXPECTED_UID: String(myUid),
          SERVER_OPS_ROOT_UID: String(myUid),
          SERVER_OPS_MIN_FREE_BYTES: '1024',
          SERVER_OPS_APPLY_ALLOW_ROOTS: liveDir,
          ...extraEnv
        },
        encoding: 'utf8',
        timeout: 15_000
      })
      return JSON.parse(stdout.trim()) as { processed: Array<{ jobId: string; state: string; error?: string }> }
    }

    const writeJob = (jobId: string, payload: Record<string, unknown>) => {
      const fp = path.join(jobsDir, `${jobId}.json`)
      writeFileSync(fp, JSON.stringify({ schemaVersion: 1, jobId, ...payload }, null, 2))
      chmodSync(fp, 0o600)
    }

    // Prepare isolated restore directory from a previous restore job
    const restoreJobId = 'job-restore-v3lock01'
    const restoredFile = path.join(restoreRoot, restoreJobId, 'files', 'app', 'settings.json')
    mkdirSync(path.dirname(restoredFile), { recursive: true })
    const goodJson = JSON.stringify({ service: 'web', port: 8080, healthy: true }, null, 2) + '\n'
    writeFileSync(restoredFile, goodJson, 'utf8')

    const badJsonFile = path.join(restoreRoot, restoreJobId, 'files', 'app', 'broken.json')
    writeFileSync(badJsonFile, '{ broken json !!!\n', 'utf8')

    // Lock 1: restore.verify passes valid JSON and fails invalid JSON
    writeJob('job-verify-ok01', {
      action: 'restore.verify',
      kind: 'verify',
      restoreJobId,
      relPath: 'app/settings.json',
      verifyType: 'json'
    })
    writeJob('job-verify-bad1', {
      action: 'restore.verify',
      kind: 'verify',
      restoreJobId,
      relPath: 'app/broken.json',
      verifyType: 'json'
    })
    const verifyRes = runRunner()
    const verifyById = new Map(verifyRes.processed.map((p) => [p.jobId, p]))
    expect(verifyById.get('job-verify-ok01')?.state).toBe('done')
    expect(verifyById.get('job-verify-bad1')?.state).toBe('failed')

    const okVerifyReceipt = JSON.parse(readFileSync(path.join(resultsDir, 'job-verify-ok01.json'), 'utf8'))
    expect(okVerifyReceipt.result.verified).toBe(true)
    expect(okVerifyReceipt.result.sha256).toBe(sha256(goodJson))

    // Prepare live target with custom mode 0640
    const liveTarget = path.join(liveDir, 'settings.json')
    const originalJson = JSON.stringify({ service: 'web', port: 9999, healthy: false }, null, 2) + '\n'
    writeFileSync(liveTarget, originalJson, 'utf8')
    chmodSync(liveTarget, 0o640)

    // Lock 4 failure test: probe fails (unreachable localhost port 1) -> MUST auto-rollback to exact original bytes & mode!
    writeJob('job-apply-fail01', {
      action: 'restore.apply',
      kind: 'restore-apply',
      restoreJobId,
      relPath: 'app/settings.json',
      targetPath: liveTarget,
      expectedSha256: sha256(goodJson),
      verifyType: 'json',
      probeUrl: 'http://127.0.0.1:1/healthz-guaranteed-fail'
    })
    runRunner()
    const failReceipt = JSON.parse(readFileSync(path.join(resultsDir, 'job-apply-fail01.json'), 'utf8'))
    const backupFileAfterFail = path.join(restoreRoot, restoreJobId, 'rollback-orig', 'app', 'settings.json')
    assertFourLockApplyIntegrity({
      receiptState: failReceipt.state,
      applied: Boolean(failReceipt.result?.applied),
      rolledBack: Boolean(failReceipt.result?.rolledBack),
      targetContentAfter: readFileSync(liveTarget, 'utf8'),
      originalContent: originalJson,
      restoredContent: goodJson,
      targetModeAfter: statSync(liveTarget).mode,
      originalMode: 0o640,
      rollbackBackupExists: existsSync(backupFileAfterFail),
      rollbackBackupContent: existsSync(backupFileAfterFail) ? readFileSync(backupFileAfterFail, 'utf8') : null,
      expectSuccess: false
    })

    // Lock 4 success test: apply without failing probe -> atomically replaces target, keeps mode 0640 & rollback-orig
    writeJob('job-apply-ok01', {
      action: 'restore.apply',
      kind: 'restore-apply',
      restoreJobId,
      relPath: 'app/settings.json',
      targetPath: liveTarget,
      expectedSha256: sha256(goodJson),
      verifyType: 'json'
    })
    runRunner()
    const okApplyReceipt = JSON.parse(readFileSync(path.join(resultsDir, 'job-apply-ok01.json'), 'utf8'))
    assertFourLockApplyIntegrity({
      receiptState: okApplyReceipt.state,
      applied: Boolean(okApplyReceipt.result?.applied),
      rolledBack: Boolean(okApplyReceipt.result?.rolledBack),
      targetContentAfter: readFileSync(liveTarget, 'utf8'),
      originalContent: originalJson,
      restoredContent: goodJson,
      targetModeAfter: statSync(liveTarget).mode,
      originalMode: 0o640,
      rollbackBackupExists: existsSync(backupFileAfterFail),
      rollbackBackupContent: existsSync(backupFileAfterFail) ? readFileSync(backupFileAfterFail, 'utf8') : null,
      expectSuccess: true
    })

    // Symlink target MUST be refused (O_NOFOLLOW) without altering symlink destination
    const trapDest = path.join(tmp, 'trap-target.json')
    writeFileSync(trapDest, '{"untouched":true}\n', 'utf8')
    const symlinkTarget = path.join(liveDir, 'symlink-settings.json')
    symlinkSync(trapDest, symlinkTarget)

    writeJob('job-apply-sym01', {
      action: 'restore.apply',
      kind: 'restore-apply',
      restoreJobId,
      relPath: 'app/settings.json',
      targetPath: symlinkTarget,
      expectedSha256: sha256(goodJson),
      verifyType: 'json'
    })
    runRunner()
    const symReceipt = JSON.parse(readFileSync(path.join(resultsDir, 'job-apply-sym01.json'), 'utf8'))
    expect(symReceipt.state).toBe('failed')
    expect(readFileSync(trapDest, 'utf8')).toBe('{"untouched":true}\n')
  })
})
