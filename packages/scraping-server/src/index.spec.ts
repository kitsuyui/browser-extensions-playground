import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ProviderManifest,
  ProviderSnapshot,
} from '@kitsuyui/browser-extensions-scraping-platform'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

import { createScrapingServer, PrismaScrapedDataStore } from './index'

const openAiProviderManifest: ProviderManifest = {
  id: 'openai',
  displayName: 'OpenAI',
  matches: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
  capabilities: ['usage'],
  debugSelectors: [],
  snapshotSchema: {
    description: 'Usage and quota metrics for OpenAI (test fixture).',
    rawVersions: [
      {
        rawVersion: 'openai-wham-usage-v1',
        source: 'network',
        description: 'Network usage response.',
      },
      {
        rawVersion: 'openai-dom-v2',
        source: 'dom',
        description: 'DOM fallback.',
      },
    ],
    metrics: [
      {
        key: 'codex_5h',
        label: 'Codex 5h',
        unit: 'percent',
        description: 'Percent used in the 5-hour Codex window.',
      },
    ],
  },
}

const servers: Array<Awaited<ReturnType<typeof createServerForTest>>> = []

function createLoggerSpy() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
}

async function createServerForTest(logger = createLoggerSpy()) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'scraping-server-'))
  const server = createScrapingServer({
    host: '127.0.0.1',
    port: 0,
    storeFile: path.join(tempDir, 'deterministic.sqlite'),
    logger,
  })
  const listening = await server.listen()

  const resource = {
    tempDir,
    server,
    listening,
    logger,
  }
  servers.push(resource)
  return resource
}

afterEach(async () => {
  while (servers.length > 0) {
    const resource = servers.pop()

    if (!resource) {
      continue
    }

    await resource.server.close()
    await rm(resource.tempDir, { recursive: true, force: true })
  }
})

