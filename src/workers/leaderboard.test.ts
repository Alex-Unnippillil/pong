import { beforeEach, describe, expect, it, vi } from 'vitest'

type MatchRow = {
  id: string
  p1Id: string
  p2Id: string | null
  winnerId: string | null
  endedAt: Date | null
}

type LeaderboardRow = {
  userId: string
  elo: number
  wins: number
  losses: number
  streak: number
}

const state: {
  matches: MatchRow[]
  leaderboard: Map<string, LeaderboardRow>
  checkpoint: {
    worker: string
    lastProcessedEndedAt: Date | null
    lastProcessedMatchId: string | null
  } | null
} = {
  matches: [],
  leaderboard: new Map(),
  checkpoint: null,
}

function filterMatches(where: any) {
  let rows = state.matches.filter((m) => m.endedAt && m.p2Id && m.winnerId)
  const clauses = where?.OR ?? []
  if (clauses.length === 0) return rows

  rows = rows.filter((m) =>
    clauses.some((clause: any) => {
      if (clause.endedAt?.gt) {
        return (m.endedAt as Date).getTime() > clause.endedAt.gt.getTime()
      }
      if (clause.endedAt && clause.id?.gt) {
        return (
          (m.endedAt as Date).getTime() === clause.endedAt.getTime() &&
          m.id > clause.id.gt
        )
      }
      if (clause.endedAt?.not === null) return true
      return false
    }),
  )

  return rows
}

vi.mock('@/lib/prisma', () => ({
  prisma: {
    match: {
      findMany: vi.fn(async ({ where }: any) =>
        filterMatches(where).sort((a, b) => {
          const d =
            (a.endedAt as Date).getTime() - (b.endedAt as Date).getTime()
          return d === 0 ? a.id.localeCompare(b.id) : d
        }),
      ),
    },
    leaderboard: {
      findMany: vi.fn(async ({ where }: any) =>
        (where?.userId?.in ?? [])
          .map((id: string) => state.leaderboard.get(id))
          .filter(Boolean),
      ),
      upsert: vi.fn(async ({ where, update, create }: any) => {
        const existing = state.leaderboard.get(where.userId)
        state.leaderboard.set(
          where.userId,
          existing ? { ...existing, ...update } : create,
        )
      }),
      create: vi.fn(async ({ data }: any) => {
        state.leaderboard.set(data.userId, data)
      }),
      deleteMany: vi.fn(async () => {
        state.leaderboard.clear()
      }),
    },
    workerCheckpoint: {
      findUnique: vi.fn(async () => state.checkpoint),
      upsert: vi.fn(async ({ create, update }: any) => {
        state.checkpoint = state.checkpoint
          ? { ...state.checkpoint, ...update }
          : create
      }),
    },
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  },
}))

vi.mock('@/lib/redis', () => ({ redis: null }))
vi.mock('@/lib/env.server', () => ({
  env: {
    SENTRY_DSN: undefined,
    LEADERBOARD_FULL_REBUILD_INTERVAL_MS: 0,
  },
}))

describe('leaderboard worker incremental processing', () => {
  beforeEach(() => {
    state.matches = []
    state.leaderboard = new Map()
    state.checkpoint = null
  })

  it('processes only new matches after checkpoint', async () => {
    const t1 = new Date('2026-01-01T00:00:00.000Z')
    const t2 = new Date('2026-01-01T00:10:00.000Z')
    const t3 = new Date('2026-01-01T00:20:00.000Z')

    state.matches = [
      { id: 'm1', p1Id: 'u1', p2Id: 'u2', winnerId: 'u1', endedAt: t1 },
      { id: 'm2', p1Id: 'u1', p2Id: 'u2', winnerId: 'u2', endedAt: t2 },
      { id: 'm3', p1Id: 'u1', p2Id: 'u2', winnerId: 'u1', endedAt: t3 },
    ]

    const { processIncrementalMatches } = await import('./leaderboard')

    const first = await processIncrementalMatches()
    expect(first.matchesProcessed).toBe(3)
    expect(state.checkpoint?.lastProcessedMatchId).toBe('m3')

    const second = await processIncrementalMatches()
    expect(second.matchesProcessed).toBe(0)

    state.matches.push({
      id: 'm4',
      p1Id: 'u2',
      p2Id: 'u1',
      winnerId: 'u2',
      endedAt: new Date('2026-01-01T00:30:00.000Z'),
    })

    const third = await processIncrementalMatches()
    expect(third.matchesProcessed).toBe(1)
    expect(state.checkpoint?.lastProcessedMatchId).toBe('m4')
  })

  it('recovers from persisted checkpoint after restart', async () => {
    const endedAt = new Date('2026-01-01T00:00:00.000Z')
    state.matches = [
      { id: 'm1', p1Id: 'u1', p2Id: 'u2', winnerId: 'u1', endedAt },
      { id: 'm2', p1Id: 'u1', p2Id: 'u2', winnerId: 'u2', endedAt },
    ]
    state.checkpoint = {
      worker: 'leaderboard',
      lastProcessedEndedAt: endedAt,
      lastProcessedMatchId: 'm1',
    }

    const { processIncrementalMatches } = await import('./leaderboard')
    const result = await processIncrementalMatches()

    expect(result.matchesProcessed).toBe(1)
    expect(state.checkpoint?.lastProcessedMatchId).toBe('m2')
  })
})
