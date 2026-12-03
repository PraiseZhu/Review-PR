import assert from 'node:assert/strict'
import { afterEach, before, describe as nodeDescribe, test as nodeTest } from 'node:test'
import { format } from 'node:util'

export { afterEach, before as beforeAll }

function each(run, rows) {
  return (title, fn) => {
    for (const row of rows) {
      const args = Array.isArray(row) ? row : [row]
      let index = 0
      const name = title.replace(/%[sdijoOf]/g, (placeholder) => format(placeholder, args[index++]))
      run(name, () => fn(...args))
    }
  }
}

export function describe(title, fn) {
  return nodeDescribe(title, fn)
}
describe.each = (rows) => each(describe, rows)

export function test(title, fn, timeout) {
  return nodeTest(title, { timeout }, fn)
}
test.each = (rows) => each(test, rows)
test.skipIf = (skip) => {
  const run = (title, fn, timeout) => nodeTest(title, { skip, timeout }, fn)
  run.each = (rows) => each(run, rows)
  return run
}

const partial = Symbol('partial')

function equal(actual, expected) {
  if (expected?.[partial]) {
    assert.partialDeepStrictEqual(actual, expected[partial])
  } else if (Array.isArray(expected) && expected.some((item) => item?.[partial])) {
    assert.ok(Array.isArray(actual))
    assert.equal(actual.length, expected.length)
    expected.forEach((item, index) => equal(actual[index], item))
  } else {
    assert.deepStrictEqual(actual, expected)
  }
}

export function expect(actual) {
  return {
    toBe: (expected) => assert.strictEqual(actual, expected),
    toEqual: (expected) => equal(actual, expected),
    toMatchObject: (expected) => assert.partialDeepStrictEqual(actual, expected),
    toHaveLength: (expected) => assert.strictEqual(actual.length, expected),
    toContain: (expected) => assert.ok(actual.includes(expected), format('%o does not contain %o', actual, expected)),
    toMatch: (expected) => assert.match(actual, expected),
    toBeNull: () => assert.strictEqual(actual, null),
    toBeUndefined: () => assert.strictEqual(actual, undefined),
    toBeGreaterThanOrEqual: (expected) => assert.ok(actual >= expected, format('%o < %o', actual, expected)),
    toBeLessThan: (expected) => assert.ok(actual < expected, format('%o >= %o', actual, expected)),
    toBeLessThanOrEqual: (expected) => assert.ok(actual <= expected, format('%o > %o', actual, expected)),
    toHaveProperty: (key) => assert.ok(key in actual, format('%o has no property %o', actual, key)),
    toThrow: (expected) => expected === undefined ? assert.throws(actual) : assert.throws(actual, expected[partial] ?? expected),
    not: {
      toBe: (expected) => assert.notStrictEqual(actual, expected),
      toContain: (expected) => assert.ok(!actual.includes(expected), format('%o contains %o', actual, expected)),
      toHaveProperty: (key) => assert.ok(!(key in actual), format('%o has property %o', actual, key)),
      toThrow: () => assert.doesNotThrow(actual),
    },
  }
}
expect.objectContaining = (shape) => ({ [partial]: shape })
