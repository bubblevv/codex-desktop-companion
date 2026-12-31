"""Read bounded, user-visible text and active goal state from a local Codex handoff."""
import argparse
import json
import os
import re
import runpy
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

try:
    redact = runpy.run_path(str(Path(__file__).with_name('privacy.py')))['redact']
except (OSError, ValueError, KeyError, TypeError, re.error):
    sys.exit('Resume failed: packaged privacy rules are unavailable or invalid.')

UUID = r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
RESUME = re.compile(r'codex resume (' + UUID + r')', re.I)
CODEX_HOME = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex').resolve()
ROOT = (CODEX_HOME / 'sessions').resolve()
GOALS_DB = CODEX_HOME / 'goals_1.sqlite'
PAGE = 10000
CAP = json.loads(Path(__file__).with_name('cap.json').read_text('utf-8'))


def cap_time(event):
    """Only a structured, final provider error qualifies, not text quoting the error."""
    p = event['payload']
    if p.get('type') != 'task_complete' or not re.fullmatch(UUID, str(p.get('turn_id')), re.I):
        return None
    error = p.get('error')
    message = error.get('message') if isinstance(error, dict) else None
    if not isinstance(message, str) or len(message) > 16384:
        return None
    try:
        obj = json.loads(message)
    except ValueError:
        pass  # Older proxy sent its formatted message directly.
    else:
        detail = obj.get('error') if isinstance(obj, dict) else None
        if not isinstance(detail, dict) or detail.get('endpoint') not in (None, '/responses'):
            return None
        if detail.get('upstream_status') not in (None, 400, '400'):
            return None
        provider = detail.get('provider')
        if provider is not None and not re.match(r'^Pirten\s+开发者计划(?:\s|$)', str(provider), re.I):
            return None
        message = detail.get('message')
    if not isinstance(message, str) or not re.fullmatch(CAP['message'], message, re.I):
        return None
    try:
        at = datetime.fromisoformat(str(event.get('timestamp')).replace('Z', '+00:00'))
        return round(at.timestamp() * 1000) if at.tzinfo else None
    except (OSError, OverflowError, ValueError):
        return None


def completed_message(event, sid):
    """Paginated histories emit completed UI items instead of legacy messages."""
    item = event.get('item')
    if event.get('thread_id') != sid or not isinstance(item, dict):
        return None
    kind = {'UserMessage': 'user_message', 'AgentMessage': 'agent_message'}.get(item.get('type'))
    content = item.get('content')
    if not kind or not isinstance(content, list):
        return None
    # Raw response items can include injected context with a user role. Only
    # the completed message's visible text blocks belong in the transcript.
    text = '\n'.join(part['text'] for part in content if isinstance(part, dict)
                     and part.get('type') in ('text', 'Text') and isinstance(part.get('text'), str))
    return kind, text


def read_thread(sid, index=None):
    matches = index.get(sid, []) if index is not None else list(ROOT.rglob(f'rollout-*-{sid}.jsonl'))
    if len(matches) != 1:
        raise ValueError('No unique active local session for this ID.')
    path = matches[0].resolve(strict=True)
    if not path.is_relative_to(ROOT) or not path.name.lower().endswith(f'-{sid}.jsonl'):
        raise ValueError('Unexpected session path.')
    turns = []
    cap = None
    with path.open('rb') as stream:
        first = json.loads(stream.readline())
        meta = first.get('payload', {})
        if first.get('type') != 'session_meta' or meta.get('id') != sid:
            raise ValueError('Session identity mismatch.')
        cwd = meta.get('cwd')
        if not cwd or not Path(cwd).is_absolute() or not os.path.samefile(cwd, Path.cwd()):
            raise ValueError('Open the original project folder before resuming.')
        if (meta.get('source') != 'vscode' or meta.get('originator') not in
                ('codex_vscode', 'pirten_handoff', 'codex_work_desktop', 'Codex Desktop', 'pirten_desktop')
                or meta.get('agent_path') or meta.get('attached_thread_parent_id') or meta.get('attached_thread')):
            raise ValueError('Not a local VS Code or desktop main conversation.')
        for line in stream:
            if not line.strip():
                continue
            item = json.loads(line)
            if item.get('type') != 'event_msg':
                continue
            p = item.get('payload') or {}
            kind, text = p.get('type'), p.get('message')
            if kind == 'item_completed' and meta.get('history_mode') == 'paginated':
                visible = completed_message(p, sid)
                if visible is None:
                    continue
                kind, text = visible
            if kind == 'task_complete':
                cap = cap_time(item)
            elif kind in ('user_message', 'task_started', 'turn_started', 'turn_aborted',
                          'thread_rolled_back', 'thread_goal_cleared', 'thread_goal_updated'):
                cap = None
            if kind == 'thread_rolled_back':
                n = p.get('num_turns')
                if not isinstance(n, int) or n < 0:
                    raise ValueError('Unrecognized thread rollback.')
                if n:
                    del turns[-n:]
            elif kind == 'user_message':
                turns.append([('user', text if isinstance(text, str) and text.strip() else '[no user text]')])
            elif kind == 'agent_message' and turns and isinstance(text, str) and text.strip():
                turns[-1].append(('assistant', text))
    if not turns:
        raise ValueError('No recoverable user turns.')
    return meta, [msg for turn in turns for msg in turn], cap


