import { env } from '@/lib/env.server'
import { prisma } from '@/lib/prisma'
import { redis } from '@/lib/redis'
import * as Sentry from '@sentry/node'

interface Stats {
  elo: number
  wins: number
  losses: number
  streak: number
}

const WORKER_NAME = 'leaderboard'
const FULL_REBUILD_MESSAGE = 'full'
const FULL_REBUILD_INTERVAL_MS = env.LEADERBOARD_FULL_REBUILD_INTERVAL_MS

interface MatchRecord {
  id: string
  p1Id: string
  p2Id: string | null
  winnerId: string | null
  endedAt: Date | null
}

interface Checkpoint {
  lastProcessedEndedAt: Date | null
  lastProcessedMatchId: string | null
}

interface RunMetrics {
  mode: 'incremental' | 'full'
  matchesProcessed: number
  checkpoint: Checkpoint
  processingLagMs: number
  durationMs: number
}

interface AnalyticsGlobal {
  Sentry?: {
    captureException: (
      err: unknown,
      options?: { extra?: Record<string, unknown> },
    ) => void
  }
  posthog?: {
    capture: (data: {
      distinctId: string
      event: string
      properties: Record<string, unknown>
    }) => void
  }
}

if (env.SENTRY_DSN) {
  Sentry.init({ dsn: env.SENTRY_DSN })
  ;(globalThis as AnalyticsGlobal).Sentry = Sentry
}

function reportError(err: unknown, context?: Record<string, unknown>) {
  const g = globalThis as AnalyticsGlobal
  if (g.Sentry?.captureException) {
    g.Sentry.captureException(err, { extra: context })
  }
  if (g.posthog?.capture) {
    g.posthog.capture({
      distinctId: 'leaderboard-worker',
      event: 'leaderboard_recalc_error',
      properties: { ...context, error: (err as Error).message },
    })
  }
}

function applyMatchResult(stats: Map<string, Stats>, m: MatchRecord) {
  if (!m.p2Id) return

  const get = (id: string): Stats => {
    let s = stats.get(id)
    if (!s) {
      s = { elo: 1000, wins: 0, losses: 0, streak: 0 }
      stats.set(id, s)
    }
    return s
  }

  const p1 = get(m.p1Id)
  const p2 = get(m.p2Id)

  const expected1 = 1 / (1 + 10 ** ((p2.elo - p1.elo) / 400))
  const expected2 = 1 / (1 + 10 ** ((p1.elo - p2.elo) / 400))
  const score1 = m.winnerId === m.p1Id ? 1 : 0
  const score2 = m.winnerId === m.p2Id ? 1 : 0
  const K = 32

  p1.elo = Math.round(p1.elo + K * (score1 - expected1))
  p2.elo = Math.round(p2.elo + K * (score2 - expected2))

  if (score1 === 1) {
    p1.wins++
    p2.losses++
    p1.streak = p1.streak >= 0 ? p1.streak + 1 : 1
    p2.streak = p2.streak <= 0 ? p2.streak - 1 : -1
  } else {
    p1.losses++
    p2.wins++
    p1.streak = p1.streak <= 0 ? p1.streak - 1 : -1
    p2.streak = p2.streak >= 0 ? p2.streak + 1 : 1
  }
}

async function loadCheckpoint(): Promise<Checkpoint> {
  const checkpoint = await prisma.workerCheckpoint.findUnique({
    where: { worker: WORKER_NAME },
  })

  return {
    lastProcessedEndedAt: checkpoint?.lastProcessedEndedAt ?? null,
    lastProcessedMatchId: checkpoint?.lastProcessedMatchId ?? null,
  }
}

async function persistCheckpoint(checkpoint: Checkpoint) {
  await prisma.workerCheckpoint.upsert({
    where: { worker: WORKER_NAME },
    update: checkpoint,
    create: {
      worker: WORKER_NAME,
      ...checkpoint,
    },
  })
}

function getLagMs(lastEndedAt: Date | null): number {
  if (!lastEndedAt) {
    return 0
  }

  return Math.max(0, Date.now() - lastEndedAt.getTime())
}

async function rebuildLeaderboard(): Promise<RunMetrics> {
  const start = Date.now()
  const matches = await prisma.match.findMany({
    where: {
      endedAt: { not: null },
      p2Id: { not: null },
      winnerId: { not: null },
    },
    select: { id: true, p1Id: true, p2Id: true, winnerId: true, endedAt: true },
    orderBy: [{ endedAt: 'asc' }, { id: 'asc' }],
  })

  const stats = new Map<string, Stats>()
  for (const match of matches) {
    applyMatchResult(stats, match)
  }

  await prisma.$transaction([
    prisma.leaderboard.deleteMany(),
    ...Array.from(stats.entries()).map(([userId, s]) =>
      prisma.leaderboard.create({
        data: {
          userId,
          elo: Math.round(s.elo),
          wins: s.wins,
          losses: s.losses,
          streak: s.streak > 0 ? s.streak : 0,
        },
      }),
    ),
  ])

  const lastMatch = matches.at(-1)
  const checkpoint: Checkpoint = {
    lastProcessedEndedAt: lastMatch?.endedAt ?? null,
    lastProcessedMatchId: lastMatch?.id ?? null,
  }

  await persistCheckpoint(checkpoint)

  return {
    mode: 'full',
    matchesProcessed: matches.length,
    checkpoint,
    processingLagMs: getLagMs(checkpoint.lastProcessedEndedAt),
    durationMs: Date.now() - start,
  }
}

