'use strict';

const {redactGateway, redactGatewayValue, isGatewaySensitiveKey} = require('./privacy');

// These fields are protocol state or binary content. Rewriting them would break
// reasoning replay, tool pairing or image attachments without improving privacy.
const opaque = new Set([
  'encrypted_content', 'encrypted_reasoning_content', 'signature', 'call_id', 'id',
  'response_id', 'previous_response_id', 'prompt_cache_key', 'item_id',
  'image_url', 'file_id', 'file_url'
]);

function cleanText(text, state) {
  const next = redactGateway(text);
  if (next !== text) state.fields++;
  return next;
}

function cleanArgument(text, state) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return cleanText(text, state);
  }
  const before = JSON.stringify(parsed);
  const cleaned = redactGatewayValue(parsed);
  const after = JSON.stringify(cleaned);
  if (after !== before) {
    state.fields++;
    return after;
  }
  return text;
}

function visit(value, key, state) {
  if (typeof value === 'string') {
    return key === 'arguments' ? cleanArgument(value, state) : cleanText(value, state);
  }
  if (Array.isArray(value)) return value.map(item => visit(item, '', state));
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const [name, item] of Object.entries(value)) {
    if (opaque.has(name)) {
      output[name] = item;
      continue;
    }
    if (isGatewaySensitiveKey(name) && item != null) {
      if (item !== '[redacted]') state.fields++;
      output[name] = '[redacted]';
      continue;
    }
    output[name] = visit(item, name, state);
  }
  return output;
}

function sanitizeRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return {value: request, changed: false, redactions: 0};
  }
  const state = {fields: 0};
  for (const field of ['instructions', 'system', 'prompt', 'input', 'messages']) {
    if (Object.hasOwn(request, field)) request[field] = visit(request[field], '', state);
  }
  return {value: request, changed: state.fields > 0, redactions: state.fields};
}

function sanitizeRequestBody(body) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body);
  let text = raw.toString('utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {invalid: true};
  }
  const result = sanitizeRequest(parsed);
  if (!result.changed) return {body: raw, changed: false, redactions: 0};
  return {body: Buffer.from(JSON.stringify(result.value), 'utf8'), changed: true, redactions: result.redactions};
}

module.exports = {sanitizeRequest, sanitizeRequestBody};
