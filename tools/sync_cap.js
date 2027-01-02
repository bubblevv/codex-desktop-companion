'use strict';

// Regenerate only the notice. Keep the CC Switch envelope and the goal
// timestamp tolerance intact for both JavaScript and Python consumers.
const fs = require('node:fs');
const {capPattern} = require('../counter/meter');
const file = require.resolve('../skills/resume-text-only/scripts/cap.json');
const rule = JSON.parse(fs.readFileSync(file, 'utf8'));
const marker = String.raw`;\s*cause:\s*`;
const parts = rule.message.split(marker);
if (parts.length !== 2 || !capPattern.source.startsWith('^') || !capPattern.source.endsWith('$')) {
  throw Error('触顶提示边界已变化，请核对代理错误格式。');
}
rule.message = parts[0]+marker+capPattern.source.slice(1);
new RegExp(rule.message, 'i');
const body = JSON.stringify(rule, null, 2)+'\n';
if (fs.readFileSync(file, 'utf8') !== body) fs.writeFileSync(file, body);
