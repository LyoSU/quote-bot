import { describe, it, expect, vi } from 'vitest'
import { Composer } from 'grammy'
import { Types } from 'mongoose'

vi.mock('../../db/models', () => ({ Quote: { findOneAndUpdate: vi.fn() } }))
import { Quote } from '../../db/models'
import type { BotContext } from '../../core/types'
import { buildVoteUpdate, ensureVotes, registerRate } from './rate'

describe('ensureVotes', () => {
  it('defaults to empty 👍/👎 buckets for a quote without rate data', () => {
    const v = ensureVotes({ rate: undefined })
    expect(v.map((r) => r.name)).toEqual(['👍', '👎'])
  })
})

// ---------------------------------------------------------------------------
// buildVoteUpdate produces a MongoDB aggregation-pipeline update. There is no
// in-memory Mongo in this suite, so we evaluate the pipeline with a tiny
// interpreter covering exactly the operators it emits. This proves the update
// derives its result from the *live* `rate.votes` field (the whole point of the
// atomic rewrite) and matches applyVote's toggle semantics.
// ---------------------------------------------------------------------------

type Vars = Record<string, unknown>
type Doc = Record<string, unknown>

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/** Resolves a dotted field path, mapping over arrays like MongoDB does. */
function getField(val: unknown, segs: string[]): unknown {
  if (segs.length === 0) return val
  if (Array.isArray(val)) return val.map((v) => getField(v, segs))
  if (!isRecord(val)) return undefined
  const [head, ...rest] = segs
  return getField(val[head!], rest)
}

function evalExpr(expr: unknown, root: unknown, vars: Vars): unknown {
  if (expr instanceof Types.ObjectId) return expr
  if (Array.isArray(expr)) return expr.map((e) => evalExpr(e, root, vars))
  if (typeof expr === 'string') {
    if (expr.startsWith('$$')) return getField(vars, expr.slice(2).split('.'))
    if (expr.startsWith('$')) return getField(root, expr.slice(1).split('.'))
    return expr
  }
  if (!isRecord(expr)) return expr

  const keys = Object.keys(expr)
  if (keys.length === 1 && keys[0]!.startsWith('$')) {
    const op = keys[0]!
    const arg = expr[op]
    const args = Array.isArray(arg) ? arg : [arg]
    switch (op) {
      case '$ifNull': {
        const va = evalExpr(args[0], root, vars)
        return va === null || va === undefined ? evalExpr(args[1], root, vars) : va
      }
      case '$arrayElemAt': {
        const arr = evalExpr(args[0], root, vars)
        return Array.isArray(arr) ? arr[args[1] as number] : undefined
      }
      case '$filter': {
        const { input, as, cond } = arg as { input: unknown; as: string; cond: unknown }
        const arr = evalExpr(input, root, vars)
        return Array.isArray(arr) ? arr.filter((el) => Boolean(evalExpr(cond, root, { ...vars, [as]: el }))) : []
      }
      case '$map': {
        const { input, as, in: inE } = arg as { input: unknown; as: string; in: unknown }
        const arr = evalExpr(input, root, vars)
        return Array.isArray(arr) ? arr.map((el) => evalExpr(inE, root, { ...vars, [as]: el })) : []
      }
      case '$in': {
        const needle = evalExpr(args[0], root, vars)
        const arr = evalExpr(args[1], root, vars)
        return Array.isArray(arr) && arr.some((x) => x === needle)
      }
      case '$ne':
        return evalExpr(args[0], root, vars) !== evalExpr(args[1], root, vars)
      case '$toString':
        return String(evalExpr(arg, root, vars))
      case '$concatArrays':
        return args.reduce<unknown[]>((acc, p) => {
          const v = evalExpr(p, root, vars)
          return acc.concat(Array.isArray(v) ? v : [v])
        }, [])
      case '$cond':
        return Boolean(evalExpr(args[0], root, vars))
          ? evalExpr(args[1], root, vars)
          : evalExpr(args[2], root, vars)
      case '$and':
        return args.every((e) => Boolean(evalExpr(e, root, vars)))
      case '$not':
        return !evalExpr(args[0], root, vars)
      case '$size': {
        const arr = evalExpr(arg, root, vars)
        return Array.isArray(arr) ? arr.length : 0
      }
      case '$subtract':
        return (evalExpr(args[0], root, vars) as number) - (evalExpr(args[1], root, vars) as number)
      default:
        throw new Error(`unhandled operator ${op}`)
    }
  }

  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(expr)) out[k] = evalExpr(v, root, vars)
  return out
}

/** Runs buildVoteUpdate's single `$set` stage against `doc`, returning the new doc. */
function applyPipeline(doc: Doc, userId: Types.ObjectId | string, rateName: string): Doc {
  const stage = buildVoteUpdate(userId, rateName)[0] as { $set: Record<string, unknown> }
  const rate: Record<string, unknown> = isRecord(doc.rate) ? { ...doc.rate } : {}
  for (const [key, exprValue] of Object.entries(stage.$set)) {
    const field = key.replace(/^rate\./, '')
    rate[field] = evalExpr(exprValue, doc, {})
  }
  return { ...doc, rate }
}

