import { Client } from 'ssh2'

export const SSH_IDLE_TIMEOUT_MS = 5 * 60 * 1000

export function createSshClient(): Client {
  return new Client()
}
