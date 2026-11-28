export interface LedgerImportOptions {
  sourceDbPath?: string
  targetDbPath: string
  host: string
  targetHost?: string
  days?: number
  vmJsonlPath?: string | null
  nowTs?: number
}

export interface LedgerImportStats {
  sourceHost: string
  targetHost: string
  cutoffTs: number
  samplesImported: number
  samplesSkipped: number
  casesImported: number
  reportsImported: number
  journalMinutesImported: number
  directorySizesImported: number
  vmSamplesImported: number
  vmSamplesSkipped: number
}

export function mapSignalName(signal: string): string
export function importLedger(options: LedgerImportOptions): LedgerImportStats
