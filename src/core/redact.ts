/**
 * Bot tokens look like `123456789:AA…` and ride inside Bot API URLs
 * (`…/bot<TOKEN>/method`, `…/file/bot<TOKEN>/path`). A network error message
 * can embed such a URL, so anything that reaches a log line (or the owner's
 * chat) goes through {@link redactSecrets} first.
 */
const TOKEN_RE = /\d{6,12}:[A-Za-z0-9_-]{30,}/g

export function redactSecrets(text: string): string {
  return text.replace(TOKEN_RE, '<redacted>')
}

/** Redacts every string inside an arbitrary log payload (Errors become plain objects). */
export function redactDeep(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactSecrets(value)
  if (value === null || typeof value !== 'object' || depth > 6) return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1, seen))
  if (value instanceof Error) {
    // Keep the prototype so the logger's error serializer still recognises it.
    // Except a DOMException (fetch abort/timeout): its prototype getters throw on
    // anything but a real instance, which crashed the serializer mid-log.
    const dom = value instanceof DOMException
    const out: Error = Object.create(dom ? Error.prototype : Object.getPrototypeOf(value))
    // Configurable: an own enumerable `message`/`stack`/`name` (node-fetch's
    // FetchError does `this.message = …`) comes round again in the loop below.
    const set = (k: string, v: unknown, enumerable: boolean) =>
      Object.defineProperty(out, k, { value: v, enumerable, writable: true, configurable: true })
    if (dom) set('name', value.name, true)
    set('message', redactSecrets(value.message), false)
    if (value.stack) set('stack', redactSecrets(value.stack), false)
    for (const [k, v] of Object.entries(value)) {
      // An enumerable own `cause` (`this.cause = …`) is copied once, below.
      if (k !== 'cause') set(k, redactDeep(v, depth + 1, seen), true)
    }
    if (value.cause !== undefined) set('cause', redactDeep(value.cause, depth + 1, seen), false)
    return out
  }
  // Class instances (Date, Map, Mongoose docs…) would lose their shape as plain copies
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, depth + 1, seen)
  return out
}
