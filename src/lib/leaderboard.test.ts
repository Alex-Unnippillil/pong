import { describe, expect, it, vi } from 'vitest'

import {
  triggerLeaderboardFullRebuild,
  triggerLeaderboardRecalculation,
} from './leaderboard'
import { redis } from '@/lib/redis'

vi.mock('@/lib/redis', () => ({
  redis: { publish: vi.fn() },
}))

describe('leaderboard triggers', () => {
  it('publishes incremental recompute event', async () => {
    const publish = vi.mocked(redis.publish)
    await triggerLeaderboardRecalculation()
    expect(publish).toHaveBeenCalledWith('leaderboard:recalc', '')
  })

  it('publishes full rebuild event', async () => {
    const publish = vi.mocked(redis.publish)
    await triggerLeaderboardFullRebuild()
    expect(publish).toHaveBeenCalledWith('leaderboard:recalc', 'full')
  })
})
