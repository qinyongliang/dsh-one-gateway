/**
 * dsh-one-gateway — an OpenAI-compatible gateway for DeepSeek Harness.
 *
 * Mounts GET /v1/models, POST /v1/chat/completions and POST /v1/responses on
 * the DSH Web server plus an optional standalone LAN listener, and answers
 * every call through the `llm` service. The gateway never reads, stores, or
 * refreshes a provider credential itself: each registered provider plugin
 * serves the request with its own session lifecycle and failover.
 *
 * Features: model groups with pre-first-byte failover and per-leg 429 retry,
 * aliases (manual + auto-derived, dismissible), session stickiness, SQLite
 * request history (30-day rows, forever daily aggregates), a contribution
 * wall and paginated request table, API keys, and a sidebar management page.
 *
 * @module dsh-one-gateway
 */

import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import {
  ToolCallId,
  createMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { AsyncLocalStorage } from 'node:async_hooks'
import Schema from '@deepseek-ai/schemastery'
import {
  GatewayGroupStore,
  MEMBER_PREFIX,
  RELAY_MEMBER_PROVIDER,
  defaultGroupsFile,
  normalizeKind,
  referrersOf,
} from './groups.js'
import { GatewayKeyStore, defaultKeysFile } from './keys.js'
import { AliasStore, defaultAliasesFile } from './aliases.js'
import { foldName } from './names.js'
import { RequestStore } from './request-store.js'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { GroupStats } from './stats.js'
import { StatsStore } from './stats-store.js'
import {
  isRetryableRateLimit,
  normalizeRetry429,
  orderLegs,
  retryDelayMs,
  sleep,
} from './strategy.js'

/** Cordis plugin name. */
export const name = 'dsh-one-gateway'

/** The two services the gateway cannot work without. */
export const inject = ['llm', 'webServer']

/**
 * Settings-page endpoint, mounted under Connection's shared `/api` prefix.
 *
 * The path matters for reverse-proxy deployments. A fronting gateway (the fnOS
 * unified gateway, for one) only rewrites the request paths it knows belong to
 * the application: DSH's own `/api`, `/plugins`, and a few other prefixes. A
 * plugin-private channel such as `/one-gateway` is not on that list, so the
 * browser's request never reaches DSH and the settings page dies with a 404.
 *
 * Mounting under `/api` reuses the one prefix every deployment already routes,
 * and keeps the existing Connection trust fence and browser authentication.
 */
const SETTINGS_ROUTE = '/api/model-hub'

/** Default mount point; every route lives under it. */
const DEFAULT_PATH = '/v1'

/**
 * Separator between the provider prefix and the model id in an exposed name.
 *
 * Provider model ids collide across providers: `deepseek-v4-flash` is served by
 * both `deepseek-official` and `acme` in a stock composition. A bare id is
 * therefore ambiguous, so every exposed model is named `<provider>_<model>`
 * (e.g. `acme_deepseek-v4-flash`).
 *
 * An underscore is used rather than a slash so the name stays a single opaque
 * token for clients: some OpenAI-compatible tools treat `/` as a path segment
 * or a namespace separator, and a slash would also collide with the legacy
 * `provider/model` spelling this gateway still accepts.
 */
const PROVIDER_SEPARATOR = '_'

/**
 * Depth ceilings for the three recursion paths a group graph can create.
 *
 * They are three constants, not one, because the paths are genuinely different
 * and share no carrier:
 *
 *  - RESOLUTION: `resolveRoute` -> `resolveLeg` -> `resolveRoute`, entirely
 *    synchronous and BEFORE any request options exist. This is the path a
 *    plain group-name cycle takes, and it is reachable from the settings page
 *    today.
 *  - DISPATCH: `ctx.llm.stream` -> adapter -> `streamGroup` -> `ctx.llm.stream`.
 *    Reached only through a prefixed member, i.e. only for a composite.
 *  - CAPABILITY: `groupCapabilities` -> `resolveModelInfo` -> adapter ->
 *    `#capabilities` -> `groupCapabilities`. Triggered by building the model
 *    catalog, so merely OPENING the Models page walks it.
 *
 * A single shared ceiling would make tuning one path silently move the others,
 * and the paths' natural depths differ anyway (a capability walk nests one
 * level per group, a dispatch walk one per composite).
 */
const MAX_RESOLUTION_DEPTH = 8
const MAX_DISPATCH_DEPTH = 4
const MAX_CAPABILITY_DEPTH = 8

/**
 * Marks the dispatch-depth counter carried on a request's options.
 *
 * A Symbol, so it cannot collide with a field DSH itself sets and is invisible
 * to anything that enumerates or serializes the options object. DSH passes the
 * options it was handed straight through to the adapter, so a value attached
 * here survives the round trip back into `streamGroup`.
 */
const DISPATCH_DEPTH = Symbol('dsh-one-gateway.dispatch-depth')

/**
 * Carries the capability-walk depth across `ctx.llm.resolveModelInfo`.
 *
 * The resolution and dispatch paths can pass their depth as an ordinary value,
 * but the capability path CANNOT: its recursion leaves this plugin entirely —
 * `groupCapabilities` calls DSH, DSH calls the adapter this plugin
 * registered, and the adapter calls back into `groupCapabilities`. There is no
 * argument slot of ours in that middle hop, so the depth rides an async-context
 * store instead, which is also what keeps two concurrent catalog builds from
 * seeing each other's counter.
 */
const capabilityDepth = new AsyncLocalStorage()

/** Error code for a cycle detected on the resolution path. */
const CODE_CYCLE = 'group_cycle'

/** Error code for a cycle (or excess depth) on the capability path. */
const CODE_CAPABILITY_CYCLE = 'group_capability_cycle'

/**
 * Whether a failure is one of this plugin's own recursion guards.
 *
 * The failover loops catch every error a member can raise and simply try the
 * next member. A guard error must NOT be swallowed that way: the request would
 * end as a bare `group_empty` and the actual cause would never reach the
 * caller or the log. Both loops consult this before deciding to continue.
 * @param error - whatever a member resolution threw.
 */
function isGuardError(error) {
  return error?.code === CODE_CYCLE
    || error?.code === CODE_CAPABILITY_CYCLE
    || error?.code === 'group_self_reference'
}

/**
 * Build the exposed model id for one provider/model pair.
 * @param provider - provider route id.
 * @param model - provider-side model id.
 * @returns the namespaced id clients pass as `model`.
 */
function exposedModelId(provider, model) {
  return `${provider}${PROVIDER_SEPARATOR}${model}`
}

/**
 * Split an exposed model id back into its provider and model parts.
 *
 * The provider list is searched longest-first so a provider whose own id
 * contains the separator still wins over a shorter accidental prefix.
 * @param raw - the requested model id.
 * @param providers - every known provider route id.
 * @returns the split parts, or undefined when no provider prefixes the id.
 */
function splitExposedModelId(raw, providers) {
  const candidates = [...providers].sort((a, b) => b.length - a.length)
  for (const provider of candidates) {
    const prefix = `${provider}${PROVIDER_SEPARATOR}`
    if (raw.startsWith(prefix) && raw.length > prefix.length) {
      return { provider, model: raw.slice(prefix.length) }
    }
  }
  return undefined
}

/** Request-body ceiling. Generous enough for base64 images, bounded regardless. */
const MAX_BODY_BYTES = 32 * 1024 * 1024

/**
 * Synthetic provider id for the gateway's own catalog entries (groups).
 * Only used to tag and filter those entries; the gateway never registers
 * itself as a DSH provider.
 */
const RELAY_PROVIDER_ID = RELAY_MEMBER_PROVIDER

/** How often a parked candidate is re-tested. */
const QUOTA_PROBE_INTERVAL_MS = 10 * 60 * 1000

/** Token ceiling for a probe: it exists to learn "does this answer", not to work. */
const QUOTA_PROBE_MAX_TOKENS = 16

/** How long a provider model listing is reused before re-reading the adapter. */
const CATALOG_TTL_MS = 30_000

/** Image media types the attachment service accepts. */
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/**
 * Validate and normalize the plugin config.
 *
 * Deliberately hand-rolled rather than expressed as a Schemastery schema: the
 * plugin then has no runtime dependency beyond its injected peers, which keeps
 * a `file:`-linked install self-contained.
 *
 * @param config - raw config object from the profile patch layer.
 * @returns normalized configuration.
 */
function resolveConfig(config = {}) {
  const path = config.path ?? DEFAULT_PATH
  if (typeof path !== 'string' || !path.startsWith('/') || path === '/' || path.endsWith('/')) {
    throw new Error('dsh-one-gateway: path must be an absolute non-root pathname without a trailing slash')
  }
  const apiKeys = config.apiKeys ?? []
  if (!Array.isArray(apiKeys) || apiKeys.some((key) => typeof key !== 'string' || key.length === 0)) {
    throw new Error('dsh-one-gateway: apiKeys must be an array of non-empty strings')
  }
  const providers = config.providers ?? []
  if (!Array.isArray(providers) || providers.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new Error('dsh-one-gateway: providers must be an array of non-empty provider ids')
  }
  if (config.defaultProvider !== undefined && typeof config.defaultProvider !== 'string') {
    throw new Error('dsh-one-gateway: defaultProvider must be a string')
  }
  if (config.cors !== undefined && typeof config.cors !== 'boolean') {
    throw new Error('dsh-one-gateway: cors must be a boolean')
  }
  if (config.keysFile !== undefined && (typeof config.keysFile !== 'string' || config.keysFile.length === 0)) {
    throw new Error('dsh-one-gateway: keysFile must be a non-empty path string')
  }
  if (config.groupsFile !== undefined && (typeof config.groupsFile !== 'string' || config.groupsFile.length === 0)) {
    throw new Error('dsh-one-gateway: groupsFile must be a non-empty path string')
  }
  /**
   * Optional second listener for LAN clients.
   *
   * `false` (the default) keeps the gateway reachable only where the DSH Web
   * server itself is bound. A number binds an additional standalone HTTP
   * server on `0.0.0.0` at that port, serving the same `/v1` API without
   * exposing the Web UI, its session cookies, or any other DSH route.
   */
  let lanPort = false
  if (config.lanPort !== undefined && config.lanPort !== false) {
    // 0 is allowed and asks the OS for a free port, which avoids collisions
    // with whatever else the host already runs.
    if (!Number.isInteger(config.lanPort) || config.lanPort < 0 || config.lanPort > 65535) {
      throw new Error('dsh-one-gateway: lanPort must be false or an integer from 0 through 65535')
    }
    lanPort = config.lanPort
  }
  if (config.lanHost !== undefined && typeof config.lanHost !== 'string') {
    throw new Error('dsh-one-gateway: lanHost must be a string')
  }
  if (config.mount !== undefined && typeof config.mount !== 'boolean') {
    throw new Error('dsh-one-gateway: mount must be a boolean')
  }
  return {
    path,
    apiKeys,
    providers,
    defaultProvider: config.defaultProvider,
    cors: config.cors ?? true,
    keysFile: config.keysFile,
    groupsFile: config.groupsFile,
    aliasesFile: config.aliasesFile,
    autoAlias: config.autoAlias ?? true,
    // 0.5.0 statistics persistence. Default ON per design decision 1; a
    // schema-mandatory key list means an unlisted key would silently vanish,
    // which is why all three are spelled out here.
    statsPersist: config.statsPersist ?? true,
    statsFile: config.statsFile,
    statsRetentionDays: clampRetentionDays(config.statsRetentionDays ?? 90),
    // Whether to also mount the routes on DSH's own web server. That server is
    // DSH's, not the gateway's: mounting there makes the OpenAI surface reachable
    // on the DSH port and inside every route that server already serves, which
    // is rarely what a gateway wants. Off by default when a standalone listener
    // is configured; on otherwise, so the routes are never silently unreachable.
    mount: config.mount ?? !(config.lanPort !== undefined && config.lanPort !== false),
    lanPort,
    lanHost: config.lanHost ?? '0.0.0.0',
  }
}

/**
 * Clamp the retention setting to a sane range.
 *
 * A user value of 0 or below would make the store prune everything the moment
 * it is written; an unbounded value defeats the "JSON needs a limit" rationale
 * the whole day-bucket design rests on. 1..365 covers every real answer.
 */
function clampRetentionDays(value) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return 90
  return Math.min(365, Math.max(1, n))
}

/**
 * The plugin's configuration schema, exported for dsh 0.1.7.
 *
 * There the profile entry's `config` is validated by the host against this
 * exported `Config`, and the entry id doubles as the settings namespace the
 * provider card joins against. The schema mirrors exactly the profile-patch
 * shape {@link resolveConfig} accepts, with every field optional and no
 * defaults of its own — defaults stay {@link resolveConfig}'s decision, so
 * the host can never inject a value the plugin did not choose. Schemastery
 * keeps keys it does not know, so a user's profile patch survives validation
 * untouched; declaring the field types (e.g. `lanPort` as `boolean | number`)
 * is what still turns a typo into a load-time error instead of a silent
 * misconfiguration.
 *
 * Deliberately no `.volatile()` anywhere: that method only exists on 0.1.7's
 * schemastery, and a top-level call would crash the load on older hosts (see
 * {@link supportsVolatile} for why even a guarded branch at module top level
 * is not an option). The host-generated settings page this schema would
 * produce is suppressed instead — the real controls live in this plugin's own
 * settings page, and the provider card needs only the namespace join.
 */
export const Config = Schema.object({
  /**
   * Also mount the routes on DSH's own web server.
   *
   * That server belongs to DSH, so mounting there exposes the OpenAI surface on
   * the DSH port too. @default true, or false when `lanPort` is set
   */
  mount: Schema.boolean(),

  /** Mount point for the OpenAI-compatible routes. @default '/v1' */
  path: Schema.string(),
  /** Fixed API keys enforced in addition to any created from the settings page. */
  apiKeys: Schema.array(Schema.string()),
  /** Provider route ids to expose. Empty means every registered provider. */
  providers: Schema.array(Schema.string()),
  /** Provider preferred for a bare (un-namespaced) model id. */
  defaultProvider: Schema.string(),
  /** Send permissive CORS headers. */
  cors: Schema.boolean(),
  /** Key store path; defaults to `<DSH_HOME>/model-hub-keys.json`. */
  keysFile: Schema.string(),
  /** Model-group store path; defaults to `<DSH_HOME>/model-hub-groups.json`. */
  groupsFile: Schema.string(),
  /** Model-alias store path; defaults to `<DSH_HOME>/model-hub-aliases.json`. */
  aliasesFile: Schema.string(),
  /** Derive default aliases from model names at startup; duplicates become groups. */
  autoAlias: Schema.boolean(),
  /** `false` disables the LAN listener; a number is the port, 0 = OS-assigned. */
  lanPort: Schema.union([Schema.boolean(), Schema.number()]),
  /** Bind address for the LAN listener. */
  lanHost: Schema.string(),
  /** Persist per-day statistics to disk. */
  statsPersist: Schema.boolean(),
  /** Statistics store path; defaults to `<DSH_HOME>/model-hub-stats.json`. */
  statsFile: Schema.string(),
  /** Days of per-day statistics retained, clamped to 1..365. */
  statsRetentionDays: Schema.number(),
})

/** An HTTP-shaped failure carrying the status the gateway should answer with. */
class GatewayError extends Error {
  constructor(status, message, type = 'invalid_request_error', code, providerRetryAfterMs) {
    super(message)
    this.status = status
    this.type = type
    this.code = code
    /**
     * A detached provider-neutral failure snapshot.
     *
     * This is not decoration: `dsh-llm` normalizes anything an adapter throws
     * through `normalizeLlmFailure`, which trusts a code ONLY from a
     * `HarnessError` and otherwise reports `UNKNOWN`. A plain `Error` subclass
     * therefore loses its code at that boundary — and the code is exactly what
     * `dsh-llm-retry` matches against `retryableCodes`.
     *
     * Carrying an own `failure` data property is how a foreign adapter
     * preserves a code across that boundary, and the snapshot must be
     * consistent: `normalizeLlmFailure` uses it only when `failure.code` equals
     * the error's own `code`. Without this, a group whose every member was rate
     * limited reaches the agent loop as `UNKNOWN` and is silently never retried.
     *
     * `providerRetryAfterMs` rides along because it is the upstream's own
     * "come back in N ms" — `dsh-llm-retry` prefers it over its local backoff
     * (dsh-llm-retry:168-172), so dropping it makes the harness hammer a
     * provider that just asked for quiet. It is only attached when it is a
     * positive finite number: `failureSnapshot` rejects the WHOLE snapshot —
     * code included — if any single field is malformed, so a bad value here
     * would silently cost us retryability too.
     */
    if (typeof code === 'string' && code !== '' && typeof message === 'string' && message !== '') {
      const usable = Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs > 0
      this.failure = { message, code, status, ...(usable ? { providerRetryAfterMs } : {}) }
      // Also exposed directly, because the `/v1` handler reads the hint off the
      // thrown error to set a `Retry-After` header, while DSH reads it from the
      // `failure` snapshot above. Same fact, two consumers, two shapes.
      if (usable) this.providerRetryAfterMs = providerRetryAfterMs
    }
  }
}

/** Read one request body as bounded UTF-8 text. */
async function readBody(req) {
  const declared = req.headers['content-length']
  if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) {
    req.resume()
    throw new GatewayError(413, 'request body is too large', 'invalid_request_error', 'payload_too_large')
  }
  const chunks = []
  let size = 0
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      throw new GatewayError(413, 'request body is too large', 'invalid_request_error', 'payload_too_large')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** Read and parse a JSON request body. */
async function readJson(req) {
  const text = await readBody(req)
  if (text.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new GatewayError(400, `request body is not valid JSON: ${cause.message}`, 'invalid_request_error', 'invalid_json')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GatewayError(400, 'request body must be a JSON object', 'invalid_request_error', 'invalid_json')
  }
  return parsed
}

/** Write one JSON response. */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

/** Write one OpenAI-shaped error envelope. */
function sendError(res, status, message, type = 'invalid_request_error', code, providerRetryAfterMs) {
  // A real `Retry-After` header, because that is what an HTTP client actually
  // reads. The header is whole seconds by spec (RFC 9110), so a millisecond
  // hint is rounded UP: rounding down would let a client retry inside the
  // window the upstream asked us to respect. A sub-second hint still becomes
  // one second rather than zero, which would mean "retry immediately".
  const retryAfterSeconds = retryAfterSecondsOf(providerRetryAfterMs)
  if (retryAfterSeconds !== undefined) res.setHeader('retry-after', retryAfterSeconds)
  sendJson(res, status, { error: { message, type, code: code ?? null, param: null } })
}

/** Apply permissive CORS headers so browser-based clients work. */
function applyCors(res) {
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, openai-organization, openai-project')
  res.setHeader('access-control-max-age', '86400')
}

/** Compare a presented key against the config-supplied key list. */
function matchesStaticKey(presented, configured) {
  if (presented === undefined) return false
  const a = Buffer.from(presented)
  let ok = false
  for (const key of configured) {
    const b = Buffer.from(key)
    if (a.length !== b.length) continue
    let diff = 0
    for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i]
    if (diff === 0) ok = true
  }
  return ok
}

/** Extract a bearer token from either accepted header. */
function presentedKey(req) {
  const header = req.headers['authorization']
  if (typeof header === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match !== null) return match[1]
  }
  const apiKey = req.headers['x-api-key']
  if (typeof apiKey === 'string' && apiKey.length > 0) return apiKey
  return undefined
}