describe('createScrapingServer', () => {
  it('ingests snapshots and exposes status', async () => {
    const { listening, logger } = await createServerForTest()
    const snapshot: ProviderSnapshot = {
      provider: 'openai',
      capturedAt: new Date().toISOString(),
      source: 'dom',
      confidence: 'medium',
      rawVersion: 'test',
      metrics: [],
    }

    const ingestResponse = await fetch(
      `${listening.url}/api/snapshots/ingest`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          providerManifest: openAiProviderManifest,
          snapshot,
        }),
      }
    )

    expect(ingestResponse.status).toBe(201)
    expect(logger.info).toHaveBeenCalledWith(
      '[scraping-server] snapshot ingested',
      expect.objectContaining({
        provider: 'openai',
        rawVersion: 'test',
        metricCount: 0,
        source: 'dom',
      })
    )
    expect(logger.info).toHaveBeenCalledWith(
      '[scraping-server] request completed',
      expect.objectContaining({
        method: 'POST',
        pathname: '/api/snapshots/ingest',
        statusCode: 201,
      })
    )

    const latestResponse = await fetch(
      `${listening.url}/api/snapshots/latest?provider=openai`
    )
    expect(await latestResponse.json()).toMatchObject({
      provider: 'openai',
      rawVersion: 'test',
    })

    const statusResponse = await fetch(`${listening.url}/api/status`)
    expect(await statusResponse.json()).toMatchObject({
      riskLevel: 'normal',
      snapshotProviders: ['openai'],
    })

    const providersResponse = await fetch(`${listening.url}/api/providers`)
    expect(await providersResponse.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'openai',
          capabilities: ['usage'],
        }),
      ])
    )

    const providerDescriptionResponse = await fetch(
      `${listening.url}/api/providers/openai`
    )
    expect(await providerDescriptionResponse.json()).toEqual(
      expect.objectContaining({
        id: 'openai',
        snapshotSchema: expect.objectContaining({
          rawVersions: expect.arrayContaining([
            expect.objectContaining({
              rawVersion: 'openai-wham-usage-v1',
            }),
          ]),
          metrics: expect.arrayContaining([
            expect.objectContaining({
              key: 'codex_5h',
            }),
          ]),
        }),
      })
    )
  })

  it('filters latest snapshots by stable snapshot discriminants', async () => {
    const { listening } = await createServerForTest()
    const baseCapturedAt = new Date('2026-04-04T12:00:00.000Z')
    const snapshots: readonly ProviderSnapshot[] = [
      {
        provider: 'openai',
        accountLabel: 'team-a',
        capturedAt: baseCapturedAt.toISOString(),
        source: 'dom',
        confidence: 'medium',
        rawVersion: 'dom-v1',
        metrics: [],
      },
      {
        provider: 'openai',
        accountLabel: 'team-b',
        capturedAt: new Date(baseCapturedAt.getTime() + 60_000).toISOString(),
        source: 'network',
        confidence: 'medium',
        rawVersion: 'network-v1',
        metrics: [],
      },
      {
        provider: 'openai',
        accountLabel: 'team-a',
        capturedAt: new Date(baseCapturedAt.getTime() + 120_000).toISOString(),
        source: 'inference',
        confidence: 'low',
        rawVersion: 'inference-v1',
        metrics: [],
      },
    ]

    for (const snapshot of snapshots) {
      const ingestResponse = await fetch(
        `${listening.url}/api/snapshots/ingest`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            providerManifest: openAiProviderManifest,
            snapshot,
          }),
        }
      )

      expect(ingestResponse.status).toBe(201)
    }

    const latestResponse = await fetch(
      `${listening.url}/api/snapshots/latest?provider=openai`
    )
    expect(await latestResponse.json()).toMatchObject({
      provider: 'openai',
      rawVersion: 'inference-v1',
    })

    const domLatestResponse = await fetch(
      `${listening.url}/api/snapshots/latest?provider=openai&source=dom`
    )
    expect(await domLatestResponse.json()).toMatchObject({
      provider: 'openai',
      source: 'dom',
      rawVersion: 'dom-v1',
    })

    const versionLatestResponse = await fetch(
      `${listening.url}/api/snapshots/latest?provider=openai&rawVersion=network-v1`
    )
    expect(await versionLatestResponse.json()).toMatchObject({
      provider: 'openai',
      rawVersion: 'network-v1',
    })

    const accountLatestResponse = await fetch(
      `${listening.url}/api/snapshots/latest?provider=openai&accountLabel=team-b`
    )
    expect(await accountLatestResponse.json()).toMatchObject({
      provider: 'openai',
      accountLabel: 'team-b',
      rawVersion: 'network-v1',
    })

    const missingResponse = await fetch(
      `${listening.url}/api/snapshots/latest?provider=openai&source=dom&accountLabel=team-b`
    )
    expect(await missingResponse.json()).toBeNull()

    const latestAllResponse = await fetch(
      `${listening.url}/api/snapshots/latest?source=dom`
    )
    expect(await latestAllResponse.json()).toEqual({
      openai: expect.objectContaining({
        source: 'dom',
        rawVersion: 'dom-v1',
      }),
    })
  })

  it('returns snapshot history rows with provider and limit filters', async () => {
    const { listening } = await createServerForTest()
    const baseCapturedAt = new Date('2026-04-04T12:00:00.000Z')

    for (let index = 0; index < 3; index += 1) {
      const snapshot: ProviderSnapshot = {
        provider: 'openai',
        capturedAt: new Date(
          baseCapturedAt.getTime() + index * 60_000
        ).toISOString(),
        source: 'dom',
        confidence: 'medium',
        rawVersion: `test-${index}`,
        metrics: [],
      }

      const ingestResponse = await fetch(
        `${listening.url}/api/snapshots/ingest`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            providerManifest: openAiProviderManifest,
            snapshot,
          }),
        }
      )

      expect(ingestResponse.status).toBe(201)
    }

    const response = await fetch(
      `${listening.url}/api/snapshots/history?provider=openai&limit=2`
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject([
      {
        snapshot: {
          provider: 'openai',
          rawVersion: 'test-0',
        },
      },
      {
        snapshot: {
          provider: 'openai',
          rawVersion: 'test-1',
        },
      },
    ])
  })

  it('surfaces dev websocket clients and command results', async () => {
    const { listening } = await createServerForTest()
    const client = new WebSocket(
      `${listening.url.replace('http://', 'ws://')}/ws/dev`
    )

    await new Promise<void>((resolvePromise) => {
      client.once('open', () => {
        client.send(
          JSON.stringify({
            type: 'hello',
            protocolVersion: '1',
            extensionName: 'Scraping Devtools',
            extensionVersion: '0.0.0',
          })
        )
        resolvePromise()
      })
    })

    client.on('message', (buffer) => {
      const message = JSON.parse(buffer.toString()) as {
        readonly type?: string
        readonly commandId?: string
      }

      if (message.type === 'run-command' && message.commandId) {
        client.send(
          JSON.stringify({
            type: 'command-result',
            commandId: message.commandId,
            ok: true,
            result: {
              title: 'captured',
            },
          })
        )
      }
    })

    const statusResponse = await fetch(`${listening.url}/api/status`)
    expect(await statusResponse.json()).toMatchObject({
      riskLevel: 'elevated',
    })

    const commandResponse = await fetch(`${listening.url}/api/dev/commands`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        command: {
          type: 'capture-page',
        },
      }),
    })

    expect(await commandResponse.json()).toMatchObject({
      ok: true,
      result: {
        title: 'captured',
      },
    })

    client.close()
  })

  it('clears the pending command timer and returns ok:false when the devtools send throws synchronously', async () => {
    const { listening } = await createServerForTest()
    const client = new WebSocket(
      `${listening.url.replace('http://', 'ws://')}/ws/dev`
    )

    await new Promise<void>((resolvePromise) => {
      client.once('open', () => {
        client.send(
          JSON.stringify({
            type: 'hello',
            protocolVersion: '1',
            extensionName: 'Scraping Devtools',
            extensionVersion: '0.0.0',
          })
        )
        resolvePromise()
      })
    })

    const originalSend = WebSocket.prototype.send
    const sendSpy = vi
      .spyOn(WebSocket.prototype, 'send')
      .mockImplementation(function mockSend(
        this: WebSocket,
        ...args: Parameters<WebSocket['send']>
      ) {
        const [data] = args
        const parsed =
          typeof data === 'string'
            ? (JSON.parse(data) as { readonly type?: string })
            : undefined

        if (parsed?.type === 'run-command') {
          throw new Error('socket is not open')
        }

        return originalSend.apply(this, args)
      })
    const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout')

    try {
      const commandResponse = await fetch(`${listening.url}/api/dev/commands`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          command: {
            type: 'capture-page',
          },
        }),
      })

      expect(await commandResponse.json()).toMatchObject({ ok: false })
      expect(clearTimeoutSpy).toHaveBeenCalled()
    } finally {
      sendSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
      client.close()
    }
  })

  it('logs malformed devtools messages with error details', async () => {
    const logger = createLoggerSpy()
    const { listening } = await createServerForTest(logger)
    const client = new WebSocket(
      `${listening.url.replace('http://', 'ws://')}/ws/dev`
    )

    await new Promise<void>((resolvePromise) => {
      client.once('open', () => {
        client.send('{')
        resolvePromise()
      })
    })
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))

    const warnCall = logger.warn.mock.calls.find(
      ([message]) =>
        message === '[scraping-server] ignored malformed devtools message'
    )
    const payload = warnCall?.[1] as { readonly error?: unknown } | undefined

    expect(payload).toEqual(
      expect.objectContaining({
        reason: 'json-parse-error',
        error: expect.any(Error),
      })
    )
    const error = payload?.error
    if (!(error instanceof Error)) {
      throw new Error(
        'Expected malformed-message log payload to contain an Error'
      )
    }
    expect(error.stack).toContain(error.message)

    client.close()
  })

  it('logs request failures with error details', async () => {
    const logger = createLoggerSpy()
    const { listening } = await createServerForTest(logger)

    const response = await fetch(`${listening.url}/api/snapshots/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: '{',
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: 'Request body must be valid JSON.',
    })

    const errorCall = logger.error.mock.calls.find(
      ([message]) => message === '[scraping-server] request failed'
    )
    const payload = errorCall?.[1] as { readonly error?: unknown } | undefined

    expect(payload).toEqual(
      expect.objectContaining({
        pathname: '/api/snapshots/ingest',
        statusCode: 400,
        error: expect.any(Error),
      })
    )
    const error = payload?.error
    if (!(error instanceof Error)) {
      throw new Error(
        'Expected request-failure log payload to contain an Error'
      )
    }
    expect(error.stack).toContain('Request body must be valid JSON.')
  })

  it('returns 404 when targetClientId is provided but the client is not connected', async () => {
    const { listening } = await createServerForTest()

    const response = await fetch(`${listening.url}/api/dev/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetClientId: 'nonexistent-client-id',
        command: { type: 'capture-page' },
      }),
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({
      error: "Dev client 'nonexistent-client-id' is not connected.",
    })
  })

  it('returns 409 when no targetClientId is given and no clients are connected', async () => {
    const { listening } = await createServerForTest()

    const response = await fetch(`${listening.url}/api/dev/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        command: { type: 'capture-page' },
      }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: 'No devtool websocket clients are connected.',
    })
  })

  it('rejects cross-site browser origins for /api/dev/commands', async () => {
    const { listening } = await createServerForTest()

    const response = await fetch(`${listening.url}/api/dev/commands`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({
        command: { type: 'capture-page' },
      }),
    })

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: 'Cross-origin browser requests are not allowed for this endpoint.',
    })
  })

  it('accepts localhost browser origins for /api/dev/commands', async () => {
    const { listening } = await createServerForTest()

    const response = await fetch(`${listening.url}/api/dev/commands`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: listening.url,
      },
      body: JSON.stringify({
        command: { type: 'capture-page' },
      }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: 'No devtool websocket clients are connected.',
    })
  })

  it('returns 415 when /api/dev/commands does not use application/json', async () => {
    const { listening } = await createServerForTest()

    const response = await fetch(`${listening.url}/api/dev/commands`, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
      },
      body: JSON.stringify({
        command: { type: 'capture-page' },
      }),
    })

    expect(response.status).toBe(415)
    expect(await response.json()).toMatchObject({
      error: 'Request body must use Content-Type: application/json.',
    })
  })

  it('rejects pending dev commands when the websocket client disconnects', async () => {
    const logger = createLoggerSpy()
    const { listening } = await createServerForTest(logger)
    const client = new WebSocket(
      `${listening.url.replace('http://', 'ws://')}/ws/dev`
    )
    let clientId = ''

    const welcomed = new Promise<void>((resolvePromise) => {
      client.on('message', (buffer) => {
        const message = JSON.parse(buffer.toString()) as {
          readonly type?: string
          readonly clientId?: string
        }

        if (message.type === 'welcome' && message.clientId) {
          clientId = message.clientId
          resolvePromise()
          return
        }

        if (message.type === 'run-command') {
          client.close()
        }
      })
    })

    await new Promise<void>((resolvePromise) => {
      client.once('open', () => {
        client.send(
          JSON.stringify({
            type: 'hello',
            protocolVersion: '1',
            extensionName: 'Scraping Devtools',
            extensionVersion: '0.0.0',
          })
        )
        resolvePromise()
      })
    })
    await welcomed

    const commandResponse = await Promise.race([
      fetch(`${listening.url}/api/dev/commands`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          command: {
            type: 'capture-page',
          },
        }),
      }),
      new Promise<never>((_, rejectPromise) => {
        setTimeout(() => {
          rejectPromise(new Error('Timed out waiting for command rejection.'))
        }, 1_000)
      }),
    ])

    expect(commandResponse.status).toBe(500)
    expect(await commandResponse.json()).toMatchObject({
      ok: false,
      error: `Dev client '${clientId}' disconnected before command completed.`,
    })
    expect(logger.warn).toHaveBeenCalledWith(
      '[scraping-server] rejected pending dev commands for disconnected client',
      {
        clientId,
        rejectedCommandCount: 1,
      }
    )
  })

  it('closes promptly when a devtools WebSocket client is still connected', async () => {
    const resource = await createServerForTest()
    const { server, listening } = resource
    const client = new WebSocket(
      `${listening.url.replace('http://', 'ws://')}/ws/dev`
    )

    await new Promise<void>((resolvePromise) => {
      client.on('message', (buffer) => {
        const message = JSON.parse(buffer.toString()) as { type?: string }
        if (message.type === 'welcome') {
          expect(message).toMatchObject({
            protocolVersion: '1',
          })
          resolvePromise()
        }
      })
      client.once('open', () => {
        client.send(
          JSON.stringify({
            type: 'hello',
            protocolVersion: '1',
            extensionName: 'Scraping Devtools',
            extensionVersion: '0.0.0',
          })
        )
      })
    })

    const idx = servers.indexOf(resource)
    if (idx !== -1) {
      servers.splice(idx, 1)
    }

    try {
      await expect(
        Promise.race([
          server.close(),
          new Promise<never>((_, rejectPromise) => {
            setTimeout(() => {
              rejectPromise(
                new Error('server.close() timed out with connected client')
              )
            }, 1_000)
          }),
        ])
      ).resolves.toBeUndefined()
    } finally {
      await rm(resource.tempDir, { recursive: true, force: true })
    }
  })

  it('rejects devtools clients with a missing protocol version', async () => {
    const logger = createLoggerSpy()
    const { listening } = await createServerForTest(logger)
    const client = new WebSocket(
      `${listening.url.replace('http://', 'ws://')}/ws/dev`
    )

    const protocolError = new Promise<{
      readonly type?: string
      readonly code?: string
      readonly expectedProtocolVersion?: string
      readonly receivedProtocolVersion?: string
    }>((resolvePromise) => {
      client.on('message', (buffer) => {
        resolvePromise(
          JSON.parse(buffer.toString()) as {
            readonly type?: string
            readonly code?: string
            readonly expectedProtocolVersion?: string
            readonly receivedProtocolVersion?: string
          }
        )
      })
    })

    const closed = new Promise<{ readonly code: number }>((resolvePromise) => {
      client.on('close', (code) => {
        resolvePromise({ code })
      })
    })

    await new Promise<void>((resolvePromise) => {
      client.once('open', () => {
        client.send(
          JSON.stringify({
            type: 'hello',
            extensionName: 'Old Devtools',
            extensionVersion: '0.0.0',
          })
        )
        resolvePromise()
      })
    })

    await expect(protocolError).resolves.toMatchObject({
      type: 'protocol-error',
      code: 'protocol-version-mismatch',
      expectedProtocolVersion: '1',
    })
    await expect(closed).resolves.toMatchObject({
      code: 1002,
    })
    expect(logger.warn).toHaveBeenCalledWith(
      '[scraping-server] rejected devtools client protocol',
      expect.objectContaining({
        expectedProtocolVersion: '1',
        receivedProtocolVersion: undefined,
      })
    )
  })

  it('closes the store when WebSocket shutdown fails', async () => {
    const closeError = new Error('WebSocket server close failed.')
    const originalClose = WebSocketServer.prototype.close
    const webSocketCloseSpy = vi
      .spyOn(WebSocketServer.prototype, 'close')
      .mockImplementation(function closeWithError(
        this: WebSocketServer,
        callback?: (error?: Error) => void
      ) {
        originalClose.call(this, () => {
          callback?.(closeError)
        })
      })
    const storeCloseSpy = vi.spyOn(PrismaScrapedDataStore.prototype, 'close')
    const resource = await createServerForTest()

    const idx = servers.indexOf(resource)
    if (idx !== -1) {
      servers.splice(idx, 1)
    }

    try {
      await expect(resource.server.close()).rejects.toThrow(closeError)
      expect(storeCloseSpy).toHaveBeenCalledTimes(1)
    } finally {
      webSocketCloseSpy.mockRestore()
      storeCloseSpy.mockRestore()
      await rm(resource.tempDir, { recursive: true, force: true })
    }
  })

  it('returns 400 for invalid JSON bodies without crashing the server', async () => {
    const { listening } = await createServerForTest()
    const response = await fetch(`${listening.url}/api/snapshots/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: '{"providerManifest":',
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: 'Request body must be valid JSON.',
    })

    const healthResponse = await fetch(`${listening.url}/health`)
    expect(healthResponse.status).toBe(200)
  })

  it('ignores malformed websocket frames and keeps the server available', async () => {
    const { listening } = await createServerForTest()
    const client = new WebSocket(
      `${listening.url.replace('http://', 'ws://')}/ws/dev`
    )

    await new Promise<void>((resolvePromise) => {
      client.once('open', () => {
        client.send('not-json')
        resolvePromise()
      })
    })

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))

    const healthResponse = await fetch(`${listening.url}/health`)
    expect(healthResponse.status).toBe(200)

    client.close()
  })

  it('returns 400 when providerManifest.id and snapshot.provider do not match', async () => {
    const { listening } = await createServerForTest()
    const snapshot: ProviderSnapshot = {
      provider: 'openai',
      capturedAt: new Date().toISOString(),
      source: 'dom',
      confidence: 'medium',
      rawVersion: 'test',
      metrics: [],
    }

    const response = await fetch(`${listening.url}/api/snapshots/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        providerManifest: {
          ...openAiProviderManifest,
          id: 'anthropic',
        },
        snapshot,
      }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: 'providerManifest.id must match snapshot.provider.',
    })
  })

  it('returns 400 when providerManifest is missing or malformed', async () => {
    const { listening } = await createServerForTest()
    const response = await fetch(`${listening.url}/api/snapshots/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        snapshot: {
          provider: 'openai',
        },
      }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(
      expect.objectContaining({
        error: expect.any(String),
      })
    )
  })

  it('returns 400 when providerManifest shape is incomplete', async () => {
    const { listening } = await createServerForTest()
    const response = await fetch(`${listening.url}/api/snapshots/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        providerManifest: {
          id: 'openai',
          displayName: 'OpenAI',
          matches: ['https://chatgpt.com/*'],
          capabilities: ['usage'],
          debugSelectors: ['.not-a-probe'],
        },
        snapshot: {
          provider: 'openai',
        },
      }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(
      expect.objectContaining({
        error: expect.any(String),
      })
    )
  })

  it('returns 400 when /api/dev/commands receives an invalid command shape', async () => {
    const { listening } = await createServerForTest()
    const response = await fetch(`${listening.url}/api/dev/commands`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        command: {
          type: 'fetch-json',
          url: 42,
        },
      }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(
      expect.objectContaining({
        error: expect.any(String),
      })
    )
  })

  it('returns 400 when snapshot history query is malformed', async () => {
    const { listening } = await createServerForTest()
    const response = await fetch(
      `${listening.url}/api/snapshots/history?limit=0`
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(
      expect.objectContaining({
        error: expect.any(String),
      })
    )
  })

  it('returns 400 when snapshot latest query is malformed', async () => {
    const { listening } = await createServerForTest()
    const response = await fetch(
      `${listening.url}/api/snapshots/latest?source=extension`
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(
      expect.objectContaining({
        error: expect.any(String),
      })
    )
  })

  it('lists the union of manifest-backed and legacy snapshot-only providers', async () => {
    const { listening } = await createServerForTest()
    const fallbackTempDir = await mkdtemp(
      path.join(os.tmpdir(), 'scraping-server-')
    )
    const fallbackLogger = createLoggerSpy()
    const fallbackStoreServer = createScrapingServer({
      host: '127.0.0.1',
      port: 0,
      storeFile: path.join(fallbackTempDir, 'fallback.sqlite'),
      logger: fallbackLogger,
    })

    servers.push({
      tempDir: fallbackTempDir,
      server: fallbackStoreServer,
      listening: await fallbackStoreServer.listen(),
    })

    const fallbackStoreFile = path.join(fallbackTempDir, 'fallback.sqlite')
    const db = new DatabaseSync(fallbackStoreFile)
    try {
      db.exec(`
        INSERT INTO DeterministicSnapshotRecord(provider,snapshotJson) VALUES ('openai','{}');
        INSERT INTO ProviderManifestRecord(provider,manifestJson) VALUES ('github-copilot','{}');
      `)
    } finally {
      db.close()
    }

    const statusResponse = await fetch(
      `${servers.at(-1)?.listening.url ?? listening.url}/api/status`
    )

    expect(await statusResponse.json()).toMatchObject({
      snapshotProviders: ['github-copilot', 'openai'],
    })
  })
})

describe('Host header validation', () => {
  it('rejects HTTP requests with a mismatched Host header with 421', async () => {
    const { listening } = await createServerForTest()
    const url = new URL(listening.url)

    const statusCode = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: url.hostname,
          port: Number(url.port),
          path: '/health',
          method: 'GET',
          headers: { Host: 'attacker.example.com:1234' },
        },
        (res) => {
          resolve(res.statusCode ?? 0)
        }
      )
      req.on('error', reject)
      req.end()
    })

    expect(statusCode).toBe(421)
  })

  it('rejects WebSocket upgrades with a mismatched Host header', async () => {
    const { listening } = await createServerForTest()

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://${listening.host}:${listening.port}/ws/dev`,
          { headers: { Host: 'attacker.example.com:1234' } }
        )
        ws.on('open', resolve)
        ws.on('error', reject)
        ws.on('unexpected-response', (_req, res) => {
          reject(new Error(`Unexpected response: ${String(res.statusCode)}`))
        })
      })
    ).rejects.toThrow()
  })

  it('rejects WebSocket upgrades with a cross-site Origin header', async () => {
    const { listening } = await createServerForTest()

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://${listening.host}:${listening.port}/ws/dev`,
          { headers: { Origin: 'http://evil.example.com' } }
        )
        ws.on('open', resolve)
        ws.on('error', reject)
        ws.on('unexpected-response', (_req, res) => {
          reject(new Error(`Unexpected response: ${String(res.statusCode)}`))
        })
      })
    ).rejects.toThrow()
  })

  it('accepts WebSocket upgrades with a chrome-extension:// Origin header', async () => {
    const { listening } = await createServerForTest()

    const ws = new WebSocket(
      `ws://${listening.host}:${listening.port}/ws/dev`,
      {
        headers: {
          Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        },
      }
    )

    await new Promise<void>((resolve, reject) => {
      ws.on('open', resolve)
      ws.on('error', reject)
    })
    ws.close()
  })
})

