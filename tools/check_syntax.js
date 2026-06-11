// 简单的 JS 语法检查（括号匹配 + 关键结构）
const fs = require('fs');

const baseDir = process.argv[2] || '.';
const code = fs.readFileSync(baseDir + '/content.js', 'utf8');

// 括号匹配检查
let depth = 0;
let inString = false;
let stringChar = null;
let errors = [];

for (let i = 0; i < code.length; i++) {
  const ch = code[i];
  const prev = i > 0 ? code[i - 1] : '';

  // 跳过字符串和注释
  if (ch === "'" || ch === '"' || ch === '`') {
    if (!inString) {
      inString = true;
      stringChar = ch;
    } else if (ch === stringChar && prev !== '\\') {
      inString = false;
    }
  }
  if (inString) continue;

  // 跳过注释
  if (ch === '/' && code[i + 1] === '/') {
    while (i < code.length && code[i] !== '\n') i++;
    continue;
  }
  if (ch === '/' && code[i + 1] === '*') {
    i += 2;
    while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
    i++;
    continue;
  }

  if (ch === '{') depth++;
  if (ch === '}') {
    depth--;
    if (depth < 0) {
      errors.push({ pos: i, msg: 'Extra closing brace' });
      depth = 0;
    }
  }
}

if (depth > 0) errors.push({ msg: depth + ' unclosed braces remain' });

console.log('=== Syntax Check Results ===');
console.log('File:', code.length, 'chars,', code.split('\n').length, 'lines');
console.log('Brace balance:', depth === 0 ? 'OK' : 'FAIL (' + depth + ' open)');
console.log('Errors:', errors.length === 0 ? 'None' : JSON.stringify(errors, null, 2));

// 关键结构检查
const checks = [
  ['has IIFE wrapper', code.trim().startsWith('(function')],
  ['has strict mode', code.includes("'use strict'") || code.includes('"use strict"')],
  ['has performAnalysis', code.includes('performAnalysis')],
  ['has message listener', code.includes('onMessage.addListener')],
  ['has MutationObserver', code.includes('MutationObserver')],
  ['has makeDraggable', code.includes('makeDraggable')],
  ['has SELECTORS config', code.includes('const SELECTORS')],
  ['has CONFIG', code.includes('const CONFIG')],
  ['has extractPageData', code.includes('extractPageData')],
  ['has renderMetrics', code.includes('renderMetrics')],
  ['has localStorage', code.includes('localStorage')],
];

console.log('\n=== Structure Checks ===');
for (const [name, ok] of checks) {
  console.log(ok ? '  OK' : '  MISSING', '-', name);
}