async function processIncrementalMatches(): Promise<RunMetrics> {
  const start = Date.now()
  const checkpoint = await loadCheckpoint()

  const matches = await prisma.match.findMany({
    where: {
      endedAt: { not: null },
      p2Id: { not: null },
      winnerId: { not: null },
      OR: [
        checkpoint.lastProcessedEndedAt
          ? {
              endedAt: { gt: checkpoint.lastProcessedEndedAt },
            }
          : undefined,
        checkpoint.lastProcessedEndedAt && checkpoint.lastProcessedMatchId
          ? {
              endedAt: checkpoint.lastProcessedEndedAt,
              id: { gt: checkpoint.lastProcessedMatchId },
            }
          : undefined,
        !checkpoint.lastProcessedEndedAt
          ? {
              endedAt: { not: null },
            }
          : undefined,
      ].filter((clause): clause is NonNullable<typeof clause> =>
        Boolean(clause),
      ),
    },
    select: { id: true, p1Id: true, p2Id: true, winnerId: true, endedAt: true },
    orderBy: [{ endedAt: 'asc' }, { id: 'asc' }],
  })

  for (const match of matches) {
    if (!match.p2Id || !match.endedAt || !match.winnerId) continue

    const existing = await prisma.leaderboard.findMany({
      where: { userId: { in: [match.p1Id, match.p2Id] } },
      select: {
        userId: true,
        elo: true,
        wins: true,
        losses: true,
        streak: true,
      },
    })

    const stats = new Map<string, Stats>()
    for (const row of existing) {
      stats.set(row.userId, {
        elo: row.elo,
        wins: row.wins,
        losses: row.losses,
        streak: row.streak,
      })
    }

    applyMatchResult(stats, match)

    await prisma.$transaction(
      Array.from(stats.entries()).map(([userId, s]) =>
        prisma.leaderboard.upsert({
          where: { userId },
          update: {
            elo: Math.round(s.elo),
            wins: s.wins,
            losses: s.losses,
            streak: s.streak > 0 ? s.streak : 0,
          },
          create: {
            userId,
            elo: Math.round(s.elo),
            wins: s.wins,
            losses: s.losses,
            streak: s.streak > 0 ? s.streak : 0,
          },
        }),
      ),
    )
  }

  const lastMatch = matches.at(-1)
  const nextCheckpoint: Checkpoint = {
    lastProcessedEndedAt:
      lastMatch?.endedAt ?? checkpoint.lastProcessedEndedAt ?? null,
    lastProcessedMatchId:
      lastMatch?.id ?? checkpoint.lastProcessedMatchId ?? null,
  }

  if (matches.length > 0) {
    await persistCheckpoint(nextCheckpoint)
  }

  return {
    mode: 'incremental',
    matchesProcessed: matches.length,
    checkpoint: nextCheckpoint,
    processingLagMs: getLagMs(nextCheckpoint.lastProcessedEndedAt),
    durationMs: Date.now() - start,
  }
}

function logRunMetrics(metrics: RunMetrics) {
  console.log('Leaderboard run complete', {
    mode: metrics.mode,
    matchesProcessed: metrics.matchesProcessed,
    durationMs: metrics.durationMs,
    processingLagMs: metrics.processingLagMs,
    lastProcessedEndedAt: metrics.checkpoint.lastProcessedEndedAt,
    lastProcessedMatchId: metrics.checkpoint.lastProcessedMatchId,
  })
}

async function run(mode: 'incremental' | 'full') {
  const metrics =
    mode === 'full'
      ? await rebuildLeaderboard()
      : await processIncrementalMatches()
  logRunMetrics(metrics)
}

async function main() {
  if (!redis) {
    console.warn('Redis not configured, exiting leaderboard worker')
    return
  }

  try {
    await run('incremental')
  } catch (err) {
    console.error('Failed to process incremental leaderboard run', err)
    reportError(err, { mode: 'incremental' })
  }

  const sub = await redis.subscribe('leaderboard:recalc')
  console.log('Subscribed to leaderboard:recalc')

  if (FULL_REBUILD_INTERVAL_MS > 0) {
    setInterval(() => {
      run('full').catch((err) => {
        console.error('Failed scheduled full leaderboard rebuild', err)
        reportError(err, { mode: 'full', trigger: 'schedule' })
      })
    }, FULL_REBUILD_INTERVAL_MS)
    console.log('Scheduled full leaderboard rebuild', {
      everyMs: FULL_REBUILD_INTERVAL_MS,
    })
  }

  sub.on('message', async (_, message) => {
    const mode = message === FULL_REBUILD_MESSAGE ? 'full' : 'incremental'
    try {
      await run(mode)
    } catch (err) {
      console.error('Failed leaderboard run', { mode, message }, err)
      reportError(err, { mode, message })
    }
  })
}

if (process.env.NODE_ENV !== 'test') {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}

export {
  applyMatchResult,
  processIncrementalMatches,
  rebuildLeaderboard,
  loadCheckpoint,
  persistCheckpoint,
}
