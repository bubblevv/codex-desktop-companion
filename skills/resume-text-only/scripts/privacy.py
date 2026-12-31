"""Shared, fail-closed redaction applied before transcript output and clipping."""
import json
import re
from pathlib import Path


def _load():
    data = json.loads(Path(__file__).with_name('privacy_rules.json').read_text('utf-8'))
    if (not isinstance(data, dict) or data.get('version') != 1 or
            not isinstance(data.get('rules'), list) or not data['rules'] or
            not isinstance(data.get('sensitive_key'), str) or not data['sensitive_key'].strip()):
        raise ValueError('Invalid privacy rules.')
    result = []
    for rule in data['rules']:
        if not isinstance(rule, dict) or not isinstance(rule.get('pattern'), str) or not rule['pattern'].strip() or not isinstance(rule.get('replacement'), str):
            raise ValueError('Invalid privacy rule.')
        result.append((re.compile(rule['pattern'], re.I), rule['replacement']))
    assignment = re.compile(r'''(?:^|[^A-Za-z0-9_])(?:''' + data['sensitive_key'] + r''')["']?[ \t]*(?:[:：=]|是|为)[ \t]*''', re.I)
    sensitive_key = re.compile(r'^(?:' + data['sensitive_key'] + r')$', re.I)
    record_selector = re.compile(r'''["'](?:name|key)["']\s*:\s*["'](?:''' + data['sensitive_key'] + r''')["']''', re.I)
    return result, assignment, sensitive_key, record_selector


RULES, ASSIGNMENT, SENSITIVE_KEY, RECORD_SELECTOR = _load()


def _value_end(text, start, key_start=None):
    quote = text[start:start+1]
    if key_start is not None and re.match(r'(?:[|>][0-9+-]*[ \t]*)?(?:\r?\n|$)', text[start:]):
        line_start = text.rfind('\n', 0, start) + 1
        indent = len(re.match(r'[ \t]*', text[line_start:])[0])
        end = text.find('\n', start)
        if end < 0:
            return len(text)
        end += 1
        while end < len(text):
            next_line = text.find('\n', end)
            if next_line < 0:
                next_line = len(text)
            line = text[end:next_line]
            if line.strip() and len(re.match(r'[ \t]*', line)[0]) <= indent:
                return end
            end = next_line + 1 if next_line < len(text) else next_line
        return end
    if quote and quote in '\"\'\x60':
        i = start + 1
        while i < len(text):
            if text[i] == '\\':
                i += 2
                continue
            if text[i] == quote:
                if text[i:i+2] == quote * 2:
                    i += 2
                    continue
                return i + 1
            i += 1
        return len(text)
    if quote == '{' and key_start is not None and not re.match(r'''\{\s*(?:["'}]|$)''', text[start:]):
        end = text.find('\n', start)
        return len(text) if end < 0 else end
    if quote in ('{', '['):
        stack = ['}' if quote == '{' else ']']
        i = start + 1
        while i < len(text):
            if text[i] in '\"\'\x60':
                i = _value_end(text, i)
                continue
            if text[i] in '{[':
                stack.append('}' if text[i] == '{' else ']')
            elif text[i] == stack[-1]:
                stack.pop()
                if not stack:
                    return i + 1
            i += 1
        return len(text)
    end = start
    while end < len(text) and text[end] not in '\r\n':
        end += 1
    return end


def _record_value(value):
    if isinstance(value, dict):
        if (any(key.lower() == 'value' for key in value) and
                any(key.lower() in ('name', 'key') and isinstance(item, str) and
                    SENSITIVE_KEY.fullmatch(item) for key, item in value.items())):
            return '[redacted]', True
        output = {}
        changed = False
        for key, item in value.items():
            output[key], masked = _record_value(item)
            changed = changed or masked
        return output, changed
    if isinstance(value, list):
        output = []
        changed = False
        for item in value:
            result, masked = _record_value(item)
            output.append(result)
            changed = changed or masked
        return output, changed
    return value, False


def _redact_records(text):
    parts = []
    cursor = 0
    start = text.find('{')
    while start >= 0:
        end = _value_end(text, start)
        chunk = text[start:end]
        replacement = chunk
        try:
            value, changed = _record_value(json.loads(chunk))
            if changed:
                replacement = json.dumps(value, ensure_ascii=False, separators=(',', ':'))
        except (ValueError, TypeError, RecursionError):
            # Truncated records must not expose the remaining value text.
            if RECORD_SELECTOR.search(chunk) and re.search(r'''["']value["']\s*:''', chunk, re.I):
                replacement = '[redacted]'
        parts.extend((text[cursor:start], replacement))
        cursor = end
        start = text.find('{', cursor)
    return ''.join(parts) + text[cursor:]


def _plain(text):
    text = _redact_records(text)
    for pattern, replacement in RULES:
        text = pattern.sub(lambda _match: replacement, text)
    parts = []
    cursor = 0
    while match := ASSIGNMENT.search(text, cursor):
        parts.extend((text[cursor:match.start()], '[redacted]'))
        cursor = max(match.end(), _value_end(text, match.end(), match.start()))
    return ''.join(parts) + text[cursor:]


ENCODED = re.compile(r'''\\u([0-9a-f]{4})|\\x([0-9a-f]{2})|\\([\\/"'rnt])|&(quot|apos|amp|#34|#39|#x22|#x27);''', re.I)
ENTITIES = {'quot':'"', 'apos':"'", 'amp':'&', '#34':'"', '#39':"'", '#x22':'"', '#x27':"'"}


def _decoded(text):
    def replace(match):
        u, x, escaped, entity = match.groups()
        if u or x:
            return chr(int(u or x, 16))
        if escaped:
            return {'r':'\r', 'n':'\n', 't':'\t'}.get(escaped, escaped)
        return ENTITIES[entity.lower()]
    for _ in range(8):
        before = text
        text = re.sub(r'(?:%[0-9a-f]{2})+', lambda m: bytes.fromhex(m[0].replace('%', '')).decode('utf8', errors='replace'), text, flags=re.I)
        value = ENCODED.sub(replace, text)
        if value == before:
            return text
        text = value
    return text


def redact(text):
    """Return sanitized text; encoded sensitive messages are omitted in full."""
    if not isinstance(text, str):
        return ''
    view = _decoded(text)
    if view != text and _plain(view) != view:
        return '[redacted]'
    return _plain(text)
