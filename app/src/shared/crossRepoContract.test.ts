// @vitest-environment node

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { syncPushSchema } from './syncContract'

const fixture = JSON.parse(
  readFileSync(new URL('../test/fixtures/cross-repo-contract.json', import.meta.url), 'utf8')
) as {
  sync_push: {
    schema_version: number
    attendance_export: {
      groups: unknown[]
      members: unknown[]
      records: unknown[]
      sessions: unknown[]
      face_embeddings: unknown[]
    }
  }
}

describe('cross-repo sync contract fixture', () => {
  it('accepts the shared v2 Desktop snapshot shape', () => {
    const payload = syncPushSchema.parse(fixture.sync_push)

    expect(payload.schema_version).toBe(2)
    expect(payload.attendance_export).toMatchObject({
      groups: expect.arrayContaining([expect.objectContaining({ name: 'Morning Shift' })]),
      members: expect.arrayContaining([expect.objectContaining({ person_id: 'person-1' })]),
      records: expect.arrayContaining([expect.objectContaining({ timestamp_timezone: 'Asia/Manila' })]),
      sessions: expect.arrayContaining([expect.objectContaining({ visit_number: 1 })]),
      face_embeddings: expect.arrayContaining([expect.objectContaining({ embedding_dimension: 512 })])
    })
  })

  it('rejects unsupported sync protocol versions', () => {
    expect(() => syncPushSchema.parse({ ...fixture.sync_push, schema_version: 1 })).toThrow()
  })
})