const bucketVotes = (doc: Doc, i: number): unknown[] =>
  ((doc.rate as { votes: { vote: unknown[] }[] }).votes[i]?.vote ?? []) as unknown[]

describe('buildVoteUpdate (pipeline semantics)', () => {
  const emptyDoc = (): Doc => ({ rate: { votes: [{ name: '👍', vote: [] }, { name: '👎', vote: [] }] } })

  it('records a new vote and stores it as an ObjectId', () => {
    const id = new Types.ObjectId()
    const doc = applyPipeline(emptyDoc(), id, '👍')
    expect(bucketVotes(doc, 0)).toHaveLength(1)
    expect(bucketVotes(doc, 0)[0]).toBeInstanceOf(Types.ObjectId)
    expect((doc.rate as { score: number }).score).toBe(1)
  })

  it('retracts the vote when the same bucket is tapped again', () => {
    const id = new Types.ObjectId()
    const doc = applyPipeline(applyPipeline(emptyDoc(), id, '👍'), id, '👍')
    expect(bucketVotes(doc, 0)).toHaveLength(0)
    expect((doc.rate as { score: number }).score).toBe(0)
  })

  it('moves a vote from 👍 to 👎', () => {
    const id = new Types.ObjectId()
    const doc = applyPipeline(applyPipeline(emptyDoc(), id, '👍'), id, '👎')
    expect(bucketVotes(doc, 0)).toHaveLength(0)
    expect(bucketVotes(doc, 1)).toHaveLength(1)
    expect((doc.rate as { score: number }).score).toBe(-1)
  })

  it('matches legacy string-stored ids', () => {
    const id = new Types.ObjectId()
    const doc: Doc = { rate: { votes: [{ name: '👍', vote: [id.toString()] }, { name: '👎', vote: [] }] } }
    const after = applyPipeline(doc, id, '👍')
    expect(bucketVotes(after, 0)).toHaveLength(0)
  })

  it('repairs missing rate.votes in place (like ensureVotes)', () => {
    const id = new Types.ObjectId()
    const doc = applyPipeline({ rate: {} }, id, '👍')
    expect((doc.rate as { votes: { name: string }[] }).votes.map((v) => v.name)).toEqual(['👍', '👎'])
    expect(bucketVotes(doc, 0)).toHaveLength(1)
  })

  it('composes concurrent votes instead of clobbering (the lost-update fix)', () => {
    const a = new Types.ObjectId()
    const b = new Types.ObjectId()
    // Serialized server-side execution: B derives from the doc A already wrote.
    const doc = applyPipeline(applyPipeline(emptyDoc(), a, '👍'), b, '👍')
    expect(bucketVotes(doc, 0)).toHaveLength(2)
    expect((doc.rate as { score: number }).score).toBe(2)
  })
})

describe('rate handler', () => {
  const quoteId = new Types.ObjectId()
  const userId = new Types.ObjectId()
  const lean = (value: unknown) => ({ lean: () => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value)) })
  const tap = async (data: string) => {
    const answerCallbackQuery = vi.fn(async () => true)
    const editMessageReplyMarkup = vi.fn(async () => true)
    const callbackQuery = { id: '1', data, chat_instance: '1', from: { id: 1 } }
    const ctx = {
      update: { update_id: 1, callback_query: callbackQuery },
      callbackQuery,
      user: { _id: userId },
      me: { username: 'bot' },
      t: (k: string) => k,
      answerCallbackQuery,
      editMessageReplyMarkup,
    } as unknown as BotContext
    const composer = new Composer<BotContext>()
    registerRate(composer)
    await composer.middleware()(ctx, async () => {})
    return { answerCallbackQuery, editMessageReplyMarkup }
  }
  const stored = (up: unknown[]) => ({ _id: quoteId, rate: { votes: [{ name: '👍', vote: up }, { name: '👎', vote: [] }], score: up.length } })

  it('a failed vote write shows no success toast and leaves the keyboard alone', async () => {
    vi.mocked(Quote.findOneAndUpdate).mockReturnValue(lean(new Error('write failed')) as never)
    const { answerCallbackQuery, editMessageReplyMarkup } = await tap(`irate:${quoteId}:👍`)
    expect(answerCallbackQuery).toHaveBeenCalledWith()
    expect(editMessageReplyMarkup).not.toHaveBeenCalled()
  })

  it('derives the toast and counts from the committed document', async () => {
    vi.mocked(Quote.findOneAndUpdate).mockReturnValue(lean(stored([userId])) as never)
    const { answerCallbackQuery, editMessageReplyMarkup } = await tap(`irate:${quoteId}:👍`)
    expect(answerCallbackQuery).toHaveBeenCalledWith({ text: 'rate-vote-rated' })
    expect(JSON.stringify(editMessageReplyMarkup.mock.calls[0])).toContain('👍 1')
  })
})
