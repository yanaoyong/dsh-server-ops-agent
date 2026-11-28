import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { defineConfig } from 'tsdown'

function inlineCssPlugin() {
  const prefix = '\0inline-css:'
  const resolvedPaths = new Map<string, string>()
  return {
    name: 'inline-css-text',
    resolveId(source: string, importer?: string) {
      if (!source.endsWith('.css') || !importer) return null
      const fullPath = path.resolve(path.dirname(importer), source)
      const relPath = path.relative(process.cwd(), fullPath).split(path.sep).join('/')
      const virtualId = `${prefix}${relPath}.js`
      resolvedPaths.set(virtualId, fullPath)
      return virtualId
    },
    async load(id: string) {
      const fullPath = resolvedPaths.get(id)
      if (!fullPath) return null
      const css = await readFile(fullPath, 'utf8')
      return {
        code: `export default ${JSON.stringify(css)};\n`,
        moduleType: 'js' as const
      }
    }
  }
}

export default defineConfig([
  {
    entry: {
      plugin: 'src/plugin/index.ts'
    },
    outDir: 'dist',
    format: 'esm',
    platform: 'node',
    target: 'node22',
    shims: true,
    dts: true,
    clean: true,
    noExternal: ['ssh2'],
    external: ['cpu-features', /\.node$/, /^@deepseek-ai\//]
  },
  {
    entry: {
      'workspace-tool': 'src/plugin/workspace-tool.ts'
    },
    outDir: 'dist',
    format: 'esm',
    platform: 'node',
    target: 'node22',
    dts: true,
    clean: false,
    external: [/^@deepseek-ai\//]
  },
  {
    entry: {
      client: 'src/client/index.tsx'
    },
    outDir: 'dist',
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    dts: false,
    clean: false,
    outExtensions: () => ({ js: '.js' }),
    external: ['react', 'react/jsx-runtime', 'react-dom', /^@deepseek-ai\//],
    plugins: [inlineCssPlugin()],
    banner: {
      js: "window.__ModuleLoader__.load({ id: 'dsh-server-ops-agent', factory(require) { const module = { exports: {} }; const exports = module.exports;"
    },
    footer: {
      js: 'return module.exports; } });'
    }
  },
  {
    entry: {
      server: 'src/server/index.ts'
    },
    outDir: 'dist',
    format: 'esm',
    platform: 'node',
    target: 'node22',
    dts: false,
    clean: false,
    external: [/^node:/]
  }
])
