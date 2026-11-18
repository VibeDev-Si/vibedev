import { expect, it } from 'vitest'
import { createModelPins } from '../src/client/model-pins.ts'
import { routeKey } from '../src/client/picker-groups.ts'

it('restores personal favorites and preserves an intentionally empty list', () => {
  const values = new Map<string, string>()
  const storage = () => ({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
  })
  const regular = routeKey('vibedev-gateway', 'opus')
  const relay = routeKey('vibedev-relay', 'opus')
  const pins = createModelPins(storage)
  expect(pins.snapshot.getSnapshot()).toBeUndefined()
  pins.toggle(relay, [regular])
  expect(createModelPins(storage).snapshot.getSnapshot()).toEqual([regular, relay])
  pins.toggle(regular, [regular])
  pins.toggle(relay, [regular])
  expect(createModelPins(storage).snapshot.getSnapshot()).toEqual([])
})