def history(sid):
    seen, chain, thread_ids = set(), [], {}
    boundary = None
    # Resolve all sibling rounds in one directory walk. Read only the chain
    # requested, checking each ID, folder and project separately.
    index = {}
    for path in ROOT.rglob('rollout-*.jsonl'):
        if len(path.stem) >= 37 and path.stem[-37] == '-':
            index.setdefault(path.stem[-36:].lower(), []).append(path)
    while True:
        if sid in seen or sid == os.getenv('CODEX_THREAD_ID', '').lower() or len(seen) >= 256:
            raise ValueError('Current thread, loop or excessively long handoff chain.')
        seen.add(sid)
        if sid not in index and chain and any((CODEX_HOME / 'archived_sessions').rglob(f'rollout-*-{sid}.jsonl')):
            # An explicitly archived predecessor is a boundary, never another
            # source of transcript text or native Goal state. A missing parent
            # still fails validation instead of silently hiding broken history.
            boundary = 'archived'
            break
        meta, messages, cap = read_thread(sid, index)
        thread_ids[sid] = cap
        parent = RESUME.fullmatch(messages[0][1].strip())
        if not parent or meta.get('originator') not in ('pirten_handoff', 'pirten_desktop'):
            chain.append(messages)
            break
        chain.append(messages[1:])
        sid = parent[1].lower()
    return [entry for group in reversed(chain) for entry in group], thread_ids, boundary


def goal_info(thread_ids):
    """Prefer the nearest goal record. A later stop must mask an older active goal."""
    if not GOALS_DB.is_file():
        return 'unavailable', []
    try:
        db = sqlite3.connect(GOALS_DB.as_uri() + '?mode=ro', uri=True, timeout=0.3)
        db.row_factory = sqlite3.Row
        try:
            db.execute('PRAGMA query_only=ON')
            ids = ','.join('?' for _ in thread_ids)
            rows = db.execute(
                'SELECT thread_id, goal_id, objective, status, token_budget, tokens_used, '
                'time_used_seconds, updated_at_ms FROM thread_goals '
                f'WHERE thread_id IN ({ids}) ORDER BY updated_at_ms DESC', tuple(thread_ids),
            )
            order = {sid: i for i, sid in enumerate(thread_ids)}
            row = min(rows, key=lambda r: order[r['thread_id']], default=None)
        finally:
            db.close()
    except sqlite3.Error:
        return 'unavailable', []
    if row is None:
        return 'none', []
    # These fields are metadata, never free-form text to be echoed from storage.
    # Invalid records must not smuggle credentials past objective redaction.
    if row['status'] not in ('active', 'blocked', 'paused', 'complete',
                             'usageLimited', 'budgetLimited'):
        return 'invalid', []
    cap = thread_ids[row['thread_id']]
    cap_blocked = (row['status'] == 'blocked' and cap is not None and
                   isinstance(row['updated_at_ms'], int) and abs(row['updated_at_ms'] - cap) <= CAP['windowMs'])
    if row['status'] != 'active' and not cap_blocked:
        return row['status'], []
    if (not isinstance(row['goal_id'], str) or not re.fullmatch(UUID, row['goal_id'], re.I)
            or not isinstance(row['updated_at_ms'], int) or row['updated_at_ms'] < 0
            or not isinstance(row['time_used_seconds'], int) or row['time_used_seconds'] < 0):
        return 'invalid', []
    goal = dict(row)
    goal['cap_handoff'] = cap_blocked
    text = goal['objective']
    budget, used = goal['token_budget'], goal['tokens_used']
    if not isinstance(text, str) or not text.strip() or not isinstance(used, int) or used < 0:
        return 'invalid', []
    if budget is not None:
        if not isinstance(budget, int) or budget <= used:
            return 'budgetLimited', []
        # The new native goal starts its own counter; never grant the spent portion again.
        goal['source_token_budget'] = budget
        goal['token_budget'] = budget - used
    goal['objective'] = clean(text)
    goal['redacted'] = goal['objective'] != text
    return row['status'], [goal]


def clean(text):
    return redact(text)


def main():
    # Prior local callers pass a command string, sometimes with --stdout.
    # The UUID-only path remains strict. Never fall back after a rejected ID.
    if len(sys.argv) > 1 and re.match(r'^\s*(?:claude\b|codex\b)', sys.argv[1], re.I):
        runpy.run_path(str(Path(__file__).with_name('resume_legacy.py')), run_name='__main__')
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('uuid')
    parser.add_argument('--page', type=int, default=1, help='1 = newest text, 2 = preceding text, etc.')
    args = parser.parse_args()
    sid = args.uuid.lower()
    if not re.fullmatch(UUID, sid) or args.page < 1:
        parser.error('Expected a complete UUID and a positive page number.')
    messages, thread_ids, boundary = history(sid)
    messages = [(role, clean(text)) for role, text in messages]
    # Split from the end, retaining speaker labels even when a message spans pages.
    end = sum(len(t) for _, t in messages) - (args.page - 1) * PAGE
    if end <= 0:
        raise ValueError('Page is outside the available text.')
    start = max(0, end - PAGE)
    pos, out = 0, []
    for role, text in messages:
        left, right = max(0, start - pos), min(len(text), end - pos)
        if left < right:
            out.append({'role': role, 'text': text[left:right]})
        pos += len(text)
    state, goals = goal_info(thread_ids)
    result = {
        'source_goal_status': state,
        'active_goals': goals if state == 'active' else [],
        'cap_goal': goals[0] if goals and state == 'blocked' else None,
        'page': args.page,
        'older_text': start > 0,
        'messages': out,
    }
    if start and args.page == 1:
        last = next(t for r, t in reversed(messages) if r == 'user')
        result['latest_user_excerpt'] = last[:1200]
    if boundary:
        result['history_boundary'] = boundary
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, AttributeError, sqlite3.Error):
        sys.exit('Resume failed: check the session ID, original project folder and local conversation files.')
