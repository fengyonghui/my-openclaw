#!/usr/bin/env node
/**
 * 发布包启动脚本归一化工具
 *
 * 用法:
 *   node scripts/normalize-eol.cjs <crlf|lf> <version> <file...>
 *
 * 做两件事:
 *   1. 把 %VERSION% 占位符替换为指定版本号
 *   2. 统一换行格式（Windows 脚本用 CRLF，Linux 脚本用 LF）
 *
 * 为什么不用 sed：
 *   GNU sed 在不同平台/版本下对 CRLF 的处理不一致（有的会保留 \r，有的会剥离），
 *   `sed -i 's/$/\r/'` 甚至可能产生 \r\r\n。此处用 Node 做字节级确定性处理。
 */
'use strict';

const { readFileSync, writeFileSync } = require('node:fs');

const [mode, version, ...files] = process.argv.slice(2);

if (mode !== 'crlf' && mode !== 'lf') {
  console.error('Usage: node scripts/normalize-eol.cjs <crlf|lf> <version> <file...>');
  process.exit(1);
}

if (!files.length) {
  console.error('No files given.');
  process.exit(1);
}

for (const file of files) {
  // 统一到 LF 基准，避免残留的 \r\r\n / \n\r
  let text = readFileSync(file, 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  if (version) {
    text = text.split('%VERSION%').join(version);
  }

  const out = mode === 'crlf' ? text.replace(/\n/g, '\r\n') : text;
  writeFileSync(file, out, 'utf8');
  console.log(`normalized ${file} -> ${mode}`);
}
