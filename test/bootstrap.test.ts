import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import ReactDOM from 'react-dom'
import { describe, expect, it } from 'vitest'
import {
  PACKAGE_NAME,
  PACKAGE_VERSION,
  PROTOCOL_VERSION,
  validateRpcRequest
} from '../src/shared/protocol.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')

describe('v0.4 protocol contract', () => {
  it('validates supported verbs and rejects unknown verbs', () => {
    const req = validateRpcRequest({ action: 'service-info', data: {} })
    expect(req).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      action: 'service-info',
      data: {}
    })
    expect(() => validateRpcRequest({ action: 'rm-rf' })).toThrow(/Unsupported RPC action/)
  })
})

describe('v0.4 build artifacts & DSH loader compatibility', () => {
  it('bundles dist/plugin.js and dist/workspace-tool.js as valid ESM entries', async () => {
    const pluginPath = path.join(rootDir, 'dist/plugin.js')
    const toolPath = path.join(rootDir, 'dist/workspace-tool.js')
    expect(existsSync(pluginPath)).toBe(true)
    expect(existsSync(toolPath)).toBe(true)

    const pluginMod = await import(pluginPath)
    expect(pluginMod.name).toBe('server-operations')
    expect(typeof pluginMod.apply).toBe('function')
    expect(typeof pluginMod.createSshClient).toBe('function')
    const sshClient = pluginMod.createSshClient()
    expect(typeof sshClient.connect).toBe('function')

    const toolMod = await import(toolPath)
    expect(toolMod.name).toBe('server-ops-readonly')
    expect(toolMod.inject).toEqual(['tools', 'systemPrompt', 'userQuestions'])
    expect(typeof toolMod.apply).toBe('function')
  })

  it('wraps dist/client.js in DSH window.__ModuleLoader__.load format and loads cleanly', () => {
    const clientPath = path.join(rootDir, 'dist/client.js')
    expect(existsSync(clientPath)).toBe(true)
    const code = readFileSync(clientPath, 'utf8')

    expect(code.trimStart().startsWith('window.__ModuleLoader__.load(')).toBe(true)
    expect(code).toContain(`id: '${PACKAGE_NAME}'`)
    expect(code).toContain('--dsw-alias-')

    let registered: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | null = null
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
            registered = entry
          }
        }
      }
    }
    vm.runInNewContext(code, sandbox, { filename: 'dist/client.js' })

    expect(registered).not.toBeNull()
    expect(registered!.id).toBe(PACKAGE_NAME)
    expect(typeof registered!.factory).toBe('function')

    const hostModules: Record<string, unknown> = {
      react: React,
      'react/jsx-runtime': ReactJsxRuntime,
      'react-dom': ReactDOM
    }
    const clientExports = registered!.factory((id) => {
      if (!(id in hostModules)) {
        throw new Error(`Unexpected module require in client bundle: ${id}`)
      }
      return hostModules[id]
    })

    expect(clientExports.name).toBe('server-operations')
    expect(Array.isArray(clientExports.inject)).toBe(true)
    expect(typeof clientExports.apply).toBe('function')

    const slots: string[] = []
    ;(clientExports.apply as (ctx: unknown) => void)({
      slots: {
        inject(slotName: string, fn: () => unknown) {
          slots.push(slotName)
          fn()
        },
        register(_meta: Record<string, unknown>, render: () => unknown) {
          return render()
        }
      }
    })
    expect(slots).toEqual(['main', 'sidebar.panellist'])
  })

  it('builds dist/server.js with zero external dependencies and runs directly under node', () => {
    const serverPath = path.join(rootDir, 'dist/server.js')
    expect(existsSync(serverPath)).toBe(true)
    const code = readFileSync(serverPath, 'utf8')

    const importMatches = [...code.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1])
    const nonBuiltinImports = importMatches.filter((spec) => !spec.startsWith('node:'))
    expect(nonBuiltinImports).toEqual([])

    const stdout = execFileSync(process.execPath, [serverPath, '--check'], { encoding: 'utf8' })
    const info = JSON.parse(stdout.trim())
    expect(info).toMatchObject({
      service: PACKAGE_NAME,
      version: PACKAGE_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      ok: true
    })
  })

  it('generates generated/ssh-licenses.txt including ssh2 license notice', () => {
    const licensePath = path.join(rootDir, 'generated/ssh-licenses.txt')
    expect(existsSync(licensePath)).toBe(true)
    const text = readFileSync(licensePath, 'utf8')
    expect(text).toContain('ssh2@')
    expect(text).toMatch(/MIT|Permission is hereby granted/i)
  })
})
