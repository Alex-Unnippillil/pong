import { redis } from '@/lib/redis'

export function triggerLeaderboardRecalculation() {
  if (!redis) {
    return
  }

  return redis.publish('leaderboard:recalc', '')
}

export function triggerLeaderboardFullRebuild() {
  if (!redis) {
    return
  }

  return redis.publish('leaderboard:recalc', 'full')
}
