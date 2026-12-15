import assert from 'node:assert/strict';
import test from 'node:test';

import { mapForeignProjectPath } from '@/shared/utils.js';

const linuxMap = 'D:\\Development=/mnt/d/Development';
const windowsMap = '/mnt/d/Development=D:\\Development';

test('maps a Windows project path to Linux', () => {
  assert.equal(mapForeignProjectPath('D:\\Development\\Ansari-PC', linuxMap), '/mnt/d/Development/Ansari-PC');
  assert.equal(mapForeignProjectPath('d:\\development', linuxMap), '/mnt/d/Development');
});

test('maps a Linux project path to Windows', () => {
  assert.equal(mapForeignProjectPath('/mnt/d/Development/CloudCLI/fork', windowsMap), 'D:\\Development\\CloudCLI\\fork');
});

test('leaves unmapped paths, prefix look-alikes and an unset map alone', () => {
  assert.equal(mapForeignProjectPath('/home/ayman/src', linuxMap), '/home/ayman/src');
  assert.equal(mapForeignProjectPath('D:\\Development2\\x', linuxMap), 'D:\\Development2\\x');
  assert.equal(mapForeignProjectPath('D:\\Development\\x', ''), 'D:\\Development\\x');
  assert.equal(mapForeignProjectPath('D:\\Development\\x', undefined), 'D:\\Development\\x');
});

test('uses the first matching pair', () => {
  const map = `D:\\Development\\A=/srv/a;${linuxMap}`;
  assert.equal(mapForeignProjectPath('D:\\Development\\A\\b', map), '/srv/a/b');
  assert.equal(mapForeignProjectPath('D:\\Development\\B', map), '/mnt/d/Development/B');
});
