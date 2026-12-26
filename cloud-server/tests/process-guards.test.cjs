'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');

const guards = JSON.stringify(path.resolve(__dirname, '../process-guards'));

function run(body, graceMs = 5000) {
  const code = `const stop = async reason => { ${body.stop} };
    require(${guards}).installProcessGuards({ stop, graceMs: ${graceMs} });
    setInterval(() => {}, 1000); ${body.fail}`;
  return spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 20_000 });
}

test('an exception nobody handled is recorded, stops in order and exits with code 1', () => {
  const out = run({ stop: "console.log('stopped ' + reason); process.exit();",
    fail: "setTimeout(() => { throw Object.assign(new Error('boom for a@b.test'), { code: 'BOOM' }); }, 1);" });
  assert.equal(out.status, 1);
  assert.match(out.stdout, /stopped UNCAUGHT_EXCEPTION/);
  const entry = JSON.parse(out.stderr.trim().slice('[error] '.length));
  assert.deepEqual([entry.area, entry.event, entry.code, entry.message], ['process', 'UNCAUGHT_EXCEPTION', 'BOOM', 'boom for <email>']);
});

test('a rejection nobody handled does the same once, and a stop that hangs does not keep the process alive', () => {
  const out = run({ stop: "console.log('stopping'); await new Promise(() => {});",
    fail: "Promise.reject(new Error('first')); setTimeout(() => Promise.reject(new Error('second')), 20);" }, 300);
  assert.equal(out.status, 1);
  assert.equal(out.stdout.match(/stopping/g).length, 1);
  assert.match(out.stderr, /first[^]*UNHANDLED_REJECTION[^]*second/);
});
