import { describe, it } from 'vitest'

Object.assign(globalThis, { describe, it })

await Promise.all([
  import('../.anti-slop-plugin/rules/no-array-filter-map.test.ts'),
  import('../.anti-slop-plugin/rules/no-chained-type-assertions.test.ts'),
  import('../.anti-slop-plugin/rules/no-conditional-empty-object-spread.test.ts'),
  import('../.anti-slop-plugin/rules/no-known-value-widening.test.ts'),
  import('../.anti-slop-plugin/rules/no-module-mocking.test.ts'),
  import('../.anti-slop-plugin/rules/no-object-parameters.test.ts'),
  import('../.anti-slop-plugin/rules/no-reduce-accumulator-copy.test.ts'),
  import('../.anti-slop-plugin/rules/no-reflect-apply.test.ts'),
  import('../.anti-slop-plugin/rules/no-reflect-get.test.ts'),
  import('../.anti-slop-plugin/rules/no-runtime-typeof.test.ts'),
  import('../.anti-slop-plugin/rules/no-shape-in-symbol-names.test.ts'),
  import('../.anti-slop-plugin/rules/no-unknown-parameters.test.ts'),
  import('../.anti-slop-plugin/rules/no-unknown-returns.test.ts'),
  import('../.anti-slop-plugin/rules/no-unknown-type-aliases.test.ts'),
  import('../.anti-slop-plugin/rules/no-unsafe-dictionary-type.test.ts'),
  import('../.anti-slop-plugin/rules/no-widen-then-assert.test.ts'),
  import('../.anti-slop-plugin/rules/require-readable-spacing-cli.test.ts'),
  import('../.anti-slop-plugin/rules/require-readable-spacing.test.ts'),
  import('../.anti-slop-plugin/rules/require-safety-comment-for-type-assertion.test.ts')
])
