import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'
import { createApi } from './server/api.ts'

/**
 * Mounts the local API at /api. One instance per process: the engine holds the TWS connection and the scanner. It
 * starts as soon as the server listens, not on the first request, so after a restart the bots and the TWS connection
 * run with no page open. (Test runs build a server that never listens, so they don't start it.)
 */
function api(): Plugin {
  let a: ReturnType<typeof createApi> | null = null
  const get = () => (a ??= createApi(fileURLToPath(new URL('.', import.meta.url))))
  return {
    name: 'microtrader-api',
    configureServer(server) {
      server.middlewares.use((req, res, next) => void get().handle(req, res, next))
      server.httpServer?.once('listening', () => void get())
      server.httpServer?.once('close', () => a?.close())
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => void get().handle(req, res, next))
      server.httpServer?.once('listening', () => void get())
    },
  }
}

export default defineConfig({
  plugins: [vue(), api()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  // This PC only: never on the network.
  server: { host: '127.0.0.1', port: 5190, strictPort: true },
  // IIS (https://dev.microtrader.com, loopback bindings only) forwards /api here with the original Host header.
  preview: { host: '127.0.0.1', port: 5191, strictPort: true, allowedHosts: ['dev.microtrader.com'] },
})