/** Map a DSH provider-neutral failure code to an HTTP status. */
function statusForCode(code) {
  switch (code) {
    case 'AUTH':
    case 'INVALID_CREDENTIAL':
    case 'MISSING_CREDENTIAL':
      // `AUTH` is what `dsh-llm-deepseek` reports for HTTP 401 AND 403
      // (dsh-llm-deepseek:1513). Answering 502 would tell the caller "the
      // gateway broke" when the truth is "your credential is wrong" — a
      // distinction the caller acts on differently.
      return 401
    case 'QUOTA_EXCEEDED':
    case 'QUOTA':
    case 'RATE_LIMIT':
      return 429
    case 'UNSUPPORTED_CONTENT':
    case 'UNSUPPORTED_OPTION':
    case 'UNSUPPORTED_REASONING_EFFORT':
    case 'INVALID_REQUEST':
    case 'INVALID_PREPARED_CALL':
    case 'CONTEXT_WINDOW_EXCEEDED':
      return 400
    case 'ABORTED':
      return 499
    default:
      return 502
  }
}

/**
 * The HTTP status for a DSH failure, preferring the provider's own status.
 *
 * A code maps to a family, but the provider already told us the exact status —
 * `dsh-llm-deepseek` attaches `status: response.status` to every HTTP failure
 * it raises. Reusing that preserves detail a code loses: `AUTH` covers both 401
 * and 403, and a provider-specific `HTTP_402` has no code mapping at all.
 *
 * @param failure - a normalized `{code, status, ...}` failure.
 * @returns an HTTP status.
 */
function statusForFailure(failure) {
  const reported = failure?.status
  if (Number.isInteger(reported) && reported >= 100 && reported <= 599) return reported
  return statusForCode(failure?.code)
}

/** Map a DSH failure to an HTTP status, preferring the provider's own status. */
function statusForError(error) {
  if (error instanceof GatewayError) return error.status
  if (Number.isInteger(error?.status)) return error.status
  return statusForCode(error?.code)
}

/** Collapse an unknown thrown value into a message. */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Convert an upstream retry hint into a whole-second `Retry-After` value.
 *
 * `dsh-llm` measures the hint in milliseconds while HTTP specifies whole
 * seconds, so this rounds UP: a client that retried inside the window the
 * provider asked for would be exactly the behavior the hint exists to prevent.
 *
 * @param providerRetryAfterMs - the upstream hint, if any.
 * @returns whole seconds, or undefined when there is no usable hint.
 */
function retryAfterSecondsOf(providerRetryAfterMs) {
  if (!Number.isFinite(providerRetryAfterMs) || providerRetryAfterMs <= 0) return undefined
  return Math.max(1, Math.ceil(providerRetryAfterMs / 1000))
}

/**
 * Drop the internal retry hint from an error payload bound for the wire.
 *
 * @param payload - an error object that may carry `providerRetryAfterMs`.
 * @returns the same fields minus the hint.
 */
function withoutRetryHint(payload) {
  const { providerRetryAfterMs: _internal, ...rest } = payload
  return rest
}

/**
 * Parse a `data:` URL into bytes and a declared media type.
 * @param url - the full data URL.
 * @returns bytes and media type, or undefined when it is not a decodable image data URL.
 */
function parseDataUrl(url) {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(url)
  if (match === null) return undefined
  const mediaType = match[1].toLowerCase()
  const isBase64 = match[2] !== undefined
  const payload = match[3]
  const data = isBase64
    ? Buffer.from(payload, 'base64')
    : Buffer.from(decodeURIComponent(payload), 'utf8')
  return { data, mediaType }
}

/**
 * Turn one OpenAI `image_url` part into a durable DSH image attachment.
 *
 * Remote URLs are fetched here because the provider adapters read images from
 * the attachment store, not from the wire. A fetched response must declare an
 * accepted media type; the attachment service re-validates the decoded bytes.
 *
 * @param part - the OpenAI content part.
 * @param attachments - the attachment service, when present.
 * @returns an image content block.
 */
async function imageBlockFromPart(part, attachments, signal) {
  if (attachments === undefined) {
    throw new GatewayError(400, 'image input requires the DSH attachment service, which is not mounted', 'invalid_request_error', 'unsupported_content')
  }
  const url = typeof part.image_url?.url === 'string' ? part.image_url.url : undefined
  if (url === undefined || url.length === 0) {
    throw new GatewayError(400, 'image_url part is missing image_url.url', 'invalid_request_error', 'invalid_image')
  }
  let data
  let mediaType
  if (url.startsWith('data:')) {
    const parsed = parseDataUrl(url)
    if (parsed === undefined) {
      throw new GatewayError(400, 'image_url data URL could not be decoded', 'invalid_request_error', 'invalid_image')
    }
    data = parsed.data
    mediaType = parsed.mediaType
  } else {
    let response
    try {
      response = await fetch(url, signal === undefined ? {} : { signal })
    } catch (cause) {
      throw new GatewayError(400, `could not fetch image_url: ${errorMessage(cause)}`, 'invalid_request_error', 'invalid_image')
    }
    if (!response.ok) {
      throw new GatewayError(400, `could not fetch image_url (HTTP ${response.status})`, 'invalid_request_error', 'invalid_image')
    }
    mediaType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    data = new Uint8Array(await response.arrayBuffer())
  }
  if (!IMAGE_MEDIA_TYPES.has(mediaType)) {
    throw new GatewayError(400, `unsupported image media type "${mediaType}"; expected one of ${[...IMAGE_MEDIA_TYPES].join(', ')}`, 'invalid_request_error', 'invalid_image')
  }
  const ref = await attachments.saveImage({ data, mediaType })
  return { type: 'image', attachment: ref }
}

/**
 * Translate one OpenAI message into zero or more DSH messages.
 *
 * OpenAI's `tool` role becomes a DSH tool-result message on the user role; an
 * assistant turn carrying `tool_calls` becomes tool-call blocks.
 *
 * A `system` (or `developer`) message yields NO message here. DSH models the
 * system prompt as `GenerateOptions.system` — a request-level string that
 * adapters map to the provider's own system slot — not as a member of the
 * `messages` array. Returning one would mean fabricating a `Message` whose
 * `source.kind` has no system value in the message-source union, and the
 * adapter would then have to be trusted to re-split it out of the history.
 * The caller collects these into `options.system` instead; see
 * {@link buildOptions}.
 *
 * (The provider adapter does also tolerate a `system`-role message arriving in
 * the array, so this is not the only implementation that would run — it is the
 * one that matches the request shape DSH actually documents and the one
 * `dsh-agent-loop` itself produces.)
 *
 * @param message - the OpenAI message.
 * @param attachments - optional attachment service for image parts.
 * @returns `{ messages, system }` — the messages this input contributed, plus
 *   any system-prompt text it carried.
 */
async function toDshMessages(message, attachments, signal) {
  const role = message?.role
  if (role === 'system' || role === 'developer') {
    const text = typeof message.content === 'string' ? message.content : flattenTextParts(message.content)
    return { messages: [], system: text }
  }
  if (role === 'tool') {
    const callId = ToolCallId(String(message.tool_call_id ?? ''))
    const text = typeof message.content === 'string' ? message.content : flattenTextParts(message.content)
    return {
      messages: [createToolResultMessage({
        callId,
        content: [{ type: 'text', text: text === '' ? '(no output)' : text }],
        isError: false,
      })],
    }
  }
  if (role === 'assistant') {
    const content = []
    if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
      content.push({ type: 'reasoning', text: message.reasoning_content })
    }
    if (typeof message.content === 'string') {
      if (message.content.length > 0) content.push({ type: 'text', text: message.content })
    } else if (Array.isArray(message.content)) {
      content.push(...await partsToBlocks(message.content, attachments, signal))
    }
    for (const call of message.tool_calls ?? []) {
      const fn = call?.function ?? {}
      content.push({
        type: 'tool-call',
        id: ToolCallId(String(call?.id ?? '')),
        name: String(fn.name ?? ''),
        arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      })
    }
    if (content.length === 0) content.push({ type: 'text', text: '' })
    return {
      messages: [createMessage({
        role: 'assistant',
        content,
        source: { kind: 'model', provider: 'dsh-one-gateway', model: String(message.model ?? 'unknown') },
      })],
    }
  }
  // Default: user.
  const content = []
  if (typeof message.content === 'string') {
    if (message.content.length > 0) content.push({ type: 'text', text: message.content })
  } else if (Array.isArray(message.content)) {
    content.push(...await partsToBlocks(message.content, attachments, signal))
  }
  if (content.length === 0) content.push({ type: 'text', text: '' })
  return { messages: [createUserMessage({ content, source: { kind: 'user' } })] }
}

/** Flatten OpenAI text parts to a plain string. */
function flattenTextParts(parts) {
  if (!Array.isArray(parts)) return ''
  return parts
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

/** Translate an ordered OpenAI content-part list into DSH content blocks. */
async function partsToBlocks(parts, attachments, signal) {
  const blocks = []
  for (const part of parts) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      if (part.text.length > 0) blocks.push({ type: 'text', text: part.text })
      continue
    }
    if (part?.type === 'image_url') {
      blocks.push(await imageBlockFromPart(part, attachments, signal))
      continue
    }
  }
  return blocks
}

/** Translate OpenAI tool declarations into DSH tool schemas. */
function toToolSchemas(tools) {
  if (!Array.isArray(tools)) return undefined
  const schemas = []
  for (const tool of tools) {
    const fn = tool?.function ?? tool
    if (typeof fn?.name !== 'string' || fn.name.length === 0) continue
    schemas.push({
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters ?? { type: 'object', properties: {} },
    })
  }
  return schemas.length > 0 ? schemas : undefined
}

/** Normalize the OpenAI `stop` field, which may be a string or a list. */
function toStopSequences(stop) {
  if (typeof stop === 'string') return stop.length > 0 ? [stop] : undefined
  if (Array.isArray(stop) && stop.every((entry) => typeof entry === 'string')) {
    return stop.length > 0 ? stop : undefined
  }
  return undefined
}

/** Map a DSH finish reason to the OpenAI vocabulary. */
function toOpenAiFinishReason(reason) {
  switch (reason?.kind) {
    case 'tool-calls':
      return 'tool_calls'
    case 'max-tokens':
      return 'length'
    default:
      return 'stop'
  }
}

/** Map DSH token usage to the OpenAI usage object. */
function toOpenAiUsage(usage, model) {
  if (usage === undefined) return undefined
  const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  const completion = usage.outputTokens ?? 0
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: usage.totalTokens ?? prompt + completion,
    ...(usage.cacheReadTokens === undefined
      ? {}
      : { prompt_tokens_details: { cached_tokens: usage.cacheReadTokens } }),
    ...(usage.reasoningTokens === undefined
      ? {}
      : { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }),
    model,
  }
}

/** Build the OpenAI error payload for a DSH failure chunk. */
function chunkFailure(error) {
  const failure = error?.failure ?? {}
  return {
    message: failure.message ?? 'the provider stream failed',
    type: 'upstream_error',
    code: failure.code ?? 'UPSTREAM_ERROR',
    status: statusForFailure(failure),
    // Carried on the object so the caller can set a `Retry-After` header. The
    // SSE writer strips it before serializing, because an error envelope is not
    // where an OpenAI client looks for a retry hint.
    ...(Number.isFinite(failure.providerRetryAfterMs) && failure.providerRetryAfterMs > 0
      ? { providerRetryAfterMs: failure.providerRetryAfterMs }
      : {}),
  }
}

/**
 * Chunk types that mean the caller has already been shown something.
 *
 * Once one of these has been forwarded, switching members would replay content
 * the client already has — a duplicated `block-start`, or a second answer
 * appended to the first — so the attempt is committed and a later failure is
 * final.
 *
 * `usage` is deliberately absent: it carries no model output, so a stream that
 * fails after emitting only usage has still shown the caller nothing and may
 * safely fail over.
 */
const COMMITTING_CHUNK_TYPES = new Set([
  'block-start',
  'block-end',
  'text-delta',
  'reasoning-delta',
  'tool-call-delta',
])

/**
 * Read the terminal failure out of a stream chunk, if it carries one.
 *
 * This exists because `ctx.llm.stream()` does not throw on a provider failure:
 * `dsh-llm` catches adapter dispatch and iteration errors at its own boundary
 * and converts each into a terminal `finish` chunk whose `reason.kind` is
 * `'error'` (or `'aborted'`). A failover loop that only watched for `done`
 * would treat that chunk as a successful result and hand the error straight to
 * the caller, never trying the next candidate.
 *
 * `aborted` is reported separately rather than as a failure: it means the
 * *caller* cancelled, so failing over would resurrect work that was just
 * cancelled and would answer a request nobody is waiting for.
 *
 * @param chunk - one chunk from `ctx.llm.stream()`.
 * @returns `'aborted'`, a failure object, or undefined for a non-terminal chunk.
 */
function terminalOutcome(chunk) {
  if (chunk?.type !== 'finish') return undefined
  const reason = chunk.reason
  if (reason?.kind === 'aborted') return 'aborted'
  if (reason?.kind !== 'error') return undefined
  return {
    message: reason.failure?.message,
    code: reason.failure?.code,
    // The provider's own HTTP status, when it reported one. More precise than
    // the code's family: `AUTH` covers 401 and 403 alike.
    status: reason.failure?.status,
    // The upstream's own backoff hint, when it sent one. Carried through the
    // failover loop so a fully-failed group still tells the caller (and
    // `dsh-llm-retry`) how long the provider asked for.
    providerRetryAfterMs: reason.failure?.providerRetryAfterMs,
  }
}

/**
 * Mount the gateway.
 * @param ctx - Cordis context carrying the `llm` and `webServer` services.
 * @param config - optional plugin configuration.
 */
