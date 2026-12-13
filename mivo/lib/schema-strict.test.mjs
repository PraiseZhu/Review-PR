// 交给 codex --output-schema 的答卷格式走严格结构化输出:每一层 properties 的每个键都必须写进 required,
// 且对象都要 additionalProperties:false,否则模型接口直接返回 400 invalid_json_schema(#291:核对员格式漏了 status,线上核对全挂)。
import test from 'node:test';
import assert from 'node:assert/strict';
import { VERIFY_SCHEMA } from './verify.mjs';
import { ANSWER_SCHEMA } from './report.mjs';

/** 逐层走 schema,返回不满足严格模式的位置。 */
function strictProblems(schema, path = '$') {
  if (!schema || typeof schema !== 'object') return [];
  const out = [];
  if (schema.properties) {
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    for (const key of Object.keys(schema.properties)) {
      if (!required.has(key)) out.push(`${path}.${key} 不在 required`);
      out.push(...strictProblems(schema.properties[key], `${path}.${key}`));
    }
    if (schema.additionalProperties !== false) out.push(`${path} 缺 additionalProperties:false`);
  }
  if (schema.items) out.push(...strictProblems(schema.items, `${path}[]`));
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    (schema[key] ?? []).forEach((sub, i) => out.push(...strictProblems(sub, `${path}.${key}[${i}]`)));
  }
  return out;
}

test('严格结构化输出:核对员答卷格式每一层的键都在 required 里', () => {
  assert.deepEqual(strictProblems(VERIFY_SCHEMA), []);
});

test('严格结构化输出:主审答卷格式每一层的键都在 required 里', () => {
  assert.deepEqual(strictProblems(ANSWER_SCHEMA), []);
});

test('检查函数本身能抓到漏写的 required(防止检查失效)', () => {
  const broken = { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'string' }, b: { type: 'string' } } };
  assert.deepEqual(strictProblems(broken), ['$.b 不在 required']);
});