describe('SQLite store compatibility', () => {
  // Startup DDL of the Prisma 7 implementation (main 2fe3c088), verbatim.
  // Legacy files are built from this copy with node:sqlite alone, so the new
  // implementation first meets them as an existing store.
  const legacyStartupDdl = [
    `
      CREATE TABLE IF NOT EXISTS "DeterministicSnapshotRecord" (
        "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
        "provider" TEXT NOT NULL,
        "snapshotJson" TEXT NOT NULL,
        "receivedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `,
    `
      CREATE INDEX IF NOT EXISTS "DeterministicSnapshotRecord_provider_receivedAt_idx"
      ON "DeterministicSnapshotRecord" ("provider", "receivedAt")
    `,
    `
      CREATE TABLE IF NOT EXISTS "ProviderManifestRecord" (
        "provider" TEXT NOT NULL PRIMARY KEY,
        "manifestJson" TEXT NOT NULL,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `,
  ]

  const legacySnapshot = (
    provider: string,
    rawVersion: string
  ): ProviderSnapshot => ({
    provider,
    accountLabel: '利用者',
    capturedAt: '2025-01-01T00:59:59.000Z',
    source: 'dom',
    confidence: 'medium',
    rawVersion,
    metrics: [
      { key: 'codex_5h', label: '使用量', remaining: 12.5, unit: 'percent' },
    ],
  })

  // Stored forms: Prisma 7 with libSQL wrote `+00:00` (measured with 7.10.1),
  // SQLite's CURRENT_TIMESTAMP default has no zone, and one row has an offset.
  // As text they sort later, 旧, other, tie; as instants 旧, other, later, tie.
  const legacySnapshotRows = [
    {
      snapshotJson: JSON.stringify({
        ...legacySnapshot('openai', '旧'),
        note: null,
      }),
      receivedAt: '2025-01-01T01:00:00.123+00:00',
      utc: '2025-01-01T01:00:00.123Z',
    },
    {
      snapshotJson: JSON.stringify(legacySnapshot('openai', 'later'), null, 2),
      receivedAt: '2025-01-01 22:00:00',
      utc: '2025-01-01T22:00:00.000Z',
    },
    {
      snapshotJson: JSON.stringify(legacySnapshot('openai', 'tie')),
      receivedAt: '2025-01-02T07:00:00.000+09:00',
      utc: '2025-01-01T22:00:00.000Z',
    },
    {
      snapshotJson: JSON.stringify(legacySnapshot('github-copilot', 'other')),
      receivedAt: '2025-01-01T12:00:00.000+00:00',
      utc: '2025-01-01T12:00:00.000Z',
    },
  ].map((row, index) => ({
    ...row,
    id: index + 1,
    provider: (JSON.parse(row.snapshotJson) as ProviderSnapshot).provider,
  }))

  const anthropicManifest: ProviderManifest = {
    ...openAiProviderManifest,
    id: 'anthropic',
    displayName: 'Anthropic 日本語',
  }
  const legacyManifestRows = [
    {
      provider: 'anthropic',
      manifestJson: JSON.stringify(anthropicManifest, null, 2),
      updatedAt: '2025-01-01 01:00:00',
      utc: '2025-01-01T01:00:00.000Z',
    },
    {
      provider: 'openai',
      manifestJson: JSON.stringify(openAiProviderManifest),
      updatedAt: '2025-01-01T01:00:00.123+00:00',
      utc: '2025-01-01T01:00:00.123Z',
    },
  ]

  function readStore(file: string) {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const all = (sql: string) =>
        db
          .prepare(sql)
          .all()
          .map((row) => ({ ...row }))
      return {
        schema: all(
          'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name'
        ),
        snapshots: all(
          'SELECT id, provider, snapshotJson, receivedAt FROM DeterministicSnapshotRecord ORDER BY id'
        ),
        manifests: all(
          'SELECT provider, manifestJson, updatedAt FROM ProviderManifestRecord ORDER BY provider'
        ),
        sequence: all('SELECT name, seq FROM sqlite_sequence'),
        integrity: all('PRAGMA integrity_check'),
      }
    } finally {
      db.close()
    }
  }

  function execute(file: string, sql: string) {
    const db = new DatabaseSync(file)
    try {
      db.exec(sql)
    } finally {
      db.close()
    }
  }

  async function sha256(file: string) {
    return createHash('sha256')
      .update(await readFile(file))
      .digest('hex')
  }

  /**
   * Builds a Prisma 7 era store outside the project, checks its initial state
   * and hands out a copy. Nothing here touches the new implementation.
   */
  async function createLegacyStore(corruption?: string) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'scraping-legacy-'))
    const stores: PrismaScrapedDataStore[] = []
    onTestFinished(async () => {
      for (const store of stores) await store.close()
      await rm(dir, { recursive: true, force: true })
    })

    const legacyFile = path.join(dir, 'legacy.sqlite')
    const db = new DatabaseSync(legacyFile)
    try {
      for (const statement of legacyStartupDdl) db.exec(statement)
      const insertSnapshot = db.prepare(
        'INSERT INTO "DeterministicSnapshotRecord" ("provider", "snapshotJson", "receivedAt") VALUES (?, ?, ?)'
      )
      for (const row of legacySnapshotRows) {
        insertSnapshot.run(row.provider, row.snapshotJson, row.receivedAt)
      }
      // A deleted newest row: AUTOINCREMENT must never hand out its ID again.
      insertSnapshot.run('openai', '{}', '2025-01-03T00:00:00.000+00:00')
      db.exec('DELETE FROM "DeterministicSnapshotRecord" WHERE "id" = 5')
      const insertManifest = db.prepare(
        'INSERT INTO "ProviderManifestRecord" ("provider", "manifestJson", "updatedAt") VALUES (?, ?, ?)'
      )
      for (const row of legacyManifestRows) {
        insertManifest.run(row.provider, row.manifestJson, row.updatedAt)
      }
    } finally {
      db.close()
    }

    expect(readStore(legacyFile)).toEqual({
      schema: [
        expect.objectContaining({
          type: 'table',
          name: 'DeterministicSnapshotRecord',
        }),
        expect.objectContaining({
          type: 'index',
          name: 'DeterministicSnapshotRecord_provider_receivedAt_idx',
          tbl_name: 'DeterministicSnapshotRecord',
        }),
        expect.objectContaining({
          type: 'table',
          name: 'ProviderManifestRecord',
        }),
        expect.objectContaining({
          type: 'index',
          name: 'sqlite_autoindex_ProviderManifestRecord_1',
        }),
        expect.objectContaining({ type: 'table', name: 'sqlite_sequence' }),
      ],
      snapshots: legacySnapshotRows.map(
        ({ id, provider, snapshotJson, receivedAt }) => ({
          id,
          provider,
          snapshotJson,
          receivedAt,
        })
      ),
      manifests: legacyManifestRows.map(
        ({ provider, manifestJson, updatedAt }) => ({
          provider,
          manifestJson,
          updatedAt,
        })
      ),
      sequence: [{ name: 'DeterministicSnapshotRecord', seq: 5 }],
      integrity: [{ integrity_check: 'ok' }],
    })

    if (corruption) execute(legacyFile, corruption)
    const storeFile = path.join(dir, 'store.sqlite')
    await copyFile(legacyFile, storeFile)
    return {
      dir,
      legacyFile,
      storeFile,
      before: readStore(legacyFile),
      legacyHash: await sha256(legacyFile),
      open(file = storeFile) {
        const store = new PrismaScrapedDataStore(file)
        stores.push(store)
        return store
      },
    }
  }

  const rawVersions = (
    records: readonly { snapshot: ProviderSnapshot }[]
  ): string[] => records.map((record) => record.snapshot.rawVersion)

  it('opens a legacy store for the first time without losing schema, rows or order', async () => {
    const legacy = await createLegacyStore()
    const store = legacy.open()
    await store.load()

    // Schema, row count, IDs, JSON bytes and the ID sequence are untouched;
    // only the text form of each instant changes.
    const migrated = readStore(legacy.storeFile)
    expect(migrated).toEqual({
      ...legacy.before,
      snapshots: legacySnapshotRows.map(
        ({ id, provider, snapshotJson, utc }) => ({
          id,
          provider,
          snapshotJson,
          receivedAt: utc,
        })
      ),
      manifests: legacyManifestRows.map(({ provider, manifestJson, utc }) => ({
        provider,
        manifestJson,
        updatedAt: utc,
      })),
    })

    const [old, later, tie, other] = legacySnapshotRows
    const history = await store.getHistory({})
    expect(history).toEqual(
      [old, other, later, tie].map((row) => ({
        snapshot: JSON.parse(row.snapshotJson),
        receivedAt: row.utc,
      }))
    )
    // Both bounds are inclusive, and rows at the same instant keep ID order.
    expect(
      rawVersions(
        await store.getHistory({
          provider: 'openai',
          from: old.utc,
          to: later.utc,
        })
      )
    ).toEqual(['旧', 'later', 'tie'])
    expect(
      rawVersions(
        await store.getHistory({
          from: '2025-01-01T01:00:00.124Z',
          to: '2025-01-01T21:59:59.999Z',
        })
      )
    ).toEqual(['other'])
    expect(
      rawVersions(await store.getHistory({ from: later.utc, limit: 1 }))
    ).toEqual(['later'])
    expect(await store.getLatest({})).toEqual(history[3])
    expect(await store.getLatest({ provider: 'github-copilot' })).toEqual(
      history[1]
    )
    expect(await store.getLatestAll()).toEqual({
      'github-copilot': history[1]?.snapshot,
      openai: history[3]?.snapshot,
    })
    expect(await store.listProviderIds()).toEqual([
      'anthropic',
      'github-copilot',
      'openai',
    ])
    expect(await store.listProviderManifests()).toEqual([
      anthropicManifest,
      openAiProviderManifest,
    ])

    // New writes continue the ID sequence and sort after every legacy row.
    const manifest = { ...openAiProviderManifest, displayName: '更新' }
    const snapshot = legacySnapshot('openai', 'new')
    const saved = await store.submitDeterministicSnapshot(manifest, snapshot)
    expect(saved.receivedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
    const written = readStore(legacy.storeFile)
    expect(written).toEqual({
      ...migrated,
      snapshots: [
        ...migrated.snapshots,
        {
          id: 6,
          provider: 'openai',
          snapshotJson: JSON.stringify(snapshot),
          receivedAt: saved.receivedAt,
        },
      ],
      manifests: [
        migrated.manifests[0],
        {
          provider: 'openai',
          manifestJson: JSON.stringify(manifest),
          updatedAt: saved.receivedAt,
        },
      ],
      sequence: [{ name: 'DeterministicSnapshotRecord', seq: 6 }],
    })
    expect(await store.getHistory({})).toEqual([...history, saved])
    expect(await store.getLatest({})).toEqual(saved)

    // A failing insert rolls back the manifest update of the same submit.
    execute(
      legacy.storeFile,
      `CREATE TRIGGER "fail" BEFORE INSERT ON "DeterministicSnapshotRecord" BEGIN SELECT RAISE(ABORT, 'rollback'); END`
    )
    await expect(
      store.submitDeterministicSnapshot(
        { ...manifest, displayName: 'rolled back' },
        legacySnapshot('openai', 'rejected')
      )
    ).rejects.toThrow()
    execute(legacy.storeFile, 'DROP TRIGGER "fail"')
    expect(readStore(legacy.storeFile)).toEqual(written)

    // Restarting changes nothing, and only the copy was ever written.
    await store.close()
    const restarted = legacy.open()
    await restarted.load()
    expect(readStore(legacy.storeFile)).toEqual(written)
    expect(await restarted.getHistory({})).toEqual([...history, saved])
    expect(await restarted.getProviderManifest('openai')).toEqual(manifest)
    expect(await sha256(legacy.legacyFile)).toBe(legacy.legacyHash)
  })

  it('lists latest snapshots in the provider order of the Prisma 7 query', async () => {
    const legacy = await createLegacyStore()
    const store = legacy.open()
    await store.load()
    for (const provider of ['a_b', 'Zeta', 'a1']) {
      await store.submitDeterministicSnapshot(
        { ...openAiProviderManifest, id: provider },
        legacySnapshot(provider, 'order')
      )
    }

    // SQLite's binary collation, as measured with Prisma 7.10.1: a locale
    // order would put `a_b` first and `Zeta` last.
    expect(Object.keys(await store.getLatestAll())).toEqual([
      'Zeta',
      'a1',
      'a_b',
      'github-copilot',
      'openai',
    ])
  })

  it.each([
    [
      'an impossible date in the manifest table',
      `UPDATE "ProviderManifestRecord" SET "updatedAt" = '2025-02-30 00:00:00' WHERE "provider" = 'openai'`,
    ],
    [
      'an integer epoch in the snapshot table',
      `UPDATE "DeterministicSnapshotRecord" SET "receivedAt" = 1735693200123 WHERE "id" = 3`,
    ],
    [
      'sub-millisecond precision in the snapshot table',
      `UPDATE "DeterministicSnapshotRecord" SET "receivedAt" = '2025-01-01T12:00:00.000123+00:00' WHERE "id" = 4`,
    ],
  ])(
    'leaves a legacy store unchanged when it has %s',
    async (_case, corruption) => {
      const legacy = await createLegacyStore(corruption)
      const store = legacy.open()

      await expect(store.load()).rejects.toThrow(/SQLite timestamp/)
      // Neither table is partly normalized: the file stays byte-identical.
      expect(readStore(legacy.storeFile)).toEqual(legacy.before)
      expect(await sha256(legacy.storeFile)).toBe(legacy.legacyHash)
      await expect(store.getHistory({})).rejects.toThrow(
        'Store has not been loaded'
      )
    }
  )

  it.each(['22.13.0', '22.13.1', '22.19.0', '23.11.1', '24.10.0', '25.9.0'])(
    'refuses Node.js %s before touching a legacy store',
    async (version) => {
      const legacy = await createLegacyStore()
      const actual = Object.getOwnPropertyDescriptor(process.versions, 'node')
      if (!actual) throw new Error('process.versions.node is missing')
      Object.defineProperty(process.versions, 'node', {
        ...actual,
        value: version,
      })
      onTestFinished(() => {
        Object.defineProperty(process.versions, 'node', actual)
      })
      const missingFile = path.join(legacy.dir, 'missing', 'store.sqlite')

      await expect(legacy.open().load()).rejects.toThrow(
        'SQLite storage requires Node.js ^22.20.0 || ^24.11.0 || >=26.0.0'
      )
      await expect(legacy.open(missingFile).load()).rejects.toThrow(
        'SQLite storage requires Node.js'
      )
      expect(await sha256(legacy.storeFile)).toBe(legacy.legacyHash)
      await expect(readFile(missingFile)).rejects.toThrow(/ENOENT/)
      await expect(readFile(path.dirname(missingFile))).rejects.toThrow(
        /ENOENT/
      )
    }
  )

  it('creates new stores with the schema of legacy stores', async () => {
    const legacy = await createLegacyStore()
    const freshFile = path.join(legacy.dir, 'fresh.sqlite')
    await legacy.open(freshFile).load()

    const statements = (file: string) =>
      readStore(file).schema.map((object) => ({
        ...object,
        sql: String(object.sql).replace(/\s+/g, ' '),
      }))
    expect(statements(freshFile)).toEqual(statements(legacy.legacyFile))
  })
})