export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config)
  const base = resolved.path
  const completionsPath = `${base}/chat/completions`
  const modelsPath = `${base}/models`
  const responsesPath = `${base}/responses`
  const keysFile = resolved.keysFile ?? defaultKeysFile()
  const groupsFile = resolved.groupsFile ?? defaultGroupsFile()

  /** Keys minted from the settings page. */
  const keyStore = new GatewayKeyStore({ file: keysFile, logger: ctx.logger })

  /**
   * Named model groups, managed from the settings page.
   *
   * A group is an ordered candidate list; a request naming the group takes the
   * first candidate that answers. Groups are read on every request that might
   * name one, so the store keeps its document cached after the first read.
   */
  const groupStore = new GatewayGroupStore({ file: groupsFile, logger: ctx.logger })

  /**
   * Make `name` serve every model that claimed it.
   *
   * A name addresses exactly one thing, so when several models want it the name
   * becomes a GROUP holding all of them and the group's failover serves it. That
   * is the only outcome: never "the last writer wins" (which would silently
   * steal a working name) and never "the second model is dropped" (which is what
   * a failed promotion used to look like — the alias was saved, no group was
   * touched, and nothing the user asked for had actually happened).
   *
   * Idempotent, and safe against a concurrent create: if the group appears
   * between the read and the write, the write is retried as a merge.
   *
   * @param name - the folded name being claimed.
   * @param targets - every model that must end up in the group, in order.
   * @param options - `{ auto }` marks a group the automatic pass built.
   * @returns `{ ok: true, group, merged }` or `{ ok: false, error }`.
   */
  const claimName = async (name, targets, options = {}) => {
    const wanted = [...new Set(targets.filter((id) => typeof id === 'string' && id !== ''))]
    const existing = await groupStore.get(name)
    if (existing !== undefined) {
      const models = [...new Set([...(existing.models ?? []), ...wanted])]
      const grew = models.length !== (existing.models ?? []).length
      if (!grew) return { ok: true, group: existing, merged: false }
      const updated = await groupStore.update(existing.id, { models })
      if (!updated.ok) return { ok: false, error: updated.error }
      return { ok: true, group: await groupStore.get(name), merged: true }
    }
    const created = await groupStore.create(name, wanted, { auto: options.auto === true })
    if (created.ok) return { ok: true, group: created.group, merged: true }
    // Lost a race, or the name turned into a group underneath us: merge instead.
    const raced = await groupStore.get(name)
    if (raced === undefined) return { ok: false, error: created.error }
    const models = [...new Set([...(raced.models ?? []), ...wanted])]
    const merged = await groupStore.update(raced.id, { models })
    if (!merged.ok) return { ok: false, error: merged.error }
    return { ok: true, group: await groupStore.get(name), merged: true }
  }

  /**
   * Canonical model ids the user stopped.
   *
   * Stored in the same overrides document as any future per-model preference,
   * as `{ "<modelId>": { disabled: true } }`. A model is stopped by id, not by
   * name, because the request log and every external client address it by id —
   * a name-only switch could never cover that.
   */
  const modelStops = new Map()

  /** Read the persisted model-level switches. Never throws: absent is empty. */
  const loadModelStops = async () => {
    try {
      const parsed = JSON.parse(await readFile(resolved.overridesFile ?? dshHomePath('one-gateway-overrides.json'), 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      modelStops.clear()
      for (const [id, value] of Object.entries(parsed)) {
        if (value?.disabled === true) modelStops.set(id, true)
      }
    } catch {
      // No file yet, or unreadable: an empty set is the safe reading.
    }
  }

  /** Persist the model-level switches atomically. */
  const saveModelStops = async () => {
    const target = resolved.overridesFile ?? dshHomePath('one-gateway-overrides.json')
    try {
      await mkdir(dirname(target), { recursive: true })
      const document = Object.fromEntries([...modelStops.keys()].map((id) => [id, { disabled: true }]))
      const temp = target + '.' + process.pid + '.tmp'
      await writeFile(temp, JSON.stringify(document, null, 2) + '\n', 'utf8')
      await rename(temp, target)
    } catch (error) {
      ctx.logger.warn('dsh-one-gateway: could not save model switches', error)
    }
  }
  void loadModelStops()

  /**
   * Whether one canonical model id is stopped.
   *
   * Accepts any spelling the wire uses — `provider_model`, `provider/model`,
   * or the bare id — because a stop that only matched one spelling is exactly
   * how a "stopped" model kept being served.
   *
   * @param id - a model id in any accepted spelling.
   */
  const isModelStopped = (id) => {
    if (typeof id !== 'string' || id === '') return false
    if (modelStops.has(id)) return true
    const slash = id.indexOf('/')
    if (slash > 0 && modelStops.has(id.slice(0, slash) + '_' + id.slice(slash + 1))) return true
    return false
  }

  /**
   * Whether a requested name is live.
   *
   * A bare alias answers to its own switch. Everything else — a canonical id, a
   * slash form, a group member — has no switch of its own, because a model is a
   * target rather than an actor: it is usable exactly when some enabled name
   * reaches it.
   */
  const isRequestedModelDisabled = async (raw) => {
    const row = (await aliasStore.all()).find((entry) => entry.alias === foldName(raw))
    return row !== undefined && row.enabled === false
  }

  /** Friendly public names for concrete models; pure routing preference. */
  const aliasStore = new AliasStore({ file: resolved.aliasesFile ?? defaultAliasesFile(), logger: ctx.logger })

  /**
   * Carry a model-level stop over to the names that point at it, once.
   *
   * The retired design stored the switch on the model and had aliases inherit
   * it. Now the alias owns the switch, so without this a stopped model would
   * silently become reachable again through every alias pointing at it — the
   * exact opposite of what was asked for. Each alias whose target is stopped is
   * written as stopped itself, then the legacy file is set aside so it can never
   * be mistaken for live configuration.
   */
  const migrateLegacyOverrides = async () => {
    const legacyFile = dshHomePath('one-gateway-overrides.json')
    let legacy
    try {
      legacy = JSON.parse(await readFile(legacyFile, 'utf8'))
    } catch {
      return
    }
    if (legacy === null || typeof legacy !== 'object' || Array.isArray(legacy)) return
    const stopped = new Set(
      Object.entries(legacy).filter(([, value]) => value?.disabled === true).map(([key]) => key),
    )
    let carried = 0
    for (const row of await aliasStore.all()) {
      if (!stopped.has(row.target) && !stopped.has(row.alias)) continue
      if (row.enabled === false) continue
      const result = await aliasStore.setEnabled(row.alias, false)
      if (result.ok) carried += 1
    }
    // Retired either way: an all-clear legacy file is equally stale.
    await rename(legacyFile, legacyFile + '.migrated').catch(() => {})
    if (carried > 0) {
      ctx.logger.info(`dsh-one-gateway: carried ${carried} stopped alias(es) over from the retired model-level switch`)
    }
  }

  /**
   * Session stickiness: one conversation pins to the group leg that first
   * answered it, so the upstream prompt cache keeps hitting. In memory only —
   * a restart re-pins, which is correct because the pin is a cache locality
   * hint, not a routing rule. Keys come from affinity headers or a fingerprint
   * of the conversation prefix.
   */
  const stickyPins = new Map()
  const STICKY_MAX = 10000
  const stickyKeyOf = (req, body) => {
    for (const name of ['x-session-affinity', 'x-session-id', 'x-client-request-id', 'session_id']) {
      const raw = req?.headers?.[name]
      const value = Array.isArray(raw) ? raw[0] : raw
      if (typeof value === 'string' && value.trim() !== '') return 'h:' + value.trim()
    }
    try {
      const messages = Array.isArray(body?.messages) ? body.messages : []
      const firstUser = messages.find((message) => message?.role === 'user')
      const content = firstUser?.content
      const textValue = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter((part) => typeof part?.text === 'string').map((part) => part.text).join('\n')
          : ''
      const seed = (typeof body?.system === 'string' ? body.system : '') + '\u0000' + textValue
      if (seed.trim() === '') return undefined
      return 'b:' + createHash('sha256').update(seed).digest('base64url').slice(0, 22)
    } catch {
      return undefined
    }
  }
  const pinSticky = (key, groupName, leg) => {
    if (key === undefined) return
    if (stickyPins.size >= STICKY_MAX) stickyPins.clear()
    stickyPins.set(groupName + '\u0000' + key, leg)
  }

  /**
   * Fold legacy shadow aliases into the groups that own their names.
   *
   * Before names were case-insensitive, the same spelling could be stored twice:
   * once as an alias and once as a group. The group is the real owner — it is
   * what the name resolves to and what `/v1/models` advertises — so the alias is
   * a shadow. Leaving it in place makes one name render differently on every
   * row that happens to touch it, which is exactly the "some rows have no
   * buttons, some have no alias" confusion.
   *
   * Runs once at startup and is idempotent: after the repair no name is both.
   */
  const repairShadowAliases = async () => {
    const groups = await groupStore.all()
    // A dismissal that names a group which still exists is contradictory: the
    // group is on screen, so the mark is not honouring any deletion. Leaving it
    // makes the automatic pass skip a visible group forever, which is why a
    // model that should join never does.
    const groupNames = new Set(groups.map((group) => group.name))
    for (const name of groupNames) await groupStore.undismiss(name)
    const byName = new Map(groups.map((group) => [group.name, group]))
    const aliases = await aliasStore.all()
    for (const entry of aliases) {
      const group = byName.get(foldName(entry.alias))
      if (group === undefined) continue
      // The group already answers to this name. Add the model the alias pointed
      // at, so retiring the alias never drops a model out of reach.
      const members = group.models ?? []
      if (!members.includes(entry.target)) {
        const claimed = await claimName(group.name, [entry.target])
        if (!claimed.ok) {
          ctx.logger.warn(`dsh-one-gateway: could not fold shadow alias ${JSON.stringify(entry.alias)} into its group: ${claimed.error}`)
          continue
        }
      }
      await aliasStore.remove(entry.alias)
      ctx.logger.info(`dsh-one-gateway: folded shadow alias ${JSON.stringify(entry.alias)} into group ${JSON.stringify(group.name)}`)
    }
  }

  /** Short-lived model catalog shared by both routes. */
  let catalog = { readAt: 0, models: [] }

  /**
   * Short-lived per-group capability answers, keyed by group name.
   *
   * `resolveModel` is called once per group for every model-catalog build, and
   * each call fans out to `resolveModelInfo` for every member. Caching by name
   * keeps that from becoming a provider round trip per member per catalog
   * build. Entries are dropped whenever the group set changes, so an edit on
   * the settings page is visible immediately.
   */
  const capabilityCache = new Map()

  /**
   * Short-lived per-member effort lists, keyed by `provider\0model`.
   *
   * Read on the group dispatch path to check whether a caller's
   * `reasoning_effort` is one the member accepts, which would otherwise be a
   * provider round trip on every request that carries one.
   */
  const memberEffortCache = new Map()

  /**
   * Rotation positions for `round-robin` groups, keyed by group name.
   *
   * In memory only, and deliberately never persisted: the position belongs to
   * the live process, and writing it into the group document would turn every
   * request into a disk write (the store's `persist` is a full atomic
   * replace). A restart simply starts the rotation from the top again.
   *
   * Cleared alongside the capability caches whenever the group set changes:
   * resuming a rotation over a list that no longer exists means nothing.
   */
  const groupCursors = new Map()

  /**
   * Per-candidate call statistics, in memory only.
   *
   * Same discipline as {@link groupCursors} just above, and for the same
   * reason: a statistics update must never become a disk write, and must never
   * be able to fail a request. It is observability, not configuration —
   * nothing here may ever influence routing. See `lib/stats.js`.
   */
  const stats = new GroupStats()

  /**
   * SQLite request history: rows kept 30 days, daily aggregates kept forever.
   * Totals and the contribution wall read the aggregates, so history never
   * expires with the rows.
   */
  const requestStore = new RequestStore({
    file: (resolved.statsFile ?? dshHomePath('model-hub-stats.json')).replace(/\.json$/, '') + '.db',
    logger: ctx.logger,
  })
  ctx.effect(() => () => requestStore.close())

  /**
   * Re-test parked candidates every {@link QUOTA_PROBE_INTERVAL_MS}.
   *
   * `unref` so the timer alone never keeps the process alive: probing is
   * background upkeep, not a reason for the host to stay up. The first run is
   * delayed by a full interval so a restart does not immediately bill one probe
   * per parked candidate.
   */
  ctx.effect(() => {
    const timer = setInterval(() => { void probeExpiredOnce() }, QUOTA_PROBE_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  })
  const recordRequest = (row) => requestStore.record(row)

  /**
   * Persistent day-bucket statistics (0.5.0). Loaded asynchronously; recording
   * before the load settles is safe — the buckets merge in memory and the
   * first flush lands after load because flush awaits the load promise.
   * Never constructed when `statsPersist` is off: zero I/O, zero timers.
   */
  const statsStore = resolved.statsPersist
    ? new StatsStore({ file: resolved.statsFile, logger: ctx.logger })
    : undefined
  if (statsStore !== undefined) {
    ctx.effect(() => () => { void statsStore.dispose() })
  }

  // One repair pass over data written before names were case-insensitive.
  // Fire-and-forget: it only touches the JSON stores, and every reader tolerates
  // a shadow alias for the few milliseconds before it completes.
  void repairShadowAliases().catch((error) => {
    ctx.logger.warn('dsh-one-gateway: shadow-alias repair failed')
    ctx.logger.warn(error)
  })

  // One-time carry-over from the retired model-level stop switch.
  void migrateLegacyOverrides().catch((error) => {
    ctx.logger.warn('dsh-one-gateway: legacy switch migration failed')
    ctx.logger.warn(error)
  })

  /**
   * Order one group's candidates for this request.
   *
   * The single place a strategy is applied, so the `/v1` route and DSH's own
   * adapter cannot drift apart on scheduling.
   * @param group - a stored group record.
   * @returns the candidates in the order they should be tried.
   */
  /**
   * Whether a failure means "this account is out of credit right now".
   *
   * Both the provider-neutral code and the HTTP status are checked: adapters
   * normalise an insufficient-balance answer to `QUOTA_EXCEEDED`, while a
   * provider that only reports the raw status leaves `402` (and sometimes
   * `429`) as the only signal.
   */
  const isQuotaFailure = (failure) => {
    if (failure === undefined || failure === null) return false
    const code = typeof failure.code === 'string' ? failure.code.toUpperCase() : ''
    if (code === 'QUOTA_EXCEEDED' || code === 'QUOTA' || code === 'INSUFFICIENT_QUOTA') return true
    if (Number(failure.status) === 402) return true
    const message = typeof failure.message === 'string' ? failure.message : ''
    return /insufficient[s_-]+(?:quota|balance|credits?)|quota[s_-]+(?:exceeded|exhausted)|out[s_-]+of[s_-]+credits?|积分|余额不足/i.test(message)
  }

  const scheduleGroup = (group, stickyKey) => {
    /**
     * A member may be stored as `provider_model` or as the legacy
     * `provider/model`, while the switch is recorded under whichever id the
     * settings page toggled. Matching through the spelling-tolerant check is
     * what makes "stop scheduling" on a candidate actually take effect here.
     *
     * The member is NOT removed from the group: it stays listed and editable,
     * it just stops being a candidate for this request.
     */
    const stoppedMembers = new Set(group.stopped ?? [])
    // A parked candidate is out of credit, not broken: asking it again would
    // spend the caller's latency to collect the same refusal. It returns to the
    // pool the moment a probe succeeds.
    const expiredMembers = new Set(group.expired ?? [])
    // A model stopped on the models tab is out of EVERY pool, not just the one
    // whose dialog set the switch: the switch names the model, so its reach is
    // the model.
    const available = (group.models ?? []).filter(
      (model) => !stoppedMembers.has(model) && !expiredMembers.has(model) && !isModelStopped(model),
    )
    const { legs, nextCursor } = orderLegs(group.strategy, available, groupCursors.get(group.name) ?? 0)
    if (group.strategy === 'round-robin') groupCursors.set(group.name, nextCursor)
    // A pinned leg leads, but the rest of the permutation stays behind it:
    // stickiness must never shorten the failover chain.
    if (stickyKey !== undefined) {
      const pinned = stickyPins.get(group.name + '\u0000' + stickyKey)
      const at = pinned === undefined ? -1 : legs.indexOf(pinned)
      if (at > 0) return [...legs.slice(at), ...legs.slice(0, at)]
    }
    return legs
  }

  /**
   * Park one candidate after a quota failure.
   *
   * Idempotent and serialized through the group store's own write queue, so a
   * burst of failing requests cannot interleave read-modify-write cycles. The
   * candidate stays in `models`; only the `expired` mark is added.
   *
   * @param group - the route's group descriptor, or undefined for a direct call.
   * @param leg - the candidate in STORED spelling.
   * @param failure - the normalized failure that triggered this.
   */
  const expireCandidate = async (group, leg, failure) => {
    if (group === undefined || typeof leg !== 'string' || leg === '') return
    try {
      const stored = await groupStore.get(group.name)
      if (stored === undefined) return
      if ((stored.expired ?? []).includes(leg)) return
      // Never park the only candidate: an empty pool would turn a partial
      // outage into a total one, and the caller would rather see the real
      // quota error than "group has no usable candidates".
      const usable = (stored.models ?? []).filter((model) => !(stored.stopped ?? []).includes(model))
      if (usable.length <= 1) return
      const result = await groupStore.update(stored.id, { expired: [...(stored.expired ?? []), leg] })
      if (result.ok) {
        groupCursors.clear()
        catalog = { readAt: 0, models: [] }
        ctx.logger.warn(
          `dsh-one-gateway: group "${stored.name}" member ${JSON.stringify(leg)} parked — ${failure?.code ?? 'quota'}; probing every ${QUOTA_PROBE_INTERVAL_MS / 60000} min`,
        )
      }
    } catch (error) {
      // Parking is a courtesy to the next request, never a reason to fail this one.
      ctx.logger.warn('dsh-one-gateway: could not park an exhausted candidate', error)
    }
  }

  /**
   * Remove a candidate's expiry mark after a successful probe.
   *
   * @param groupName - the group that holds it.
   * @param leg - the candidate in STORED spelling.
   */
  const clearExpired = async (groupName, leg) => {
    try {
      const stored = await groupStore.get(groupName)
      if (stored === undefined) return false
      if (!(stored.expired ?? []).includes(leg)) return false
      const remaining = (stored.expired ?? []).filter((model) => model !== leg)
      const result = await groupStore.update(stored.id, { expired: remaining })
      if (!result.ok) return false
      groupCursors.clear()
      catalog = { readAt: 0, models: [] }
      ctx.logger.info(`dsh-one-gateway: group "${groupName}" member ${JSON.stringify(leg)} answered a probe; back in rotation`)
      return true
    } catch (error) {
      ctx.logger.warn('dsh-one-gateway: could not clear an expiry mark', error)
      return false
    }
  }

  /**
   * Test one parked candidate with the smallest possible request.
   *
   * A quota refusal is returned as a normal answer rather than thrown, so the
   * probe can distinguish "still empty" (keep parked) from "served" (clear the
   * mark). Only a successful completion counts as recovery: a 429 or a network
   * blip says nothing about credit, and clearing on those would put a still-empty
   * candidate back into rotation.
   *
   * @param leg - the candidate in STORED spelling.
   * @returns whether the candidate is serving again.
   */
  const probeCandidate = async (leg) => {
    let bound
    try {
      bound = await resolveLeg(leg, undefined, { allowGroupMember: false })
    } catch {
      return false
    }
    try {
      const options = await pruneUnsupportedEffort(bound, {
        provider: bound.provider,
        model: bound.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
        maxTokens: QUOTA_PROBE_MAX_TOKENS,
        [DISPATCH_DEPTH]: 1,
      }, undefined, false)
      const iterator = ctx.llm.stream(options)[Symbol.asyncIterator]()
      try {
        for (;;) {
          const next = await iterator.next()
          // A stream that runs to completion is the only signal that counts:
          // it means the account was charged and answered. A 429, a timeout or
          // a transport error says nothing about credit, so those keep the
          // candidate parked rather than returning a still-empty account to
          // rotation.
          if (next.done === true) return true
          if (terminalOutcome(next.value) !== undefined) return false
        }
      } finally {
        try { await iterator.return?.() } catch { /* already finished */ }
      }
    } catch {
      return false
    }
  }

  /**
   * Walk every group's parked candidates once.
   *
   * Sequential on purpose: a probe is a real upstream call, and firing a dozen
   * of them at one provider at once is how a probe becomes an outage.
   */
  const probeExpiredOnce = async () => {
    let groups
    try {
      groups = await groupStore.all()
    } catch {
      return
    }
    for (const group of groups) {
      const parked = group.expired ?? []
      if (parked.length === 0) continue
      for (const leg of parked) {
        if (await probeCandidate(leg)) await clearExpired(group.name, leg)
      }
    }
  }

  /**
   * Whether requests must present a key.
   *
   * The store's explicit lock is honoured rather than inferring from the key
   * count, so revoking the last key cannot silently reopen the endpoint.
   */
  const authRequired = async () => resolved.apiKeys.length > 0 || await keyStore.isLocked()

  /** Accept a key that matches either the config list or the persistent store. */
  const authorize = async (presented) => {
    if (matchesStaticKey(presented, resolved.apiKeys)) return true
    return keyStore.verify(presented)
  }

  /** Which key made this call, for the stats ledger (label/masked; never plaintext). */
  const keyIdentityOf = async (req) => {
    const presented = presentedKey(req)
    if (matchesStaticKey(presented, resolved.apiKeys)) return 'config'
    const hit = await keyStore.identify(presented)
    if (hit !== undefined) return hit.label || hit.masked || hit.id
    return 'anonymous'
  }

  /**
   * List provider/models the gateway is willing to expose.
   *
   * Groups are merged in on every call, outside the provider catalog's cache:
   * the provider list is expensive to read and effectively static, while a
   * group can be created or renamed from the settings page at any moment and
   * must be callable immediately afterwards.
   * @param signal - caller cancellation for the provider catalog read.
   */
  const listCatalog = async (signal) => {
    return [...await listProviderModels(signal), ...await listGroupEntries(), ...await listAliasEntries()]
  }

  /** Aliases advertised like models, so clients can discover the friendly names. */
  const listAliasEntries = async () => {
    const rows = await aliasStore.all()
    return rows.map((row) => ({
      id: row.alias,
      rawId: row.target,
      provider: row.target.split('_')[0] || 'alias',
      name: row.alias,
      alias: row.target,
      // The alias owns the switch; a model reached only by stopped names is
      // simply unreachable, which needs no flag on the model.
      ...(row.enabled === false ? { stopped: true } : {}),
    }))
  }

  /** The provider-owned half of the catalog, cached for {@link CATALOG_TTL_MS}. */
  const listProviderModels = async (signal) => {
    if (Date.now() - catalog.readAt < CATALOG_TTL_MS && catalog.models.length > 0) return catalog.models
    const providers = ctx.llm
      .listProviders()
      .map((provider) => provider.id)
      .filter((id) => resolved.providers.length === 0 || resolved.providers.includes(id))
    const models = []
    for (const provider of providers) {
      let entries = []
      try {
        entries = await ctx.llm.listModels(provider)
      } catch (error) {
        // An abort here (the caller went away mid-catalog) means the loop so
        // far is a partial walk: returning would let the `models.length > 0`
        // check below cache a truncated catalog for a full TTL. Bail out
        // without caching instead. A real provider failure keeps `continue` —
        // one dead provider must not take down the whole catalog.
        if (signal?.aborted) return catalog.models
        ctx.logger.warn(`dsh-one-gateway: could not list models for provider "${provider}"`)
        ctx.logger.warn(error)
        continue
      }
      for (const entry of entries) {
        const id = exposedModelId(provider, entry.id)
        models.push({
          /**
           * The provider-side id, which is what a request must ultimately name.
           * Kept separate from {@link id} so routing never has to re-parse the
           * exposed name.
           */
          rawId: entry.id,
          /** Namespaced id the client sees and sends back. */
          id,
          provider,
          name: entry.name ?? entry.id,
          description: entry.description,
          modalities: entry.inputModalities,
          contextWindow: entry.contextWindow,
          /**
           * No scheduling flag: a model is a target, and whether it can be
           * used is a property of the names pointing at it.
           */
        })
      }
    }
    if (models.length > 0) catalog = { readAt: Date.now(), models }
    return catalog.models
  }

  /**
   * Every group, in the shape the catalog and the model listing use.
   *
   * A group is advertised exactly like a model: that is what makes it callable
   * from DSH's own model picker and from any external OpenAI client without
   * either of them knowing groups exist as a concept.
   */
  const listGroupEntries = async () => {
    const groups = await groupStore.all()
    return groups
      .filter((group) => group.enabled)
      .map((group) => ({
        id: group.name,
        rawId: group.name,
        provider: RELAY_PROVIDER_ID,
        name: group.name,
      }))
  }

  /**
   * What a group can actually do: the intersection of its members' abilities.
   *
   * Both facts are computed in one pass because both come from the same
   * `resolveModelInfo` call per member.
   *
   * **Capacity** is the smallest member window, not the largest. A group may
   * fail over to any member and DSH starts compacting at a fraction of this
   * number, so declaring the narrowest member is what keeps "nearly full" true
   * on every branch; a wider one would let a session overrun whichever member
   * actually answers. Undefined when any member's capacity is unknown —
   * guessing is worse than omitting, because DSH treats a missing capacity as
   * "cannot size a compaction" and keeps going, whereas a wrong one silently
   * mis-sizes every compaction until a request overflows.
   *
   * **Efforts** are the intersection, not the union. This is the whole reason
   * the parameter is safe to advertise: DSH validates a caller's effort against
   * this list and then forwards it to whichever member answers, so an effort
   * only some members honour would be accepted here and rejected there — mid
   * request, as UNSUPPORTED_REASONING_EFFORT. A member that declares no
   * reasoning at all, or whose capability cannot be read, collapses the
   * intersection to empty, which is the honest answer: the group cannot promise
   * any choice, so it advertises none.
   *
   * The two facts fail independently on purpose. A member that offers no
   * reasoning choice says nothing about how much context it holds, so it must
   * not cost the group its capacity — that would silently switch auto-compaction
   * off for a long session over an unrelated field.
   *
   * The order follows the first member's declaration, so the display order is
   * stable and reflects a real provider's own ordering rather than ours.
   * @param models - the group's candidate list in exposed spelling.
   * @param signal - caller cancellation for the capability reads.
   * ## The capability path is also a recursion path
   *
   * A composite's members are `dsh-one-gateway_<group>`, so measuring one calls
   * `resolveModelInfo` for this gateway's own route — which DSH answers by
   * invoking the adapter this plugin registered, which walks the INNER group's
   * members and calls back here. A hand-edited file holding a capability cycle
   * therefore recurses without bound, and unlike the other two paths it is
   * triggered by BUILDING THE MODEL CATALOG: merely opening the Models page
   * walks it, with no request and no dispatch involved. Hence the depth guard,
   * which has to be consulted before anything else here.
   *
   * @returns `{ contextWindow, efforts }`; both may be empty/undefined.
   */
  const groupCapabilities = async (models, signal) => {
    const depth = capabilityDepth.getStore() ?? 0
    if (depth > MAX_CAPABILITY_DEPTH) {
      throw new GatewayError(
        500,
        `the model catalog nests more than ${MAX_CAPABILITY_DEPTH} levels deep; this is a capability cycle between groups`,
        'api_error',
        CODE_CAPABILITY_CYCLE,
      )
    }
    let smallest
    let intersection
    let effortless = false
    /**
     * Whether every member's capacity is known.
     *
     * The smallest window is only meaningful once every member has been
     * measured: one unknown member could be narrower than everything seen so
     * far, so the minimum over a partial walk is not the group's capacity.
     */
    let capacityKnown = true
    // Read once: the provider directory cannot change mid-walk in a way that
    // would matter, and this is called per member per catalog build.
    const providers = ctx.llm.listProviders().map((entry) => entry.id)
    for (const candidate of models) {
      const raw = String(candidate ?? '')
      const namespaced = splitExposedModelId(raw, providers)
      const slash = namespaced === undefined ? raw.indexOf('/') : -1
      const provider = namespaced !== undefined
        ? namespaced.provider
        : slash > 0 ? raw.slice(0, slash) : undefined
      const modelId = namespaced !== undefined
        ? namespaced.model
        : slash > 0 ? raw.slice(slash + 1) : raw
      if (provider === undefined || !providers.includes(provider)) {
        // A candidate that names no known provider cannot be measured, so
        // neither fact is knowable for the group.
        return { contextWindow: undefined, efforts: [] }
      }
      let info
      try {
        // A member served by this gateway is another group: recurse one level
        // deeper with the depth visible to the nested walk. Every other member
        // is a real provider model and cannot lead back here.
        info = provider === RELAY_PROVIDER_ID
          ? await capabilityDepth.run(depth + 1, () => ctx.llm.resolveModelInfo(provider, modelId, signal))
          : await ctx.llm.resolveModelInfo(provider, modelId, signal)
      } catch (error) {
        // The guard error must escape. Reporting it as "unknown capability"
        // would hide a cycle behind an ordinary `undefined`, and the walk
        // would then be restarted by the very next catalog build.
        if (error?.code === CODE_CAPABILITY_CYCLE) throw error
        // Nothing at all is known about this member, so neither fact can be
        // stated about the group.
        return { contextWindow: undefined, efforts: [] }
      }
      const window = info?.context?.contextWindow
      if (!Number.isInteger(window) || window <= 0) {
        // Capacity is unknown, but this says nothing about reasoning: keep
        // walking so a declared effort set is still intersected.
        smallest = undefined
        capacityKnown = false
      } else if (capacityKnown && (smallest === undefined || window < smallest)) {
        smallest = window
      }

      const efforts = declaredEfforts(info)
      if (efforts === undefined) {
        // This member accepts no effort parameter at all, which collapses the
        // group's choice. Its capacity remains valid and is still used.
        effortless = true
        continue
      }
      if (!effortless) {
        intersection = intersection === undefined
          ? efforts
          : intersection.filter((effort) => efforts.some((other) => other.id === effort.id))
      }
    }
    return { contextWindow: capacityKnown ? smallest : undefined, efforts: effortless ? [] : intersection ?? [] }
  }

  /**
   * One member's advertised efforts, or undefined when it offers no choice.
   *
   * A member with no `reasoning` block does not accept the parameter at all,
   * which is a different statement from "accepts none of the levels": it must
   * collapse the group's intersection rather than be skipped.
   * @param info - a resolved model info from `llm.resolveModelInfo`.
   */
  const declaredEfforts = (info) => {
    const efforts = info?.reasoning?.efforts
    if (!Array.isArray(efforts) || efforts.length === 0) return undefined
    const usable = efforts.filter((effort) => typeof effort?.id === 'string' && effort.id !== '')
    return usable.length === 0 ? undefined : usable
  }

  /**
   * A group's capabilities, memoized for {@link CATALOG_TTL_MS}.
   *
   * Keyed by name and invalidated whenever the group document changes, so the
   * cache never outlives an edit made on the settings page.
   *
   * Cancellation discipline: DSH aborts in-flight `resolveModelInfo` calls as
   * a matter of course (closing the model picker is enough). A read that was
   * aborted mid-walk may come back "unknown" for members that were never
   * asked, so its result must never enter the cache — a poisoned entry would
   * hide the group's context window and reasoning efforts for a full TTL. The
   * in-flight promise is shared instead of the settled value, so concurrent
   * catalog builds (one `resolveModelInfo` per member, per DSH's
   * `Promise.all`) share one walk instead of multiplying member reads.
   *
   * The key includes the group NAME, not just its members: a composite's
   * member list is `["dsh-one-gateway_B"]` and never changes when B itself
   * is edited, so keying on members alone would keep serving B's stale
   * capabilities. Keying on the name lets an edit to B invalidate every
   * composite that points at it (see the settings handlers).
   */
  const cachedGroupCapabilities = async (models, signal, groupName) => {
    // Nested walks bypass the cache entirely. A capability cycle (A→B→A)
    // re-enters this function while A's own promise is still in flight; if
    // that re-entry hit the shared promise it would await its own ancestor
    // and deadlock instead of reaching the depth guard. Recursion must stay
    // uncached so `capabilityDepth` keeps incrementing and the cycle guard
    // can fire — only top-level reads get dedup and abort gating.
    if ((capabilityDepth.getStore() ?? 0) > 0) return groupCapabilities(models, signal, groupName)
    const key = groupName === undefined ? models.join('\u0000') : `${groupName}\u0000${models.join('\u0000')}`
    const hit = capabilityCache.get(key)
    if (hit !== undefined && Date.now() - hit.readAt < CATALOG_TTL_MS) {
      return hit.promise !== undefined ? hit.promise : hit.value
    }
    const promise = groupCapabilities(models, signal, groupName)
    capabilityCache.set(key, { readAt: Date.now(), promise })
    let value
    try {
      value = await promise
    } catch (error) {
      // A rejected walk (the capability-cycle guard is the only thrower) must
      // not keep its rejected promise in the cache: every reader within the
      // TTL would rethrow without a fresh attempt. Drop the slot; the next
      // read starts over.
      if (capabilityCache.get(key)?.promise === promise) capabilityCache.delete(key)
      throw error
    }
    if (capabilityCache.get(key)?.promise === promise) {
      // This read owned the cache slot. Keep its result only if it ran to
      // completion under a live signal; an aborted owner's result serves the
      // aborted caller alone and the next caller starts a fresh walk.
      if (signal?.aborted) capabilityCache.delete(key)
      else capabilityCache.set(key, { readAt: Date.now(), value })
    }
    return value
  }

  /**
   * Drop a `reasoningEffort` that a group member cannot accept, with a warning.
   *
   * Applies to **group** dispatch only, and that distinction matters. When a
   * caller names a group, the router picks the member — the caller cannot know
   * which one answers, so an effort it could not have checked must not be
   * allowed to fail the request. When a caller names a concrete model instead,
   * it chose both the model and the effort, and a clear rejection is the honest
   * answer; that path is left exactly as it was.
   *
   * The need arises because `/v1` callers pass `reasoning_effort` straight
   * through, and a session can still hold an effort chosen before the group's
   * members changed. DSH rejects such a request outright with
   * UNSUPPORTED_REASONING_EFFORT, turning a stale preference into a hard
   * failure.
   *
   * Dropping rather than rejecting is deliberate: the effort is a preference,
   * and the member's own default is a better answer than refusing to route at
   * all. The warning keeps it from being invisible.
   *
   * A member that declares no reasoning block accepts no effort parameter at
   * all, so the field is dropped for it too. A member whose capabilities cannot
   * be read is left alone: guessing there could strip a parameter that would
   * have worked.
   * @param bound - the resolved member about to be dispatched.
   * @param options - the assembled request, possibly carrying `reasoningEffort`.
   * @param signal - caller cancellation for the capability read.
   * @param isGroup - whether the router chose this member (rather than the caller).
   * @returns the options to dispatch, with the effort removed when unsupported.
   */
  const pruneUnsupportedEffort = async (bound, options, signal, isGroup) => {
    const effort = options.reasoningEffort
    // A caller that named a concrete model chose the effort deliberately;
    // a clear rejection beats silently discarding its instruction.
    if (effort === undefined || !isGroup) return options
    const key = `${bound.provider}\u0000${bound.model}`
    const hit = memberEffortCache.get(key)
    let efforts
    if (hit !== undefined && Date.now() - hit.readAt < CATALOG_TTL_MS) {
      efforts = hit.value
    } else {
      try {
        efforts = declaredEfforts(await ctx.llm.resolveModelInfo(bound.provider, bound.model, signal))
      } catch {
        // Unreadable is not the same as unsupported: leaving the parameter in
        // place risks a rejection, stripping it risks losing a setting the
        // member would have honoured. Keep the caller's request intact and let
        // the member decide.
        return options
      }
      memberEffortCache.set(key, { readAt: Date.now(), value: efforts })
    }
    if (efforts !== undefined && efforts.some((entry) => entry.id === effort)) return options
    ctx.logger.warn(`dsh-one-gateway: member ${JSON.stringify(bound.exposed)} does not accept reasoning effort ${JSON.stringify(effort)}; dropping it`)
    const { reasoningEffort: _dropped, ...rest } = options
    return rest
  }

  /**
   * Resolve one group candidate into a concrete provider/model pair.
   *
   * A candidate is written in the gateway's own exposed spelling, which is
   * exactly what `/v1/models` advertises, so this is the same resolution any
   * explicit model id gets — a group member cannot drift from its own name.
   *
   * ## What may contain a group, and how
   *
   * A candidate that names this gateway's own route is normally REFUSED: the
   * gateway registers itself as a provider so DSH's picker can offer groups, so
   * its route id is a legal-looking prefix, and a group naming one of its own
   * members would resolve straight back into itself and recurse without bound.
   *
   * A `composite` is the one exception, and only through the PREFIXED spelling.
   * `allowGroupMember` lets `dsh-one-gateway_<inner>` through as an ordinary
   * provider/model pair, which `ctx.llm.stream` then hands back to this
   * gateway's own adapter — so `streamGroup` runs the inner group with ITS
   * strategy and retry budget. A BARE inner name is still refused even for a
   * composite: resolving it here would take the group branch, return the inner
   * group's first leg, and silently discard the rest of its chain and all of
   * its scheduling.
   *
   * @param candidate - one entry from a group's candidate list.
   * @param signal - caller cancellation for the catalog read.
   * @param options - `{ depth, allowGroupMember }`. `depth` counts resolution
   *   nesting for the cycle guard; `allowGroupMember` is true only when the
   *   caller is a composite.
   */
  const resolveLeg = async (candidate, signal, options = {}) => {
    const raw = String(candidate ?? '')
    const depth = options.depth ?? 0
    const allowGroupMember = options.allowGroupMember === true
    /**
     * The resolution-path cycle guard.
     *
     * This is the path a plain group-name cycle takes, and it is entirely
     * synchronous and pre-dispatch: `ctx.llm.stream` is never reached, so no
     * request options exist to carry a counter on. The depth therefore travels
     * as an ordinary argument. Without this the cycle recurses until the
     * process runs out of heap — the settings page can build one in two clicks.
     */
    if (depth > MAX_RESOLUTION_DEPTH) {
      throw new GatewayError(
        500,
        `group member ${JSON.stringify(raw)} nests more than ${MAX_RESOLUTION_DEPTH} levels deep; this is a cycle or an accidentally nested group`,
        'api_error',
        CODE_CYCLE,
      )
    }
    const knownProviders = ctx.llm.listProviders().map((entry) => entry.id)

    /** Refuse a candidate that names this gateway's own group route. */
    const refuseSelfReference = () => {
      throw new GatewayError(
        500,
        `group member ${JSON.stringify(raw)} points back at this gateway; only a composite group may contain a group, and only as ${MEMBER_PREFIX}<name>`,
        'api_error',
        'group_self_reference',
      )
    }

    const namespaced = splitExposedModelId(raw, knownProviders)
    if (namespaced !== undefined) {
      // The model-level switch outranks the name-level one: a stopped model is
      // refused here no matter which spelling reached it, which is what makes
      // "stop scheduling" mean the model rather than one of its names.
      if (isModelStopped(raw)) {
        throw new GatewayError(503, `model ${JSON.stringify(raw)} is stopped for scheduling`, 'invalid_request_error', 'model_disabled')
      }
      if (await isRequestedModelDisabled(raw)) {
        throw new GatewayError(503, `model ${JSON.stringify(raw)} is stopped for scheduling`, 'invalid_request_error', 'model_disabled')
      }
      if (namespaced.provider === RELAY_PROVIDER_ID) {
        if (!allowGroupMember) refuseSelfReference()
        // Handed through as a concrete pair on purpose: this is what makes the
        // inner group reachable through DSH's own dispatch and therefore run
        // its own scheduling, instead of being flattened here.
        return { ...namespaced, exposed: raw }
      }
      return { ...namespaced, exposed: raw }
    }

    const slash = raw.indexOf('/')
    if (slash > 0) {
      const provider = raw.slice(0, slash)
      const model = raw.slice(slash + 1)
      if (model.length > 0) {
        if (provider === RELAY_PROVIDER_ID) refuseSelfReference()
        if (knownProviders.includes(provider)) {
          return { provider, model, exposed: exposedModelId(provider, model) }
        }
      }
    }

    // A bare id: defer to the ordinary resolver, so an unnamespaced candidate
    // behaves exactly like the same name passed as the request's `model`.
    const resolvedLeg = await resolveRoute(raw, signal, depth + 1)
    if (resolvedLeg.group !== undefined) {
      // A bare name that IS a group. Refused for every kind: taking it would
      // return the inner group's first leg only, dropping its remaining
      // candidates and its scheduling. A composite must spell its members with
      // the prefix, which is validated on save and re-checked here for a
      // hand-edited file.
      throw new GatewayError(
        500,
        `group member ${JSON.stringify(raw)} is a group; write it as ${MEMBER_PREFIX}${JSON.stringify(raw)} so the inner group keeps its own scheduling`,
        'api_error',
        'group_self_reference',
      )
    }
    return resolvedLeg
  }

  /**
   * Resolve the provider route for a requested model id.
   *
   * Accepted spellings, in precedence order:
   *  0. a model-group name — expanded into its ordered candidate list.
   *  1. `<provider>_<model>` — the canonical exposed form, and the only one
   *     that is unambiguous when two providers serve the same model id.
   *  2. `<provider>/<model>` — the legacy spelling, still accepted.
   *  3. a bare `<model>` — resolved through `defaultProvider`, then a unique
   *     catalog match, then the sole registered provider.
   *
   * A bare id that several providers serve is refused rather than guessed: the
   * whole point of namespacing is that the caller says which one it meant.
   *
   * Group names are checked first and can never collide with the spellings
   * below: a group name may not contain an underscore (that is the provider
   * separator) and may not contain a slash.
   * @param requested - the `model` field from the request body.
   * @param signal - caller cancellation for the catalog read.
   * @param depth - resolution nesting, for the cycle guard. A caller outside a
   *   group omits it; {@BT}resolveLeg{@BT} increments it per level.
   * @returns the resolved provider and provider-side model id. A group request
   *   additionally carries `group`, holding the ordered candidate list.
   */
  const resolveRoute = async (requested, signal, depth = 0, stickyKey) => {
    const raw = String(requested ?? '')
    if (raw === '') throw new GatewayError(400, 'you must provide a model parameter', 'invalid_request_error', 'missing_model')

    // 0. A model group: expand to its ordered candidates and resolve the head.
    //
    // The head is resolved here purely so callers that only want "a provider
    // and a model" (the catalog, the echo, the usage record) keep working
    // unchanged. The full candidate list rides along in `group` for the
    // failover loop, which is the only place that needs it.
    const group = await groupStore.get(raw)
    /**
     * A DISABLED group refuses by name instead of falling through.
     *
     * Falling through was a real trap: a group named `deepseek-v4.1-flash`
     * whose members are all `<provider>_deepseek-v4.1-flash` shares its name
     * with a bare model id those same providers serve. Disabling the group made
     * the name skip this branch and hit the ambiguity check, so the caller was
     * told "use a namespaced id" — about a name they had deliberately turned
     * off. Naming the real reason is the only useful answer.
     */
    if (group !== undefined && !group.enabled) {
      throw new GatewayError(
        503,
        `the group "${raw}" is turned off; enable it on the gateway page, or call a member such as ${(group.models ?? [])[0] ?? '<provider>_' + raw} directly`,
        'invalid_request_error',
        'group_disabled',
      )
    }
    if (group !== undefined && group.enabled) {
      /**
       * Whether this group is allowed to contain other groups.
       *
       * Only a composite is, and the distinction is what keeps every existing
       * group behaving exactly as it did: a `model` group still refuses a
       * candidate that names another group, so nothing that worked before can
       * start recursing because of this feature.
       */
      const allowGroupMember = normalizeKind(group.kind) === 'composite'
      const legs = scheduleGroup(group, stickyKey).filter((model) => model !== raw)
      if (legs.length === 0) {
        throw new GatewayError(500, `group "${raw}" has no usable candidates`, 'api_error', 'group_empty')
      }
      // The head is resolved here purely so callers that only want "a provider
      // and a model" (the catalog, the echo, the usage record) keep working.
      //
      // It is resolved through a loop rather than by taking `legs[0]` because
      // the failover loop tolerates a candidate that cannot be resolved, and
      // resolving only the first one here would not: its rejection would
      // escape and fail the whole request even when the group's other
      // candidates are perfectly healthy. Under a rotating strategy the dead
      // candidate leads a different request each time, so the symptom would be
      // a request that fails at random.
      let head
      let headError
      /** The first recursion-guard failure, kept so it can outrank a generic empty group. */
      let headGuardError
      /** The stored spelling of whichever candidate resolved, for the scoreboard. */
      let headCandidate
      for (const candidate of legs) {
        try {
          head = await resolveLeg(candidate, signal, { depth, allowGroupMember })
          headCandidate = candidate
          break
        } catch (error) {
          // A guard failure is kept aside rather than discarded. It still must
          // not abort the walk — the group's other candidates may be perfectly
          // healthy, and failing them because one entry is cyclic would be a
          // regression — but if NOTHING resolves, the guard reason is the one
          // worth reporting, not a generic "no usable candidates".
          if (isGuardError(error)) headGuardError = error
          headError = error
          ctx.logger.warn(`dsh-one-gateway: group "${raw}" member ${JSON.stringify(candidate)} did not resolve`)
        }
      }
      if (head === undefined) {
        // This loop is itself a real attempt path. When no member resolves the
        // request dies here and never reaches the failover loop, so the request
        // and the per-member failures have to be recorded at this point —
        // otherwise the group would serve a failed request that the scoreboard
        // never saw. A member that cannot be resolved is a configuration
        // problem, so each one is excused rather than blamed.
        stats.request(raw)
        for (const candidate of legs) stats.unresolved(raw, candidate)
        stats.allFailed(raw)
        throw headGuardError ?? headError ?? new GatewayError(500, `group "${raw}" has no usable candidates`, 'api_error', 'group_empty')
      }
      return {
        ...head,
        exposed: raw,
        // `legs` carries the STORED spelling, while `head.exposed` is the
        // canonical one the two can differ on (`acme/glm-5.2` resolves to
        // `acme_glm-5.2`). The failover loop walks `legs`, so statistics
        // must be keyed by that same spelling or the settings page — which
        // looks candidates up from the stored list — would find nothing.
        group: {
          id: group.id,
          name: group.name,
          kind: normalizeKind(group.kind),
          legs,
          candidate: headCandidate,
          retry429: normalizeRetry429(group.retry429),
        },
      }
    }

    // 0.5 A model alias: rewrite to the canonical target and resolve that.
    // Aliases cannot contain an underscore, so they never collide with the
    // canonical or group namespaces.
    const aliasTarget = await aliasStore.resolve(raw)
    if (aliasTarget !== undefined && depth < MAX_RESOLUTION_DEPTH) {
      // A stopped alias is refused here, by the name the caller used, so the
      // error names the thing that actually has a switch.
      if (!(await aliasStore.isEnabled(raw))) {
        throw new GatewayError(503, `model ${JSON.stringify(raw)} is stopped for scheduling`, 'invalid_request_error', 'model_disabled')
      }
      const routed = await resolveRoute(aliasTarget, signal, depth + 1, stickyKey)
      return { ...routed, exposed: raw, alias: aliasTarget }
    }

    const knownProviders = ctx.llm.listProviders().map((entry) => entry.id)

    // 1. Canonical `<provider>_<model>`.
    if (isModelStopped(raw)) {
      throw new GatewayError(503, `model ${JSON.stringify(raw)} is stopped for scheduling`, 'invalid_request_error', 'model_disabled')
    }
    if (await isRequestedModelDisabled(raw)) {
      throw new GatewayError(503, `model ${JSON.stringify(raw)} is stopped for scheduling`, 'invalid_request_error', 'model_disabled')
    }

    const namespaced = splitExposedModelId(raw, knownProviders)
    if (namespaced !== undefined) return { ...namespaced, exposed: raw }

    // 2. Legacy `<provider>/<model>`.
    const slash = raw.indexOf('/')
    if (slash > 0) {
      const provider = raw.slice(0, slash)
      const model = raw.slice(slash + 1)
      if (knownProviders.includes(provider) && model.length > 0) {
        return { provider, model, exposed: exposedModelId(provider, model) }
      }
    }

    // 3. A bare model id.
    const models = await listCatalog(signal)
    if (resolved.defaultProvider !== undefined) {
      const hit = models.find((entry) => entry.provider === resolved.defaultProvider && entry.rawId === raw)
      if (hit !== undefined) return { provider: hit.provider, model: hit.rawId, exposed: hit.id }
      // An unlisted id is still legitimate: the catalog is advisory.
      if (resolved.providers.length === 0 || resolved.providers.includes(resolved.defaultProvider)) {
        return { provider: resolved.defaultProvider, model: raw, exposed: exposedModelId(resolved.defaultProvider, raw) }
      }
    }
    const matches = models.filter((entry) => entry.rawId === raw)
    if (matches.length === 1) return { provider: matches[0].provider, model: matches[0].rawId, exposed: matches[0].id }
    if (matches.length > 1) {
      const options = matches.map((entry) => entry.id).join(', ')
      throw new GatewayError(
        400,
        `model "${raw}" is served by several providers; use a namespaced id such as ${options}`,
        'invalid_request_error',
        'ambiguous_model',
      )
    }
    if (knownProviders.length === 1) {
      return { provider: knownProviders[0], model: raw, exposed: exposedModelId(knownProviders[0], raw) }
    }
    throw new GatewayError(404, `the model \`${raw}\` does not exist or you do not have access to it`, 'invalid_request_error', 'model_not_found')
  }

  /** Build the DSH generation request from an OpenAI chat-completions body. */
  const buildOptions = async (body, signal, stickyKey) => {
    const route = await resolveRoute(body.model, signal, 0, stickyKey)
    const rawMessages = Array.isArray(body.messages) ? body.messages : []
    if (rawMessages.length === 0) {
      throw new GatewayError(400, "'messages' must be a non-empty array", 'invalid_request_error', 'invalid_messages')
    }
    const attachments = ctx.get('attachments')
    const messages = []
    /**
     * System-prompt text gathered from `system`/`developer` messages.
     *
     * DSH carries the system prompt as a request-level `options.system`
     * string, so these never enter the message list. Several system messages
     * are joined in encounter order, which is also what OpenAI's own
     * semantics imply: the system instruction is a single prefix, not a
     * turn in the conversation.
     */
    const systemParts = []
    for (const message of rawMessages) {
      const translated = await toDshMessages(message, attachments, signal)
      messages.push(...translated.messages)
      if (translated.system !== undefined && translated.system !== '') systemParts.push(translated.system)
    }
    const system = systemParts.length === 0 ? undefined : systemParts.join('\n\n')
    const maxTokens = body.max_tokens ?? body.max_completion_tokens
    return {
      route,
      options: {
        provider: route.provider,
        model: route.model,
        messages,
        ...(system === undefined ? {} : { system }),
        ...(toToolSchemas(body.tools) === undefined ? {} : { tools: toToolSchemas(body.tools) }),
        ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
        ...(typeof maxTokens === 'number' ? { maxTokens } : {}),
        ...(toStopSequences(body.stop) === undefined ? {} : { stop: toStopSequences(body.stop) }),
        ...(body.reasoning_effort === undefined ? {} : { reasoningEffort: body.reasoning_effort }),
        ...(signal === undefined ? {} : { signal }),
      },
    }
  }

  /** Handle `GET <base>/models`. */
  /**
   * Reasoning efforts + context window for one catalog entry, memoized for the
   * catalog TTL. Concrete models and aliases resolve through llm.resolveModelInfo;
   * groups reuse the same intersection the DSH picker sees.
   */
  const modelCapsCache = new Map()
  const entryCapabilities = async (entry, signal) => {
    const key = entry.id
    const hit = modelCapsCache.get(key)
    if (hit !== undefined && Date.now() - hit.readAt < CATALOG_TTL_MS) return hit.value
    let value = {}
    try {
      if (entry.provider === RELAY_PROVIDER_ID && entry.alias === undefined) {
        const group = await groupStore.get(entry.id)
        if (group !== undefined) {
          const caps = await cachedGroupCapabilities(group.models, signal, group.name)
          value = {
            contextWindow: caps.contextWindow,
            efforts: (caps.efforts ?? []).map((e) => e.id),
          }
        }
      } else {
        const target = entry.alias ?? entry.id
        const split = splitExposedModelId(target, ctx.llm.listProviders().map((p) => p.id))
        if (split !== undefined) {
          const info = await ctx.llm.resolveModelInfo(split.provider, split.model, signal)
          const efforts = declaredEfforts(info)
          value = {
            contextWindow: info?.context?.contextWindow ?? entry.contextWindow,
            efforts: efforts === undefined ? [] : efforts.map((e) => e.id),
          }
        }
      }
    } catch {
      // A capability read that fails or aborts must not poison the listing.
      value = {}
    }
    if (signal?.aborted !== true) modelCapsCache.set(key, { readAt: Date.now(), value })
    return value
  }

  const handleModels = async (req, res, signal) => {
    // Public listing is the friendly surface: aliases and groups only.
    // Canonical <provider>_<model> ids remain callable, just not advertised.
    // ?all=1 restores the full catalog for debugging.
    const url = new URL(String(req.url), 'http://localhost')
    const full = url.searchParams.get('all') === '1'
    const catalogEntries = await listCatalog(signal)
    // Stopped models stay in the catalog for the settings page but are never
    // advertised: a caller that cannot use a model must not see it offered.
    const models = (full
      ? catalogEntries
      : catalogEntries.filter((entry) => entry.alias !== undefined || entry.provider === RELAY_PROVIDER_ID))
      .filter((entry) => entry.stopped !== true)
    const data = []
    const seen = new Set()
    for (const entry of models) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      const caps = await entryCapabilities(entry, signal)
      data.push({
        id: entry.id,
        object: 'model',
        // OpenAI clients expect a sane epoch; a catalog that was never built
        // (readAt 0) must not advertise 1970.
        created: Math.floor((catalog.readAt || Date.now()) / 1000),
        owned_by: entry.provider,
        // Name beside id: clients and the settings page show both.
        name: entry.name ?? entry.id,
        ...(entry.rawId === undefined || entry.rawId === entry.id ? {} : { raw_id: entry.rawId }),
        ...(entry.alias === undefined ? {} : { alias_of: entry.alias }),
        ...(caps.contextWindow === undefined ? {} : { context_window: caps.contextWindow }),
        // Reasoning levels the model accepts; empty array = no effort choice.
        reasoning_efforts: caps.efforts ?? [],
      })
    }
    sendJson(res, 200, { object: 'list', data })
  }

  /**
   * Open a stream for one resolved route, failing over across a group's
   * candidates when the request named a group.
   *
   * The contract this relies on is the same one the non-group path always had:
   * a status is committed only after the upstream produces its first chunk. So
   * a candidate that fails before producing anything has left the response
   * untouched, and the next candidate can be tried. The moment a chunk arrives
   * the response is committed and there is no fallback — switching then would
   * replay content the client has already seen.
   *
   * "Fails" covers two shapes, and missing the second one is what made real
   * failover never happen. A candidate can *throw*, and it can also answer with
   * a terminal `finish` chunk carrying `reason.kind === 'error'`, because
   * `dsh-llm` catches adapter failures at its own boundary and converts them
   * into exactly that chunk. Both are uncommitted failures when nothing has
   * been yielded yet.
   *
   * Every abandoned iterator is closed explicitly. `ctx.llm.stream()` is lazy:
   * the call itself does not touch the network, and a failure surfaces from the
   * first `next()`. An iterator dropped without closing would leave its
   * upstream connection in flight, so a burst of failovers would leak one
   * connection per attempt.
   * @param route - the resolved route, carrying `group` when one was named.
   * @param baseOptions - the assembled request, before provider/model are bound.
   * @param signal - caller cancellation, forwarded to each attempt.
   * @returns the open iterator, its first chunk, the route actually served, and
   *   `leg` — the stored-spelling candidate key that served, for /v1 usage
   *   accounting (usage reaches handleCompletions, not this walk).
   */
  const openStream = async (route, baseOptions, signal, stickyKey) => {
    // A group attempt carries the STORED candidate spelling alongside the
    // resolved one, because the scoreboard is keyed by what the group holds.
    const attempts = route.group === undefined
      ? [{ provider: route.provider, model: route.model, exposed: route.exposed }]
      : route.group.legs.map((leg) => ({ leg }))
    // Which candidate finally served, in STORED spelling, so the /v1 layer can
    // charge usage to the scoreboard's key (the exposed spelling can differ —
    // see the attempt-keying note above).
    let servedLeg
    const noteServedLeg = (attempt) => {
      servedLeg = attempt?.leg
      // The leg that actually answered owns this conversation from now on.
      if (servedLeg !== undefined && route.group !== undefined) pinSticky(stickyKey, route.group.name, servedLeg)
    }
    const retry429 = route.group?.retry429 ?? 0
    // Only groups are scored: a direct model call has no candidate list to
    // compare against, and is not what the scoreboard is for.
    if (route.group !== undefined) {
      stats.request(route.exposed)
      statsStore?.record({ groupName: route.exposed, request: true })
    }

    /**
     * Whether this group may name other groups. Carried into {@link resolveLeg}
     * because the walk here resolves members itself rather than reusing the
     * head that {@link resolveRoute} already found.
     */
    const allowGroupMember = route.group !== undefined
      && normalizeKind(route.group.kind) === 'composite'
    let lastError
    /** The first recursion-guard failure, so it can outrank a generic empty group. */
    let guardError
    for (const attempt of attempts) {
      /**
       * The failure this candidate ended on, hoisted to attempt scope.
       *
       * The retry loop owns its own `failure` for the retry decision, but the
       * quota check runs after that loop and must still see it — reading the
       * loop-scoped binding there threw for every candidate, healthy or not.
       */
      let candidateFailure
      let bound
      if (attempt.leg === undefined) {
        bound = attempt
      } else {
        try {
          bound = await resolveLeg(attempt.leg, signal, { allowGroupMember })
        } catch (error) {
          // A candidate that cannot even be resolved is a configuration
          // problem with that leg, not with the request: try the next one.
          // A guard failure is remembered separately — the walk continues, but
          // it is the honest answer if nothing at all resolves.
          if (isGuardError(error)) guardError = error
          lastError = error
          stats.unresolved(route.exposed, attempt.leg)
          ctx.logger.warn(`dsh-one-gateway: group "${route.exposed}" member ${JSON.stringify(attempt.leg)} did not resolve`)
          continue
        }
      }
      /**
       * Time this candidate has already spent waiting between retries.
       *
       * Per candidate, not per request: the budget exists so one unreachable
       * member cannot delay the next member, which may answer immediately.
       */
      let spentMs = 0
      for (let retry = 0; ; retry += 1) {
        // One attempt against this candidate. A retry counts again, so
        // "needed three asks" reads worse than "answered first try".
        if (route.group !== undefined) stats.attempt(route.exposed, attempt.leg)
        const options = await pruneUnsupportedEffort(bound, {
          ...baseOptions,
          provider: bound.provider,
          model: bound.model,
          // Carried through the adapter round trip so a composite cycle is
          // caught at the depth it actually occurs.
          [DISPATCH_DEPTH]: (baseOptions?.[DISPATCH_DEPTH] ?? 0) + 1,
          ...(signal === undefined ? {} : { signal }),
        }, signal, route.group !== undefined)
        const iterator = ctx.llm.stream(options)[Symbol.asyncIterator]()
        /**
         * Chunks read before the attempt proved itself, to be replayed to the
         * caller once it has.
         *
         * Reading ahead is safe only because these chunks carry no model output:
         * a `usage` chunk says nothing the client can observe, so an attempt that
         * produced one and then failed has still shown the caller nothing.
         */
        const buffered = []
        let committed = false
        /** The failure this attempt ended on, when it ended on one. */
        let failure
        try {
          for (;;) {
            const next = await iterator.next()
            if (next.done === true) {
              if (route.group !== undefined) { stats.answered(route.exposed, attempt.leg); noteServedLeg(attempt) }
              return { stream: resume(buffered, iterator), served: bound, leg: servedLeg }
            }
            const outcome = terminalOutcome(next.value)
            if (outcome !== undefined) {
              if (outcome === 'aborted' || committed) {
                // Either the caller cancelled, or output was already forwarded:
                // both are terminal for this call, so hand the chunk over.
                buffered.push(next.value)
                if (route.group !== undefined) {
                  // A cancellation is the caller giving up, not a verdict on
                  // the candidate. A committed failure is counted as ANSWERED
                  // on purpose: this path hands the attempt off as `resume(...)`
                  // and cannot see what happens next, so "did it answer" is the
                  // only question both paths can answer identically. See
                  // `lib/stats.js` for why that trade was taken.
                  if (outcome === 'aborted') stats.excused(route.exposed, attempt.leg)
                  else stats.answered(route.exposed, attempt.leg)
                }
                noteServedLeg(attempt)
                return { stream: resume(buffered, iterator), served: bound, leg: servedLeg }
              }
              failure = outcome
              lastError = new GatewayError(
                statusForFailure(outcome),
                outcome.message ?? 'the provider stream failed',
                'upstream_error',
                outcome.code ?? 'UPSTREAM_ERROR',
                outcome.providerRetryAfterMs,
              )
              break
            }
            buffered.push(next.value)
            if (COMMITTING_CHUNK_TYPES.has(next.value?.type)) committed = true
            // Once output has been seen the response is committed and there is no
            // fallback. Without a group there is nothing to fall back to either,
            // so the first chunk is handed over as before.
            if (committed || route.group === undefined) {
              if (committed && route.group !== undefined) { stats.answered(route.exposed, attempt.leg); noteServedLeg(attempt) }
              return { stream: resume(buffered, iterator), served: bound, leg: servedLeg }
            }
          }
        } catch (error) {
          lastError = error
          failure = error
        }
        // Only reached when this attempt died before producing any output.
        // Release it so its upstream connection is not left dangling; a broken
        // `return` must not mask the original failure.
        try {
          await iterator.return?.()
        } catch {
          // Ignored: the attempt already failed.
        }

        // This attempt died before producing output, so the candidate is the
        // one being judged. A failure that was not its fault (an oversized
        // request, a malformed body, a cancellation) is diverted to `ignored`
        // inside `stats.refused` and never enters the ratio.
        if (route.group !== undefined && !committed) {
          stats.refused(route.exposed, attempt.leg, failure?.code)
          // The /v1 failure now lands in the persisted store too — previously
          // only the DSH path recorded refusals, so failed /v1 calls vanished
          // from every chart.
          statsStore?.record({
            groupName: route.exposed,
            leg: attempt.leg,
            refused: true,
            lastCode: failure?.code,
            attempt: true,
          })
        }

        /**
         * Retry the SAME candidate after a rate limit, up to `retry429`.
         *
         * Only an uncommitted rate limit qualifies. Anything else — a dead
         * credential, an exhausted quota, a bad request — answers the same on
         * the second ask, so retrying would spend the caller's time to reach
         * the identical failure.
         */
        if (retry < retry429 && !committed && isRetryableRateLimit(failure)) {
          const wait = retryDelayMs(retry + 1, failure?.providerRetryAfterMs, spentMs)
          if (wait !== undefined) {
            if (route.group !== undefined) stats.rateLimited(route.exposed, attempt.leg)
            ctx.logger.warn(`dsh-one-gateway: group "${route.exposed}" member ${JSON.stringify(bound.exposed)} was rate limited; retrying in ${wait}ms (attempt ${retry + 2})`)
            await sleep(wait, signal)
            if (signal?.aborted === true) throw lastError
            spentMs += wait
            continue
          }
          // The provider asked for a longer quiet period than this candidate's
          // budget allows, so waiting would cost the caller more than moving on.
          ctx.logger.warn(`dsh-one-gateway: group "${route.exposed}" member ${JSON.stringify(bound.exposed)} asked to wait ${failure?.providerRetryAfterMs}ms; budget exceeded, trying the next candidate`)
        }
        candidateFailure = failure
        break
      }
      // A quota failure parks this candidate so the NEXT request does not
      // spend its first attempt on a known-empty account. Recorded before the
      // loop continues, so the mark exists even if the next candidate answers.
      if (isQuotaFailure(candidateFailure)) {
        void expireCandidate(route.group, attempt.leg ?? bound.exposed, candidateFailure)
      }
      if (route.group !== undefined && route.group.legs.length > 1) {
        ctx.logger.warn(`dsh-one-gateway: group "${route.exposed}" member ${JSON.stringify(bound.exposed)} failed; trying the next`)
      }
    }
    // Every candidate failed. `lastError` may be undefined when the only
    // candidates were ones that never resolved, so the counter is recorded
    // before the throw either way.
    if (route.group !== undefined) stats.allFailed(route.exposed)
    throw guardError ?? lastError ?? new GatewayError(503, `group ${JSON.stringify(route.exposed)} has no usable candidates`, 'api_error', 'group_empty')
  }

  /**
   * Replay already-read chunks, then continue from the live iterator.
   *
   * {@link openStream} has to read past the first chunk to tell "this candidate
   * produced output" from "this candidate produced only bookkeeping and then
   * died", but every consumer is written against a single iterator. This
   * stitches the buffered prefix back in front so no consumer needs to know.
   * @param buffered - chunks already pulled from the iterator, in order.
   * @param iterator - the live iterator, positioned just past `buffered`.
   */
  async function* resume(buffered, iterator) {
    for (const chunk of buffered) yield chunk
    for (;;) {
      const next = await iterator.next()
      if (next.done === true) return
      yield next.value
    }
  }

  /** Handle `POST <base>/chat/completions`, streaming or buffered. */
  const handleCompletions = async (req, res, signal, keyIdentity = 'anonymous') => {
    const startedAt = Date.now()
    const body = await readJson(req)
    const stickyKey = stickyKeyOf(req, body)
    const { route, options } = await buildOptions(body, signal, stickyKey)
    const ledgerRow = (outcome, usage, error, extra) => recordRequest({
      ts: startedAt, key: keyIdentity, provider: route.provider,
      model: route.exposed, status: outcome,
      // What actually answered. For a direct call this is the same model the
      // caller named; for a group it is the member that took the request, which
      // `model` alone (the group's name) cannot express. Kept separate so the
      // group name stays queryable and no existing reader changes meaning.
      served: served?.exposed ?? null,
      inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0,
      cacheTokens: usage?.cacheReadTokens ?? 0,
      effort: typeof body?.reasoning_effort === 'string' ? body.reasoning_effort : null,
      kind: body?.stream === true ? 'stream' : 'buffered',
      totalMs: Date.now() - startedAt,
      ...extra,
      errorCode: error?.code, errorMessage: error?.message,
    })
    const stream = body.stream === true
    const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
    const created = Math.floor(Date.now() / 1000)

    // Resolve the candidate before committing to a status, so an immediate
    // credential or routing failure still answers with a real HTTP error. For a
    // group this also walks the candidate list, so a dead first candidate is
    // invisible to the client.
    let source
    let served
    let servedLeg
    /** Field-level max-merged usage for THIS call (frames may split usage). */
    let pendingUsage
    try {
      ;({ stream: source, served, leg: servedLeg } = await openStream(route, options, signal, stickyKey))
    } catch (error) {
      sendError(res, statusForError(error), errorMessage(error), 'upstream_error', error?.code, error?.providerRetryAfterMs)
      return
    }
    const iterator = source[Symbol.asyncIterator]()
    // Which member actually answered, for callers that route on the response.
    if (route.group !== undefined) {
      res.setHeader('x-relay-group', route.group.name)
      res.setHeader('x-relay-model', served.exposed)
    }

    if (!stream) {
      const accumulated = await accumulate(iterator, route.exposed)
      if (accumulated.error === undefined && route.group !== undefined) {
        // Non-streaming /v1: accumulate already parsed the usage frame. Charge
        // it to the stored-spelling leg that openStream recorded — the same
        // key the scoreboard's attempt/answered counters use.
        stats.recordUsage(route.exposed, servedLeg, accumulated.rawUsage)
        statsStore?.record({
          groupName: route.exposed,
          leg: servedLeg,
          answered: true,
          usage: accumulated.rawUsage,
          attempt: true,
        })
      }
      if (accumulated.error !== undefined) {
        ledgerRow('refused', undefined, accumulated.error)
        sendError(
          res,
          accumulated.error.status,
          accumulated.error.message,
          'upstream_error',
          accumulated.error.code,
          accumulated.error.providerRetryAfterMs,
        )
        return
      }
      ledgerRow('answered', accumulated.rawUsage)
      const message = { role: 'assistant', content: accumulated.text === '' ? null : accumulated.text }
      if (accumulated.reasoning !== '') message.reasoning_content = accumulated.reasoning
      if (accumulated.toolCalls.length > 0) {
        message.tool_calls = accumulated.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        }))
      }
      sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model: route.exposed,
        choices: [{ index: 0, message, finish_reason: accumulated.finishReason, logprobs: null }],
        ...(accumulated.usage === undefined ? {} : { usage: accumulated.usage }),
      })
      return
    }

    // Streaming: headers now, then translate each chunk to an SSE delta.
    res.statusCode = 200
    res.setHeader('content-type', 'text/event-stream; charset=utf-8')
    res.setHeader('cache-control', 'no-cache, no-transform')
    res.setHeader('connection', 'keep-alive')
    res.setHeader('x-accel-buffering', 'no')
    if (typeof res.flushHeaders === 'function') res.flushHeaders()

    const write = (payload) => {
      if (res.writableEnded) return
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
    }
    const envelope = (delta, finishReason, extra) => ({
      id,
      object: 'chat.completion.chunk',
      created,
      model: route.exposed,
      choices: [{ index: 0, delta, finish_reason: finishReason ?? null, logprobs: null, ...extra }],
    })

    let toolOrdinal = new Map()
    let nextToolIndex = 0
    let usage
    let finishReason = 'stop'
    let failed
    // TTFT: from the moment the CALL started (including connect and any
    // failover) to the first TEXT chunk. Clocking from here instead would start
    // the timer only after the stream was already open, so a call that spent
    // eleven seconds connecting would report a zero first token.
    //
    // Still keyed on the first text-delta/reasoning-delta rather than the first
    // committing chunk, so a stream opening with block-start does not clock the
    // chunk pipeline instead of the model (design doc §8.1).
    const requestStartedAt = startedAt
    let firstTextAt
    /** The one TTFT measurement this call produced, if any — passed to the store. */
    let ttftForStore

    const consume = async (chunk) => {
      switch (chunk.type) {
        case 'text-delta':
        case 'reasoning-delta':
          if (firstTextAt === undefined) {
            firstTextAt = Date.now()
            // Same guardrail as the DSH path: a window too short to time means
            // frames were merged, not a real measurement (§8.2, MIN_DECODE-like
            // floor at 250ms).
            const elapsed = firstTextAt - requestStartedAt
            // Any non-negative measurement is a real one. The old 250ms floor
            // dropped honest fast responses entirely, which is most of them for
            // a cached prompt.
            if (elapsed >= 0) {
              ttftForStore = elapsed
              // The scoreboard only has rows for groups, so it is updated only
              // when a leg served. The request log above records either way.
              if (servedLeg !== undefined) stats.recordTtft(route.exposed, servedLeg, elapsed)
            }
          }
          write(chunk.type === 'text-delta'
            ? envelope({ content: chunk.text }, null)
            : envelope({ reasoning_content: chunk.text }, null))
          break
        case 'tool-call-delta': {
          if (!toolOrdinal.has(chunk.index)) toolOrdinal.set(chunk.index, nextToolIndex++)
          const ordinal = toolOrdinal.get(chunk.index)
          write(envelope({
            tool_calls: [{
              index: ordinal,
              ...(chunk.id === undefined || chunk.id === '' ? {} : { id: chunk.id }),
              type: 'function',
              function: {
                ...(chunk.name === undefined ? {} : { name: chunk.name }),
                arguments: chunk.argumentsDelta,
              },
            }],
          }, null))
          break
        }
        case 'usage': {
          usage = toOpenAiUsage(chunk.usage, route.exposed)
          // Field-level max merge: streaming usage arrives split across frames,
          // and a later frame must never LOWER an earlier field's value.
          if (pendingUsage === undefined) pendingUsage = {}
          for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'reasoningTokens']) {
            const value = chunk.usage?.[field]
            if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
              pendingUsage[field] = Math.max(pendingUsage[field] ?? 0, Math.floor(value))
            }
          }
          break
        }
        case 'finish':
          finishReason = toOpenAiFinishReason(chunk.reason)
          if (chunk.reason?.kind === 'error') failed = chunkFailure(chunk.reason)
          if (chunk.reason?.kind === 'aborted') failed = chunkFailure(chunk.reason)
          break
        default:
          break
      }
    }

    try {
      for (;;) {
        const next = await iterator.next()
        if (next.done === true) break
        await consume(next.value)
      }
      write(envelope({}, finishReason))
      if (usage !== undefined) write({ id, object: 'chat.completion.chunk', created, model: route.exposed, choices: [], usage })
      recordRequest({
        ts: startedAt, key: keyIdentity, provider: route.provider, model: route.exposed,
        status: failed === undefined ? 'answered' : 'refused',
        inputTokens: pendingUsage?.inputTokens ?? 0, outputTokens: pendingUsage?.outputTokens ?? 0,
        cacheTokens: pendingUsage?.cacheReadTokens ?? 0,
        effort: typeof body?.reasoning_effort === 'string' ? body.reasoning_effort : null,
        kind: body?.stream === true ? 'stream' : 'buffered',
        ttftMs: ttftForStore ?? null,
        totalMs: Date.now() - startedAt,
        served: served?.exposed ?? null,
        errorCode: failed?.code, errorMessage: failed?.message,
      })
      // Commit the call's merged usage to the candidate that finally served.
      // A stream that errored is charged too when usage arrived before the
      // failure: the tokens were really spent. NOT charged on abort — an abort
      // is "not the candidate's fault" by the scoreboard's own convention.
      if (route.group !== undefined && servedLeg !== undefined && failed === undefined) {
        stats.recordUsage(route.exposed, servedLeg, pendingUsage)
        statsStore?.record({
          groupName: route.exposed,
          leg: servedLeg,
          answered: true,
          usage: pendingUsage,
          ttft: ttftForStore,
          attempt: true,
        })
      }
      // `providerRetryAfterMs` is an internal routing hint, not an OpenAI field,
      // so it must not reach the wire. Streaming cannot carry the hint at all:
      // SSE commits a 200 with the first chunk, so `Retry-After` is impossible
      // here — and a client that already received part of a stream cannot
      // meaningfully retry this response anyway.
      if (failed !== undefined) write({ error: withoutRetryHint(failed) })
      if (!res.writableEnded) res.write('data: [DONE]\n\n')
    } catch (error) {
      // Headers are already sent; surface the failure as a terminal SSE error.
      write({ error: { message: errorMessage(error), type: 'upstream_error', code: error?.code ?? 'UPSTREAM_ERROR' } })
      if (!res.writableEnded) res.write('data: [DONE]\n\n')
    } finally {
      if (!res.writableEnded) res.end()
    }
  }


  /**
   * Translate a Responses `input` into the OpenAI chat message list the
   * gateway already understands. Text-only: image/file parts are refused the
   * same way the chat path refuses what it cannot carry.
   */
  const responsesToMessages = (body) => {
    const messages = []
    if (typeof body.instructions === 'string' && body.instructions !== '') {
      messages.push({ role: 'system', content: body.instructions })
    }
    const textOf = (content) => {
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content.map((part) => {
        if (typeof part === 'string') return part
        if (part?.type === 'input_text' || part?.type === 'output_text' || part?.type === 'summary_text') return String(part.text ?? '')
        throw new GatewayError(400, 'only text content parts are supported on /responses', 'invalid_request_error', 'unsupported_content')
      }).join('\n')
    }
    const input = body.input
    if (typeof input === 'string') {
      messages.push({ role: 'user', content: input })
    } else if (Array.isArray(input)) {
      for (const item of input) {
        if (item?.type === 'message') {
          const role = item.role === 'developer' ? 'system' : item.role
          if (!['system', 'user', 'assistant'].includes(role)) {
            throw new GatewayError(400, `unsupported responses message role: ${String(item.role)}`, 'invalid_request_error', 'invalid_messages')
          }
          messages.push({ role, content: textOf(item.content) })
        } else if (item?.type === 'function_call') {
          messages.push({
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: String(item.call_id ?? item.id ?? ''),
              type: 'function',
              function: { name: String(item.name ?? ''), arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) },
            }],
          })
        } else if (item?.type === 'function_call_output') {
          const output = item.output
          messages.push({
            role: 'tool',
            tool_call_id: String(item.call_id ?? ''),
            content: typeof output === 'string' ? output : JSON.stringify(output ?? ''),
          })
        } else if (item?.type === 'reasoning') {
          // Provider-internal history; not replayed through the neutral seam.
        } else {
          throw new GatewayError(400, `unsupported responses input item: ${String(item?.type)}`, 'invalid_request_error', 'invalid_messages')
        }
      }
    } else {
      throw new GatewayError(400, "'input' must be a string or an array of items", 'invalid_request_error', 'invalid_messages')
    }
    return messages
  }

  /** Responses tools are flat function objects; chat tools wrap them. */
  const responsesToTools = (tools) => {
    if (!Array.isArray(tools)) return undefined
    return tools.map((tool) => {
      if (tool?.type !== 'function' || typeof tool.name !== 'string') {
        throw new GatewayError(400, 'only function tools are supported on /responses', 'invalid_request_error', 'unsupported_content')
      }
      return { type: 'function', function: { name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }) } }
    })
  }

  /**
   * POST <base>/responses — the Responses wire format, simulated over the same
   * neutral chat pipeline. The seam never forwards a provider's private wire
   * format, so this is always the gateway's own translation; a provider whose
   * native protocol is Responses is translated by its adapter inside the seam.
   */
  const handleResponses = async (req, res, signal, keyIdentity = 'anonymous') => {
    const startedAt = Date.now()
    const body = await readJson(req)
    const chatBody = {
      model: body.model,
      messages: responsesToMessages(body),
      stream: body.stream === true,
      ...(responsesToTools(body.tools) === undefined ? {} : { tools: responsesToTools(body.tools) }),
      ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
      ...(typeof body.max_output_tokens === 'number' ? { max_tokens: body.max_output_tokens } : {}),
      ...(body.reasoning?.effort === undefined ? {} : { reasoning_effort: body.reasoning.effort }),
    }
    const stickyKey = stickyKeyOf(req, chatBody)
    const { route, options } = await buildOptions(chatBody, signal, stickyKey)
    const responseId = `resp_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
    const createdAt = Math.floor(Date.now() / 1000)

    let source
    let served
    let servedLeg
    try {
      ;({ stream: source, served, leg: servedLeg } = await openStream(route, options, signal, stickyKey))
    } catch (error) {
      sendError(res, statusForError(error), errorMessage(error), 'upstream_error', error?.code, error?.providerRetryAfterMs)
      return
    }
    const iterator = source[Symbol.asyncIterator]()
    if (route.group !== undefined) {
      res.setHeader('x-relay-group', route.group.name)
      res.setHeader('x-relay-model', served.exposed)
    }

    const usageOf = (usage) => usage === undefined ? undefined : {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
      total_tokens: usage.total_tokens ?? 0,
      output_tokens_details: { reasoning_tokens: 0 },
    }

    if (chatBody.stream !== true) {
      const accumulated = await accumulate(iterator, route.exposed)
      if (accumulated.error === undefined && route.group !== undefined) {
        stats.recordUsage(route.exposed, servedLeg, accumulated.rawUsage)
        statsStore?.record({ groupName: route.exposed, leg: servedLeg, answered: true, usage: accumulated.rawUsage, attempt: true })
      }
      if (accumulated.error !== undefined) {
        recordRequest({ ts: startedAt, key: keyIdentity, provider: route.provider, model: route.exposed, status: 'refused', inputTokens: 0, outputTokens: 0, served: served?.exposed ?? null, errorCode: accumulated.error.code, errorMessage: accumulated.error.message })
        sendError(res, accumulated.error.status, accumulated.error.message, 'upstream_error', accumulated.error.code, accumulated.error.providerRetryAfterMs)
        return
      }
      const output = []
      if (accumulated.text !== '') {
        output.push({ type: 'message', id: `msg_${responseId.slice(5)}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: accumulated.text, annotations: [] }] })
      }
      for (const call of accumulated.toolCalls) {
        output.push({ type: 'function_call', id: `fc_${call.id}`, call_id: call.id, name: call.name, arguments: call.arguments, status: 'completed' })
      }
      if (output.length === 0) {
        output.push({ type: 'message', id: `msg_${responseId.slice(5)}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '', annotations: [] }] })
      }
      recordRequest({
        ts: startedAt, key: keyIdentity, provider: route.provider, model: route.exposed,
        status: 'answered',
        inputTokens: accumulated.rawUsage?.inputTokens ?? 0, outputTokens: accumulated.rawUsage?.outputTokens ?? 0,
        cacheTokens: accumulated.rawUsage?.cacheReadTokens ?? 0,
        effort: typeof body?.reasoning?.effort === 'string' ? body.reasoning.effort : null,
        kind: body?.stream === true ? 'stream' : 'buffered',
        totalMs: Date.now() - startedAt,
        served: served?.exposed ?? null,
      })
      const incomplete = accumulated.finishReason === 'length'
      const usage = usageOf(accumulated.usage)
      sendJson(res, 200, {
        id: responseId,
        object: 'response',
        created_at: createdAt,
        status: incomplete ? 'incomplete' : 'completed',
        ...(incomplete ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
        model: route.exposed,
        output,
        ...(usage === undefined ? {} : { usage }),
      })
      return
    }

    // Streaming: Responses SSE events.
    res.statusCode = 200
    res.setHeader('content-type', 'text/event-stream; charset=utf-8')
    res.setHeader('cache-control', 'no-cache, no-transform')
    res.setHeader('connection', 'keep-alive')
    res.setHeader('x-accel-buffering', 'no')
    if (typeof res.flushHeaders === 'function') res.flushHeaders()

    let sequence = 0
    let outputIndex = 0
    const event = (type, fields) => {
      if (res.writableEnded) return
      sequence += 1
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence, ...fields })}\n\n`)
    }
    const responseObject = (status, output, usage) => ({
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status,
      model: route.exposed,
      output,
      ...(usage === undefined ? {} : { usage }),
    })

    let textStarted = false
    let textIndex = -1
    let text = ''
    const toolCalls = new Map()
    let usage
    let failed
    /** First visible delta time relative to request start, for TTFT. */
    let responsesTtft
    // From the CALL start, matching the chat path: clocking here would exclude
    // connect and failover time from the first token.
    const responsesStart = startedAt
    /** Field-level max-merged usage for this call (frames may split it). */
    let pendingResponsesUsage

    event('response.created', { response: responseObject('in_progress', [], undefined) })
    event('response.in_progress', { response: responseObject('in_progress', [], undefined) })

    try {
      for (;;) {
        const next = await iterator.next()
        if (next.done === true) break
        const chunk = next.value
        switch (chunk.type) {
          case 'text-delta': {
            if (!textStarted) {
              textStarted = true
              const elapsed = Date.now() - responsesStart
              if (elapsed >= 0) responsesTtft = elapsed
              textIndex = outputIndex++
              event('response.output_item.added', { output_index: textIndex, item: { type: 'message', id: `msg_${responseId.slice(5)}`, role: 'assistant', status: 'in_progress', content: [] } })
              event('response.content_part.added', { output_index: textIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
            }
            text += chunk.text
            event('response.output_text.delta', { output_index: textIndex, content_index: 0, delta: chunk.text })
            break
          }
          case 'tool-call-delta': {
            let entry = toolCalls.get(chunk.index)
            if (entry === undefined) {
              const callId = chunk.id ?? `call_${responseId}_${toolCalls.size}`
              entry = { id: callId, name: chunk.name ?? '', arguments: '', outputIndex: outputIndex++ }
              toolCalls.set(chunk.index, entry)
              event('response.output_item.added', { output_index: entry.outputIndex, item: { type: 'function_call', id: `fc_${callId}`, call_id: callId, name: entry.name, arguments: '', status: 'in_progress' } })
            }
            if (chunk.name !== undefined && chunk.name !== '') entry.name = chunk.name
            entry.arguments += chunk.argumentsDelta ?? ''
            if ((chunk.argumentsDelta ?? '') !== '') {
              event('response.function_call_arguments.delta', { item_id: `fc_${entry.id}`, output_index: entry.outputIndex, delta: chunk.argumentsDelta ?? '' })
            }
            break
          }
          case 'usage': {
            usage = toOpenAiUsage(chunk.usage, route.exposed)
            if (pendingResponsesUsage === undefined) pendingResponsesUsage = {}
            for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'reasoningTokens']) {
              const value = chunk.usage?.[field]
              if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
                pendingResponsesUsage[field] = Math.max(pendingResponsesUsage[field] ?? 0, Math.floor(value))
              }
            }
            break
          }
          case 'finish':
            if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') failed = chunkFailure(chunk.reason)
            break
          default:
            break
        }
      }
      const output = []
      if (textStarted) {
        event('response.output_text.done', { output_index: textIndex, content_index: 0, text })
        event('response.output_item.done', { output_index: textIndex, item: { type: 'message', id: `msg_${responseId.slice(5)}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] } })
        output.push({ type: 'message', id: `msg_${responseId.slice(5)}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] })
      }
      for (const entry of toolCalls.values()) {
        event('response.function_call_arguments.done', { item_id: `fc_${entry.id}`, output_index: entry.outputIndex, arguments: entry.arguments })
        event('response.output_item.done', { output_index: entry.outputIndex, item: { type: 'function_call', id: `fc_${entry.id}`, call_id: entry.id, name: entry.name, arguments: entry.arguments, status: 'completed' } })
        output.push({ type: 'function_call', id: `fc_${entry.id}`, call_id: entry.id, name: entry.name, arguments: entry.arguments, status: 'completed' })
      }
      recordRequest({
        ts: startedAt, key: keyIdentity, provider: route.provider, model: route.exposed,
        status: failed === undefined ? 'answered' : 'refused',
        inputTokens: pendingResponsesUsage?.inputTokens ?? 0,
        outputTokens: pendingResponsesUsage?.outputTokens ?? 0,
        cacheTokens: pendingResponsesUsage?.cacheReadTokens ?? 0,
        effort: typeof body?.reasoning?.effort === 'string' ? body.reasoning.effort : null,
        kind: body?.stream === true ? 'stream' : 'buffered',
        ttftMs: responsesTtft ?? null,
        totalMs: Date.now() - startedAt,
        served: served?.exposed ?? null,
        errorCode: failed?.code, errorMessage: failed?.message,
      })
      if (failed !== undefined) {
        event('response.failed', { response: { ...responseObject('failed', output, usageOf(usage)), error: { message: failed.message, code: failed.code ?? 'UPSTREAM_ERROR' } } })
      } else {
        event('response.completed', { response: responseObject('completed', output, usageOf(usage)) })
      }
      if (route.group !== undefined && servedLeg !== undefined && failed === undefined) {
        stats.recordUsage(route.exposed, servedLeg, undefined)
        statsStore?.record({ groupName: route.exposed, leg: servedLeg, answered: true, attempt: true })
      }
    } catch (error) {
      event('response.failed', { response: { ...responseObject('failed', [], undefined), error: { message: errorMessage(error), code: error?.code ?? 'UPSTREAM_ERROR' } } })
    } finally {
      if (!res.writableEnded) res.end()
    }
  }

  /**
   * The one request handler both listeners share.
   *
   * The DSH Web route and the optional LAN listener differ only in where they
   * accept connections, so they must not drift in behavior: authentication,
   * routing, error mapping, and CORS all live here once.
   */
  const serveApi = async (req, res) => {
    const controller = new AbortController()
    /**
     * Abort upstream work when the client goes away.
     *
     * This must listen on the RESPONSE, not the request: Node emits `close`
     * on an IncomingMessage as soon as its body has been fully read, which is
     * long before generation finishes, so aborting there would cancel every
     * request. The response `close` fires on a real client disconnect (and
     * after a normal `end()`, where the guard below makes it a no-op).
     */
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    if (resolved.cors) applyCors(res)
    try {
      const pathname = new URL(String(req.url), 'http://localhost').pathname
      if (req.method === 'OPTIONS') {
        res.statusCode = 204
        res.end()
        return
      }
      if (await authRequired() && !await authorize(presentedKey(req))) {
        sendError(res, 401, 'missing or invalid API key', 'invalid_request_error', 'invalid_api_key')
        return
      }
      if (pathname === modelsPath) {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET, OPTIONS')
          sendError(res, 405, 'method not allowed', 'invalid_request_error', 'method_not_allowed')
          return
        }
        await handleModels(req, res, controller.signal)
        return
      }
      if (pathname === completionsPath) {
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST, OPTIONS')
          sendError(res, 405, 'method not allowed', 'invalid_request_error', 'method_not_allowed')
          return
        }
        await handleCompletions(req, res, controller.signal, await keyIdentityOf(req))
        return
      }
      if (pathname === responsesPath) {
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST, OPTIONS')
          sendError(res, 405, 'method not allowed', 'invalid_request_error', 'method_not_allowed')
          return
        }
        await handleResponses(req, res, controller.signal, await keyIdentityOf(req))
        return
      }
      sendError(res, 404, `unknown route ${pathname}; this gateway serves GET ${modelsPath}, POST ${completionsPath} and POST ${responsesPath}`, 'invalid_request_error', 'unknown_route')
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
      }
      if (error instanceof GatewayError) {
        sendError(res, error.status, error.message, error.type, error.code)
        return
      }
      ctx.logger.warn('dsh-one-gateway: request failed')
      ctx.logger.warn(error)
      sendError(res, statusForError(error), errorMessage(error), 'upstream_error', error?.code)
    }
  }

  // DSH's web server is DSH's, not ours. Mounting there makes the OpenAI
  // surface answer on the DSH port as well, so it is opt-in once a standalone
  // listener exists.
  if (resolved.mount) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: base,
      handler: serveApi,
    }), `dsh-one-gateway: ${base}`)
  }

  /**
   * Live state of the optional LAN listener.
   *
   * `port` is resolved from the socket after binding, because `lanPort: 0`
   * asks the OS for a free port and the configured value is then not the real
   * one. `listening` lets the settings page distinguish "configured" from
   * "actually accepting connections".
   */
  const lanState = { configured: resolved.lanPort !== false, port: resolved.lanPort, host: resolved.lanHost, listening: false, error: undefined }

  /**
   * Optional standalone LAN listener.
   *
   * A second `node:http` server on its own port, serving only the gateway's own
   * routes. It deliberately does NOT proxy the DSH Web UI: binding the Web
   * server to all interfaces would also expose the session-cookie login, the
   * settings API, and every other DSH route to the network. This listener has
   * no access to any of that — an unknown path here is a 404.
   */
  if (resolved.lanPort !== false) {
    ctx.effect(() => {
      const server = createServer((req, res) => {
        serveApi(req, res).catch((error) => {
          ctx.logger.warn('dsh-one-gateway: LAN request failed')
          ctx.logger.warn(error)
          if (!res.headersSent) sendError(res, 500, 'internal error', 'upstream_error', 'INTERNAL')
          else if (!res.writableEnded) res.end()
        })
      })
      // Long-lived SSE responses must not be cut short by a socket timeout.
      server.requestTimeout = 0
      server.headersTimeout = 60_000
      server.on('clientError', (error, socket) => {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        ctx.logger.warn(`dsh-one-gateway: LAN client error: ${error.message}`)
      })
      server.on('error', (error) => {
        lanState.listening = false
        lanState.error = error.message
        ctx.logger.warn(`dsh-one-gateway: LAN listener on ${resolved.lanHost}:${resolved.lanPort} failed: ${error.message}`)
      })
      server.listen(resolved.lanPort, resolved.lanHost, () => {
        const address = server.address()
        if (address !== null && typeof address === 'object') lanState.port = address.port
        lanState.listening = true
        lanState.error = undefined
        ctx.logger.info(`dsh-one-gateway: LAN listener on http://${resolved.lanHost}:${lanState.port}${base}`)
        // Warn when the new listener is reachable by the whole network with no
        // key required, which is the one way this feature is unsafe.
        authRequired().then((required) => {
          if (!required) {
            ctx.logger.warn('dsh-one-gateway: the LAN listener accepts every device on this network because no API key is configured; create one in Settings -> Model Relay')
          }
        }).catch(() => {})
      })
      return () => {
        server.close()
      }
    }, 'dsh-one-gateway: LAN listener')
  }

  ctx.logger.info(`dsh-one-gateway: serving OpenAI-compatible API at ${base} (GET ${modelsPath}, POST ${completionsPath}, POST ${responsesPath})${resolved.apiKeys.length > 0 ? ' with API-key auth' : ' without API-key auth'}`)

  /**
   * Settings-page RPC channel.
   *
   * The channel rides the existing Connection service, so every call is already
   * authenticated by the browser-token carrier that guards the rest of the Web
   * UI: key management is reachable only from a signed-in DSH page, and never
   * from the `/v1` route itself.
   */
  const dispatch = async (action, payload) => {
    switch (action) {
      case 'status': {
        return ok({
          path: base,
          modelsPath,
          completionsPath,
          responsesPath,
          keysFile,
          /**
           * The port the harness actually listens on.
           *
           * The model API is meant to be called directly on this port rather
           * than through a fronting reverse proxy: the proxy rewrites paths and
           * terminates the streaming responses this endpoint depends on, and a
           * port-based call avoids all of that.
           */
          port: ctx.webServer.port,
          bindHost: ctx.webServer.host,
          /** LAN listener facts, or null when the optional listener is off. */
          lan: lanState.configured
            ? {
                port: lanState.port,
                host: lanState.host,
                listening: lanState.listening,
                ...(lanState.error === undefined ? {} : { error: lanState.error }),
                ...lanAddresses(),
              }
            : null,
          authRequired: await authRequired(),
          staticKeyCount: resolved.apiKeys.length,
          keys: await keyStore.list(),
          groupsFile,
          providers: ctx.llm.listProviders().map((provider) => provider.id),
          models: (await listCatalog()).map((entry) => ({
            id: entry.id,
            rawId: entry.rawId,
            provider: entry.provider,
            name: entry.name,
            stopped: entry.stopped === true,
            ...(entry.alias === undefined ? {} : { alias: entry.alias }),
          })),
          aliases: await aliasStore.all(),
          // The models tab renders one switch per model from this list.
          modelStops: [...modelStops.keys()],
        })
      }
      case 'createKey': {
        const label = typeof payload === 'object' && payload !== null && typeof payload.label === 'string'
          ? payload.label
          : undefined
        const created = await keyStore.create(label)
        ctx.logger.info(`dsh-one-gateway: created API key ${created.record.masked}`)
        // The plaintext rides this response only; it is never stored or listed again.
        return ok({ ...created.record, key: created.key })
      }
      case 'revokeKey': {
        const id = typeof payload === 'object' && payload !== null && typeof payload.id === 'string' ? payload.id : ''
        if (id === '') return err('INVALID_REQUEST', 'revokeKey requires a key id')
        const removed = await keyStore.revoke(id)
        if (!removed) return err('NOT_FOUND', 'no such API key')
        ctx.logger.info(`dsh-one-gateway: revoked API key ${id}`)
        return ok({ id })
      }
      case 'setAuth': {
        const locked = payload?.locked === true
        if (resolved.apiKeys.length > 0 && !locked) {
          return err('CONFLICT', 'a fixed key from the profile configuration is always enforced; remove it from the config to open the endpoint')
        }
        await keyStore.setLocked(locked)
        ctx.logger.info(`dsh-one-gateway: authentication ${locked ? 'enabled' : 'disabled'} from the settings page`)
        return ok({ authRequired: await authRequired() })
      }
      case 'listGroups': {
        return ok({
          groups: await groupStore.all(),
          /**
           * Live per-candidate counters, keyed by group name.
           *
           * Rides the group listing rather than a channel of its own: the page
           * already fetches this on mount and after every edit, so the
           * scoreboard costs no extra round trip and needs no new transport.
           * The page's refresh button re-reads exactly this.
           *
           * The 90-day persisted history does NOT ride here any more: it is
           * the one heavy part of this payload (every day × 24 hour buckets ×
           * per-group rows), and the charts poll it on their own cadence via
           * `listStats` with a range parameter. Nothing else consumed it.
           */
          stats: stats.snapshot(),
          groupsFile,
          /**
           * Every model a group may name, in the same catalog the model
           * listing uses. The settings page renders its picker from this, so
           * a member is always spelled exactly as the gateway advertises it.
           *
           * `selectable` says which kind of group may name this entry, and it
           * has three values rather than two because the catalog carries a
           * group under BOTH spellings:
           *
           *  - `model` — a concrete provider model. A `model` group's member.
           *  - `composite-member` — `dsh-one-gateway_<group>`, the spelling a
           *    composite must use. Only this one is selectable there.
           *  - `group-name` — the bare group name. Offered to NOBODY: as a
           *    member it would resolve to that group's first leg and drop its
           *    scheduling, which the runtime refuses anyway. Listing it as
           *    selectable would be offering a value guaranteed to be rejected.
           */
          // Alias entries are excluded: they are the SAME model under a public
          // name, so listing both offered a duplicate candidate for one model.
          // Aliases still ride along as `aliases` for the row's chips.
          models: (await listCatalog())
            .filter((entry) => entry.alias === undefined)
            .map((entry) => ({
              id: entry.id,
              name: entry.name,
              provider: entry.provider,
              // A stopped model is still a legal candidate; the picker shows it
              // dimmed and flagged instead of hiding it, because hiding it
              // would make an existing member impossible to recognise.
              stopped: entry.stopped === true,
              selectable: entry.provider !== RELAY_PROVIDER_ID
                ? 'model'
                : entry.id.startsWith(MEMBER_PREFIX) ? 'composite-member' : 'group-name',
            })),
        })
      }
      case 'listStats': {
        // The charts' own channel: the persisted day history plus a fresh
        // live scoreboard, so one poll refreshes both. `days` bounds the
        // range the client asked for (1/7/30) instead of always shipping the
        // whole store — the heavy part of the old listGroups.
        //
        // The whitelist must match the client's segmented control exactly: an
        // unrecognised value falls back to the default, so a client offering a
        // range this list has not learned would silently show a different
        // window than the button says.
        const requested = Number(payload?.days)
        const range = [1, 7, 30].includes(requested) ? requested : 30
        const full = statsStore?.snapshot()
        const cutoff = new Date(Date.now() - (range - 1) * 86400000)
        const cutoffKey = cutoff.getFullYear() + '-' + String(cutoff.getMonth() + 1).padStart(2, '0') + '-' + String(cutoff.getDate()).padStart(2, '0')
        const days = full === undefined ? {} : Object.fromEntries(
          Object.entries(full.days).filter(([key]) => key >= cutoffKey),
        )
        // SQLite-backed history: rows (30 days) paginated server-side;
        // totals + wall read the forever daily aggregates.
        const asFilter = (v) => Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x !== '') : (typeof v === 'string' && v !== '' ? [v] : [])
        const fKey = asFilter(payload?.key)
        const fProvider = asFilter(payload?.provider)
        const fModel = asFilter(payload?.model)
        /**
         * Optional explicit time window (epoch ms, inclusive). The client
         * sends it when the user picks custom dates; absent means "use the
         * `days` preset above", so the wall and totals stay on the preset.
         */
        const asTime = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : undefined }
        const from = asTime(payload?.from)
        const to = asTime(payload?.to)
        const timeFiltered = from !== undefined || to !== undefined
        const dayKey = (ms) => {
          const d = new Date(ms)
          return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
        }
        const filter = { key: fKey, provider: fProvider, model: fModel, from, to }
        const pageSize = Math.min(100, Math.max(1, Number(payload?.pageSize) || 20))
        const pageNum = Math.max(0, Number(payload?.page) || 0)
        const { rows, total } = requestStore.rows({ ...filter, limit: pageSize, offset: pageNum * pageSize })
        const dayFilter = { ...filter, fromDay: from === undefined ? undefined : dayKey(from), toDay: to === undefined ? undefined : dayKey(to) }
        /**
         * The totals follow the CHOSEN WINDOW, preset or explicit.
         *
         * `dayFilter` only carries an explicit date range, so with a preset the
         * cards used to sum all time while the chart showed the preset — most
         * visible on "1 day", where nothing on the page changed.
         */
        const totalsFilter = from === undefined && to === undefined
          ? { ...filter, fromDay: cutoffKey, toDay: dayKey(Date.now()) }
          : dayFilter
        const totals = requestStore.totals(totalsFilter)
        // The wall stays unbounded: a year-long contribution graph is the point
        // of it, and bounding it to the preset would leave one column.
        const activity = requestStore.activity(dayFilter)
        // Per-day consumption beside the bare counts, for the wall tooltip.
        const activityDetail = requestStore.activityDetail(dayFilter)
        const dims = requestStore.dimensions()
        // Dropdown options merge CURRENT data with the forever history.
        const keyOptions = new Set(dims.keys)
        for (const record of await keyStore.list()) keyOptions.add(record.label || record.masked || record.id)
        const providerOptions = new Set(dims.providers)
        for (const provider of ctx.llm.listProviders()) providerOptions.add(provider.id)
        const modelOptions = new Set(dims.models)
        for (const entry of await listCatalog()) modelOptions.add(entry.id)
        for (const [groupName, legs] of Object.entries(full?.candidates ?? {})) {
          modelOptions.add(groupName)
          for (const leg of Object.keys(legs)) {
            modelOptions.add(leg)
            const provider = leg.split('_')[0]
            if (provider !== '' && provider !== leg) providerOptions.add(provider)
          }
        }
        return ok({
          days,
          candidates: full?.candidates ?? {},
          keepDays: full?.keepDays ?? 90,
          range,
          stats: stats.snapshot(),
          ledger: {
            rows,
            total,
            page: pageNum,
            pageSize,
            totals: {
              requests: totals.requests,
              answered: totals.answered,
              refused: totals.refused,
              inputTokens: totals.inputTokens,
              outputTokens: totals.outputTokens,
            },
            activity,
            activityDetail,
            filters: {
              keys: [...keyOptions].sort(),
              providers: [...providerOptions].sort(),
              models: [...modelOptions].sort(),
            },
            applied: { key: fKey, provider: fProvider, model: fModel, from: from ?? null, to: to ?? null },
          },
        })
      }
      case 'resetStats': {
        // Explicit, user-confirmed wipe: the in-memory scoreboard and the
        // persisted day history both start from zero. `reset` (not a plain
        // flush) is what lets the empty document reach disk on purpose, with
        // the .bak rotation keeping the pre-reset copy recoverable.
        stats.clear()
        await statsStore?.reset()
        requestStore.reset()
        return ok({ cleared: true })
      }
      case 'createGroup': {
        const name = typeof payload?.name === 'string' ? payload.name : ''
        const models = Array.isArray(payload?.models) ? payload.models : []
        const result = await groupStore.create(name, models, {
          ...(typeof payload?.kind === 'string' ? { kind: payload.kind } : {}),
          ...(typeof payload?.strategy === 'string' ? { strategy: payload.strategy } : {}),
          ...(typeof payload?.retry429 === 'number' ? { retry429: payload.retry429 } : {}),
          ...(Array.isArray(payload?.stopped) ? { stopped: payload.stopped } : {}),
        })
        if (!result.ok) return err('INVALID_GROUP', result.error)
        // One name, one owner. If an alias held this name, it is now a shadow:
        // the group answers to the name, so keeping the alias would show the
        // same name twice with different controls. Its model is added to the
        // group first, so retiring the alias never drops a model out of reach.
        const shadowTarget = await aliasStore.resolve(result.group.name)
        if (shadowTarget !== undefined) {
          if (!(result.group.models ?? []).includes(shadowTarget)) {
            // `update` reports success only; re-read to hand the caller the
            // group it actually created.
            const widened = await groupStore.update(result.group.name, {
              models: [...(result.group.models ?? []), shadowTarget],
            })
            if (widened.ok) {
              const reread = await groupStore.get(result.group.name)
              if (reread !== undefined) result.group = reread
            }
          }
          await aliasStore.remove(result.group.name)
          ctx.logger.info(`dsh-one-gateway: retired shadow alias ${JSON.stringify(result.group.name)} in favour of the new group`)
        }
        await groupStore.undismiss(result.group.name)
        capabilityCache.clear()
        memberEffortCache.clear()
        groupCursors.clear()
        ctx.logger.info(`dsh-one-gateway: created model group ${JSON.stringify(result.group.name)} (${result.group.kind}, ${result.group.models.length} candidates, ${result.group.strategy}, retry429=${result.group.retry429})`)
        return ok({ group: result.group })
      }
      case 'updateGroup': {
        const id = typeof payload?.id === 'string' ? payload.id : ''
        if (id === '') return err('INVALID_REQUEST', 'updateGroup requires a group id')
        // Read BEFORE the update: trimming an AUTO group is a manual decision
        // the auto pass must not undo, so the name is dismissed. After the
        // update the old length is gone and the comparison would never fire.
        const beforeUpdate = Array.isArray(payload?.models) ? await groupStore.get(id) : undefined
        const result = await groupStore.update(id, {
          ...(Array.isArray(payload?.models) ? { models: payload.models } : {}),
          ...(typeof payload?.name === 'string' ? { name: payload.name } : {}),
          ...(typeof payload?.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
          ...(typeof payload?.strategy === 'string' ? { strategy: payload.strategy } : {}),
          ...(typeof payload?.retry429 === 'number' ? { retry429: payload.retry429 } : {}),
          ...(Array.isArray(payload?.stopped) ? { stopped: payload.stopped } : {}),
        })
        if (!result.ok) return err('INVALID_GROUP', result.error)
        if (beforeUpdate?.auto === true && payload.models.length < (beforeUpdate.models ?? []).length) {
          await groupStore.dismiss(beforeUpdate.name)
        }
        capabilityCache.clear()
        memberEffortCache.clear()
        // A rotation over a candidate list that just changed means nothing.
        groupCursors.clear()
        // Renaming or deleting a group can invalidate a composite that points
        // at it, so the change is reported rather than silently leaving a
        // dangling reference for the next request to trip over.
        const staleNow = await groupStore.all()
        const stale = staleNow.filter((group) => group.dangling.length > 0)
        if (stale.length > 0) {
          ctx.logger.warn(`dsh-one-gateway: ${stale.length} composite group(s) now reference a missing or non-model group: ${stale.map((group) => group.name).join(', ')}`)
        }
        // The scoreboard follows the group, not the name: a rename carries the
        // history over, and a changed candidate list drops only the members
        // that are gone. Editing a group is not evidence about its members, so
        // nothing here resets a counter.
        const renamed = typeof payload?.name === 'string' ? payload.name.trim() : undefined
        if (renamed !== undefined && renamed !== '' && renamed !== id) {
          stats.rename(id, renamed)
          statsStore?.renameGroup(id, renamed)
        }
        if (Array.isArray(payload?.models)) {
          stats.reconcile(renamed ?? id, payload.models)
          statsStore?.reconcileGroup(renamed ?? id, payload.models)
        }
        ctx.logger.info(`dsh-one-gateway: updated model group ${JSON.stringify(id)}`)
        return ok({ id })
      }
      case 'removeGroup': {
        const id = typeof payload?.id === 'string' ? payload.id : ''
        if (id === '') return err('INVALID_REQUEST', 'removeGroup requires a group id')
        // Deleting a group that a composite points at is allowed — refusing
        // would make an inner group undeletable, which is worse than a visible
        // stale reference. The composites are reported instead, and the page
        // marks them so the user can fix them.
        const before = await groupStore.all()
        const referrers = referrersOf(id, before)
        const wasAuto = before.find((group) => group.id === id)?.auto === true
        const removed = await groupStore.remove(id)
        if (!removed) return err('NOT_FOUND', 'no such group')
        if (wasAuto) await groupStore.dismiss(id)
        capabilityCache.clear()
        memberEffortCache.clear()
        groupCursors.delete(id)
        // The group is gone, so its scoreboard would never be read again.
        stats.forget(id)
        statsStore?.forgetGroup(id)
        if (referrers.length > 0) {
          ctx.logger.warn(`dsh-one-gateway: removed model group ${JSON.stringify(id)}, which ${referrers.length} composite group(s) still reference: ${referrers.join(', ')}`)
        }
        ctx.logger.info(`dsh-one-gateway: removed model group ${JSON.stringify(id)}`)
        return ok({ id, referrers })
      }
      case 'setPort': {
        // Persist the standalone listener port through the config editor so
        // the change survives restarts; the Loader restarts this plugin with
        // the new config, which rebinds the listener.
        const raw = payload?.port
        const port = raw === false || raw === null || raw === '' ? false : Number(raw)
        if (port !== false && (!Number.isInteger(port) || port < 0 || port > 65535)) {
          return err('INVALID_REQUEST', 'port must be false or an integer 0..65535')
        }
        const editor = ctx.get('configEditor')
        const entry = ctx.fiber?.entry
        if (editor === undefined || entry === undefined) {
          return err('UNAVAILABLE', 'config editor not available in this profile')
        }
        try {
          await editor.edit(entry, (current) => ({ ...current, lanPort: port }))
        } catch (error) {
          return err('CONFLICT', errorMessage(error))
        }
        return ok({ port })
      }
      case 'autoAlias': {
        // Default naming: first whitespace token of the display name, lower-
        // cased and sanitized to the alias grammar. A token claimed by several
        // models cannot be an alias (one name, one target), so those models
        // are merged into a group carrying that name instead — the group then
        // serves the name with failover across its members.
        const entries = (await listProviderModels(undefined)).filter((entry) => entry.provider !== RELAY_PROVIDER_ID)
        const byAlias = new Map()
        for (const entry of entries) {
          const display = String(entry.name ?? entry.rawId ?? entry.id)
          // Lower-cased before anything else: an auto name is always pure
          // lowercase, so the automatic pass and the dialog's generate button
          // produce the same name for the same model.
          let token = foldName(display).split(/\s+/)[0] ?? ''
          token = token.replace(/[^a-z0-9.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 64)
          if (!/^[a-z0-9]/.test(token)) continue
          const list = byAlias.get(token) ?? []
          if (!list.includes(entry.id)) list.push(entry.id)
          byAlias.set(token, list)
        }
        const createdAliases = []
        const createdGroups = []
        const skipped = []
        for (const [alias, targets] of byAlias) {
          // A name the user deleted stays deleted until they add it back.
          if (await aliasStore.isDismissed(alias)) { skipped.push(alias); continue }
          if (targets.length === 1) {
            if (await groupStore.get(alias) !== undefined) { skipped.push(alias); continue }
            const holder = await aliasStore.resolve(alias)
            if (holder !== undefined && holder !== targets[0]) {
              // Same name, another model: merge into a group of both, exactly
              // like a manual collision — never skip and never steal.
              const claimed = await claimName(alias, [holder, targets[0]], { auto: true })
              if (claimed.ok) {
                await aliasStore.remove(alias)
                createdGroups.push(alias)
              } else skipped.push(alias)
              continue
            }
            if (holder !== undefined) { skipped.push(alias); continue }
            const result = await aliasStore.set(alias, targets[0])
            if (result.ok) createdAliases.push(result.alias)
            else skipped.push(alias)
          } else {
            // Trimming an auto group is a manual decision the pass must not
            // undo, so a name dismissed as a GROUP is left alone even when it
            // now has several claimants.
            if (await groupStore.isDismissed(alias)) { skipped.push(alias); continue }
            const claimed = await claimName(alias, targets, { auto: true })
            if (claimed.ok) createdGroups.push(alias)
            else skipped.push(alias)
          }
        }
        catalog = { readAt: 0, models: [] }
        capabilityCache.clear()
        memberEffortCache.clear()
        groupCursors.clear()
        ctx.logger.info(`dsh-one-gateway: auto alias pass — +${createdAliases.length} aliases, +${createdGroups.length} groups, ${skipped.length} skipped`)
        return ok({ aliases: createdAliases, groups: createdGroups, skipped })
      }
      case 'setModelStopped': {
        const id = typeof payload?.id === 'string' ? payload.id.trim() : ''
        if (id === '') return err('INVALID_REQUEST', 'setModelStopped requires a model id')
        const stopped = payload?.stopped !== false
        if (stopped) modelStops.set(id, true)
        else modelStops.delete(id)
        await saveModelStops()
        catalog = { readAt: 0, models: [] }
        capabilityCache.clear()
        memberEffortCache.clear()
        groupCursors.clear()
        ctx.logger.info(`dsh-one-gateway: model ${JSON.stringify(id)} ${stopped ? 'stopped' : 'resumed'} for scheduling`)
        return ok({ id, stopped })
      }
      case 'setAliasEnabled': {
        const alias = typeof payload?.alias === 'string' ? payload.alias : ''
        if (alias === '') return err('INVALID_REQUEST', 'setAliasEnabled requires an alias')
        const enabled = payload?.enabled !== false
        const result = await aliasStore.setEnabled(alias, enabled)
        if (!result.ok) return err('NOT_FOUND', result.error)
        catalog = { readAt: 0, models: [] }
        capabilityCache.clear()
        memberEffortCache.clear()
        groupCursors.clear()
        ctx.logger.info(`dsh-one-gateway: alias ${JSON.stringify(alias)} ${enabled ? 'resumed' : 'stopped'} for scheduling`)
        return ok({ alias, enabled })
      }
      case 'setGroupMemberStopped': {
        const id = typeof payload?.id === 'string' ? payload.id : ''
        const model = typeof payload?.model === 'string' ? payload.model : ''
        if (id === '' || model === '') return err('INVALID_REQUEST', 'setGroupMemberStopped requires a group id and a model')
        const stopped = payload?.stopped === true
        const group = await groupStore.get(id)
        if (group === undefined) return err('NOT_FOUND', 'no such group')
        if (!(group.models ?? []).includes(model)) return err('INVALID_REQUEST', 'that model is not a member of this group')
        const next = (group.stopped ?? []).filter((entry) => entry !== model)
        if (stopped) next.push(model)
        const result = await groupStore.update(id, { stopped: next })
        if (!result.ok) return err('INVALID_REQUEST', result.error)
        catalog = { readAt: 0, models: [] }
        capabilityCache.clear()
        memberEffortCache.clear()
        groupCursors.clear()
        ctx.logger.info(`dsh-one-gateway: group ${JSON.stringify(id)} member ${JSON.stringify(model)} ${stopped ? 'stopped' : 'resumed'}`)
        return ok({ id, model, stopped })
      }
      case 'listAliases': {
        return ok({ aliases: await aliasStore.all(), aliasesFile: aliasStore.file })
      }
      case 'setAlias': {
        // Folded up front: a name is case-insensitive, so typing "GLM-5.3-Flash"
        // for an existing "glm-5.3-flash" must reach that same group instead of
        // creating a second, differently-cased name beside it.
        const alias = foldName(typeof payload?.alias === 'string' ? payload.alias : '')
        const target = typeof payload?.target === 'string' ? payload.target : ''
        if (target === '') return err('INVALID_REQUEST', 'setAlias requires a target model')

        /**
         * A name can only address one thing, so every model that claims a name
         * ends up in ONE group carrying it — whether the name was already a
         * group, already an alias held by another model, or free.
         *
         * The claim is unconditional on purpose. Deciding "nothing to do" from a
         * read and then doing nothing is what made a claim look like a save that
         * silently vanished: the alias existed, the model was never added.
         */
        const existingGroup = await groupStore.get(alias)
        if (existingGroup !== undefined) {
          if ((existingGroup.models ?? []).includes(target)) {
            return ok({ group: existingGroup, merged: false, reason: 'already-member' })
          }
          const claimed = await claimName(alias, [target])
          if (!claimed.ok) return err('INVALID_GROUP', claimed.error)
          capabilityCache.clear()
          memberEffortCache.clear()
          groupCursors.clear()
          catalog = { readAt: 0, models: [] }
          ctx.logger.info(`dsh-one-gateway: name ${JSON.stringify(alias)} now a group of ${claimed.group?.models?.length ?? 0} models`)
          return ok({ group: claimed.group, merged: true, reason: 'name-is-a-group' })
        }

        const holder = await aliasStore.resolve(alias)
        if (holder !== undefined && holder !== target) {
          // Two models, one name: promote the name to a group holding both, so
          // the claim adds this model instead of stealing the name from the
          // model that already answered to it.
          const claimed = await claimName(alias, [holder, target])
          if (!claimed.ok) {
            // The alias is untouched until the group exists, so a failure here
            // leaves the previous holder working exactly as before.
            return err('INVALID_GROUP', claimed.error)
          }
          // Only now is the alias retired: the group has taken the name over.
          await aliasStore.remove(alias)
          await groupStore.undismiss(alias)
          capabilityCache.clear()
          memberEffortCache.clear()
          groupCursors.clear()
          catalog = { readAt: 0, models: [] }
          ctx.logger.info(`dsh-one-gateway: alias name ${JSON.stringify(alias)} promoted to a group of ${claimed.group?.models?.length ?? 2} models`)
          return ok({ group: claimed.group, merged: true, reason: 'alias-collision' })
        }

        const result = await aliasStore.set(alias, target)
        if (!result.ok) return err('INVALID_ALIAS', result.error)
        // Explicit manual creation lifts any earlier dismissal.
        await aliasStore.undismiss(alias)
        catalog = { readAt: 0, models: [] }
        ctx.logger.info(`dsh-one-gateway: alias ${JSON.stringify(result.alias.alias)} -> ${JSON.stringify(result.alias.target)}`)
        return ok({ alias: result.alias, merged: false })
      }
      case 'removeAlias': {
        const alias = foldName(typeof payload?.alias === 'string' ? payload.alias : '')
        if (alias === '') return err('INVALID_REQUEST', 'removeAlias requires an alias')
        const removed = await aliasStore.remove(alias)
        if (!removed) return err('NOT_FOUND', 'no such alias')
        // Remember the deletion so the auto pass does not recreate it.
        await aliasStore.dismiss(alias)
        catalog = { readAt: 0, models: [] }
        ctx.logger.info(`dsh-one-gateway: removed alias ${JSON.stringify(alias)}`)
        return ok({ alias })
      }
      default:
        return err('UNKNOWN_ENDPOINT', `unknown action "${action}"`)
    }
  }

  // Default alias pass, once per activation. Delayed so provider adapters
  // that register after this plugin have published their catalogs; the wand
  // button on the models tab re-runs the same action on demand.
  if (resolved.autoAlias) {
    const timer = setTimeout(() => {
      void dispatch('autoAlias', {}).catch((error) => {
        ctx.logger.warn('dsh-one-gateway: auto alias pass failed')
        ctx.logger.warn(error)
      })
    }, 5000)
    ctx.effect(() => () => clearTimeout(timer))
  }

  /**
   * Mount the settings endpoint as an exact Fetch route under Connection's
   * shared `/api` prefix.
   *
   * Why a Fetch route rather than `connection.rpc.handle('/one-gateway')`:
   * a reverse-proxying gateway only forwards the request prefixes it knows
   * belong to DSH. `/api` is always one of them; a plugin-private channel is
   * not, so the browser's call would never arrive. The Fetch route also
   * inherits Connection's trust fence and browser authentication, so the
   * settings page is still reachable only from an authenticated DSH session.
   */
  ctx.inject(['connection', 'webServer'], (connectionCtx) => {
    const connection = connectionCtx.get('connection')
    if (connection === undefined) {
      ctx.logger.warn('dsh-one-gateway: connection service unavailable; the settings page cannot manage keys')
      return
    }
    Promise.resolve(connection.fetch.register({
      path: SETTINGS_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let envelope
        try {
          envelope = await request.json()
        } catch {
          return jsonResponse({ error: 'request body is not JSON' }, 400)
        }
        const rpcId = typeof envelope?.rpcId === 'string' ? envelope.rpcId : ''
        const payload = envelope?.payload
        const action = typeof payload?.action === 'string' ? payload.action : ''
        const result = await dispatch(action, payload)
        return jsonResponse({ type: 'server-response', rpcId, result })
      },
    })).catch((error) => {
      ctx.logger.warn('dsh-one-gateway: could not mount the settings endpoint')
      ctx.logger.warn(error)
    })
  })
}

/** One JSON response for the settings Fetch route. */
function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * Non-loopback IPv4 addresses this host currently has.
 *
 * Used only to show a ready-to-copy URL on the settings page. A machine can
 * have several (one per interface), and none of them is authoritative, so the
 * list is presented as candidates rather than as one "the" address.
 * @returns interface addresses in interface order.
 */
/**
 * Read the interface name owning the default IPv4 route, when one exists.
 *
 * This is the interface a LAN peer would actually reach, so its address is
 * ranked first. Read straight from `/proc/net/route` rather than shelling out
 * to `ip`, which may not exist and would be a per-render subprocess.
 * @returns the interface name, or undefined when it cannot be determined.
 */
function defaultRouteInterface() {
  let table
  try {
    table = readFileSync('/proc/net/route', 'utf8')
  } catch {
    return undefined
  }
  const lines = table.split('\n')
  for (const line of lines.slice(1)) {
    const fields = line.trim().split(/\s+/)
    // Destination 00000000 is the default route; its interface is column 0.
    if (fields.length >= 2 && fields[1] === '00000000' && fields[0] !== '') return fields[0]
  }
  return undefined
}

/**
 * Interface names that are almost never reachable from another LAN device.
 *
 * Docker, libvirt, and similar tooling create a bridge per network, each with
 * its own private address. On a typical NAS these outnumber the real interface
 * many times over, so they are excluded from the listed addresses rather than
 * merely sorted last: a wall of unreachable `172.17.0.1`-style entries is worse
 * than no list at all.
 *
 * Excluded rather than deleted outright — {@link lanAddresses} reports how many
 * were hidden, so an unusual setup where the only working address is on one of
 * these interfaces is still diagnosable instead of silently empty.
 */
const VIRTUAL_INTERFACE_PATTERN = /^(?:docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|wg|zt|tailscale|lo)/i

/**
 * IPv4 addresses worth offering to a LAN client, most useful first.
 *
 * Only interfaces a peer can plausibly reach are returned. The default-route
 * interface leads because that is the address another device on the network
 * should actually use; any remaining real interfaces follow.
 * @returns `{ addresses, hiddenCount }` — listed entries and how many virtual
 *   interface addresses were left out.
 */
function lanAddresses() {
  const defaultIface = defaultRouteInterface()
  const listed = []
  let hiddenCount = 0
  let interfaces
  try {
    interfaces = networkInterfaces()
  } catch {
    return { addresses: [], hiddenCount: 0 }
  }
  for (const [iface, addresses] of Object.entries(interfaces)) {
    const virtual = VIRTUAL_INTERFACE_PATTERN.test(iface)
    for (const entry of addresses ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      if (virtual) {
        hiddenCount += 1
        continue
      }
      if (listed.some((candidate) => candidate.address === entry.address)) continue
      listed.push({ address: entry.address, iface })
    }
  }
  listed.sort((a, b) => (a.iface === defaultIface ? 0 : 1) - (b.iface === defaultIface ? 0 : 1))
  return { addresses: listed, hiddenCount }
}

/** Success envelope for the settings RPC channel. */
function ok(value) {
  return { ok: true, value }
}

/** Failure envelope for the settings RPC channel. */
function err(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

/** Draining helper for the non-streaming path. */
async function accumulate(iterator, model) {
  let text = ''
  let reasoning = ''
  const toolCalls = []
  const byIndex = new Map()
  let usage
  let finishReason = 'stop'
  let error
  /** The raw DSH-spelled usage, merged field-max across frames — the stats
   * store reads THIS spelling; `usage` above is the OpenAI wire shape. */
  let rawUsage

  const consume = (chunk) => {
    switch (chunk.type) {
      case 'text-delta':
        text += chunk.text
        break
      case 'reasoning-delta':
        reasoning += chunk.text
        break
      case 'tool-call-delta': {
        let entry = byIndex.get(chunk.index)
        if (entry === undefined) {
          entry = { id: chunk.id === undefined || chunk.id === '' ? `call_${byIndex.size}` : chunk.id, name: '', arguments: '' }
          byIndex.set(chunk.index, entry)
          toolCalls.push(entry)
        }
        if (chunk.id !== undefined && chunk.id !== '') entry.id = chunk.id
        if (chunk.name !== undefined) entry.name = chunk.name
        entry.arguments += chunk.argumentsDelta
        break
      }
      case 'usage': {
        usage = toOpenAiUsage(chunk.usage, model)
        // Field-max merge the DSH-spelled frames for the stats store.
        if (rawUsage === undefined) rawUsage = {}
        for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'reasoningTokens']) {
          const value = chunk.usage?.[field]
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            rawUsage[field] = Math.max(rawUsage[field] ?? 0, Math.floor(value))
          }
        }
        break
      }
      case 'finish':
        finishReason = toOpenAiFinishReason(chunk.reason)
        if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
          error = chunkFailure(chunk.reason)
        }
        break
      default:
        break
    }
  }

  for (;;) {
    const current = await iterator.next()
    if (current.done === true) break
    consume(current.value)
  }
  return { text, reasoning, toolCalls, usage, rawUsage, finishReason, error }
}

export { resolveConfig }
