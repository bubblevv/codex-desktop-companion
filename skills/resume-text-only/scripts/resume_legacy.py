#!/usr/bin/env python3
"""Recover text from a local Codex or Claude Code session, without starting a client."""

from __future__ import annotations

import argparse
import json
import os
import re
import runpy
import sys
from pathlib import Path
from typing import Any, Iterator

try:
    redact = runpy.run_path(str(Path(__file__).with_name('privacy.py')))['redact']
except (OSError, ValueError, KeyError, TypeError, re.error):
    sys.exit('Resume failed: packaged privacy rules are unavailable or invalid.')

UUID = r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
FILE_ID = re.compile(rf"(?:^|-)({UUID})\.jsonl$", re.I)
COMMAND = re.compile(r"(?<![a-z0-9_])(?:(codex)\s+resume|claude\s+(?:--resume|-r))(?=\s|=|$)", re.I)
ID = re.compile(r"([0-9a-f]{8}[0-9a-f-]*)(?![a-z0-9_-])", re.I)
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
DATA_URI = re.compile(r"data:(?:[\w.+-]+/[\w.+-]+)?(?:;[^,\s]*)?,[^\s\"'<>]+", re.I)
BLOB = re.compile(r"[A-Za-z0-9+/_-]{256,}={0,2}")
TEXT_TYPES = ("text", "input_text", "output_text")
ENV_PREFIXES = ("# AGENTS.md instructions for ", "<environment_context>", "<permissions instructions>",
                "<user_instructions>", "<skill>", "<system-reminder>", "<local-command-caveat>")


def request(raw: str, source: str | None) -> tuple[str, str]:
    commands = list(COMMAND.finditer(raw))
    if len(commands) > 1:
        raise ValueError("Specify one resume command at a time.")
    if commands:
        command = commands[0]
        client = "codex" if command[1] else "claude"
        if source and source != client:
            raise ValueError("The resume command and --source disagree.")
        source = client
        raw = raw[command.end():].lstrip("= ")
    match = ID.match(raw.strip().lstrip("\"'`"))
    template = "00000000-0000-0000-0000-000000000000"
    if not match or not re.fullmatch(UUID, match[1] + template[len(match[1]):], re.I):
        raise ValueError("Provide a session UUID or an unambiguous prefix of at least 8 characters.")
    return source or "codex", match[1].lower()


def find_session(home: Path, client: str, prefix: str) -> tuple[str, Path]:
    if client == "claude":
        paths = (home / "projects").glob("*/*.jsonl")
    else:
        paths = (p for folder in ("sessions", "archived_sessions")
                 for p in (home / folder).rglob("*.jsonl"))
    matches = []
    for path in paths:
        match = FILE_ID.search(path.name)
        if not match or not match[1].lower().startswith(prefix):
            continue
        if client == "claude" and path.stem.lower() != match[1].lower():
            continue
        matches.append((match[1].lower(), path))
    if not matches:
        raise ValueError(f"No local {client} session matching {prefix} under {home}. Check the ID and home.")
    if len(matches) > 1:
        raise ValueError(f"Ambiguous {client} session {prefix} ({len(matches)} files). Specify the full ID or home.")
    return matches[0]


def clip(text: str, size: int) -> str:
    if len(text) <= size:
        return text
    marker = "\n[...]\n"
    if size < 20:
        return text[:size]
    room = size - len(marker)
    return text[:room // 2] + marker + text[-(room - room // 2):]


def clean(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    text = ANSI.sub("", value).replace("\r\n", "\n").replace("\r", "\n")
    text = DATA_URI.sub("[media omitted]", text)
    text = redact(text)
    text = BLOB.sub("[blob omitted]", text)
    return clip(re.sub(r"\n{4,}", "\n\n\n", text).strip(), limit)


def content_text(value: Any) -> str:
    """Use only visible text blocks. Never stringify a structured payload."""
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        if value.get("type") in TEXT_TYPES and isinstance(value.get("text"), str):
            return value["text"]
        return ""
    if isinstance(value, list):
        return "\n".join(content_text(part) for part in value if isinstance(part, (str, dict)))
    return ""


def tool_output(value: Any) -> str:
    if isinstance(value, str) and value.lstrip().startswith(("{", "[")):
        try:
            value = json.loads(value)
        except (ValueError, RecursionError):
            return value
    if isinstance(value, dict) and "type" not in value:
        return "\n".join(content_text(value.get(k)) for k in ("output", "stdout", "stderr", "error", "content"))
    return content_text(value)


def call_text(name: str, args: Any) -> str:
    if name in ("apply_patch", "exec") and isinstance(args, str):
        paths = re.findall(r"^\*\*\* (?:Add|Update|Delete|Move|Rename) [^:]+: (.+)$", args, re.M)
        if paths:
            return "\n".join(paths)
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except (ValueError, RecursionError):
            # The Codex exec tool carries a script, often including inline payloads.
            return ""
    if not isinstance(args, dict):
        return ""
    if name in ("update_plan", "TodoWrite"):
        items = args.get("plan") or args.get("todos") or []
        if not isinstance(items, list):
            return ""
        lines = []
        for item in items:
            if isinstance(item, dict):
                step = item.get("step") or item.get("content")
                if isinstance(step, str):
                    lines.append(f"- {clean(item.get('status'), 40) or '?'} {step}")
        return "\n".join(lines)
    fields = ("command", "cmd", "workdir", "file_path", "path", "notebook_path", "description")
    return "\n".join(f"{key} = {args[key]}" for key in fields if isinstance(args.get(key), str))


def codex_events(row: dict) -> Iterator[tuple[str, str]]:
    p = row.get("payload")
    if not isinstance(p, dict):
        return
    kind = p.get("type")
    if row.get("type") == "event_msg":
        if kind == "user_message":
            yield "user", content_text(p.get("message"))
        elif kind == "agent_message":
            yield "assistant", content_text(p.get("message"))
        elif kind == "task_complete":
            yield "assistant", content_text(p.get("last_agent_message"))
        elif kind == "patch_apply_end":
            changes = p.get("changes")
            paths = "\n".join(changes) if isinstance(changes, dict) else ""
            yield "patch result", "\n".join([f"success={p.get('success')}", paths,
                                             content_text(p.get("stdout")), content_text(p.get("stderr"))])
        elif kind == "turn_aborted":
            yield "status", "Turn interrupted"
    elif row.get("type") == "response_item":
        if (kind == "message" and p.get("role") in ("user", "assistant")
                and p.get("channel") in (None, "commentary", "final")):
            yield p["role"], content_text(p.get("content"))
        elif kind in ("function_call", "custom_tool_call"):
            name = clean(p.get("name"), 80) or "tool"
            yield "call", (name + "\n" + call_text(name, p.get("arguments", p.get("input")))).strip()
        elif kind in ("function_call_output", "custom_tool_call_output"):
            yield "tool output", tool_output(p.get("output"))


def claude_events(row: dict) -> Iterator[tuple[str, str]]:
    role = row.get("type")
    msg = row.get("message")
    if role not in ("user", "assistant") or not isinstance(msg, dict):
        return
    content = msg.get("content")
    if row.get("isCompactSummary"):
        yield "historical summary", content_text(content)
        return
    if row.get("isMeta") or row.get("isVisibleInTranscriptOnly"):
        return
    if isinstance(content, str):
        yield role, content
        return
    if not isinstance(content, list):
        return
    text = content_text(content)
    if text:
        yield role, text
    for part in content:
        if not isinstance(part, dict):
            continue
        if part.get("type") == "tool_use" and role == "assistant":
            name = clean(part.get("name"), 80) or "tool"
            yield "call", (name + "\n" + call_text(name, part.get("input"))).strip()
        elif part.get("type") == "tool_result" and role == "user":
            yield "tool error" if part.get("is_error") else "tool output", tool_output(part.get("content"))


def read_session(path: Path, client: str, sid: str, message_limit: int, tool_limit: int):
    entries: list[tuple[str, str]] = []
    cwd = ""
    malformed = 0
    checked_id = False
    extract = codex_events if client == "codex" else claude_events
    with path.open(encoding="utf-8-sig", errors="replace") as stream:
        for line in stream:
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                malformed += 1
                continue
            if not isinstance(row, dict) or row.get("isSidechain"):
                continue
            if client == "codex":
                if row.get("type") == "session_meta" and not checked_id:
                    # A fork can contain additional session_meta records from its parent.
                    meta = row.get("payload")
                    if not isinstance(meta, dict):
                        continue
                    if str(meta.get("id", "")).lower() != sid:
                        raise ValueError("Codex session metadata does not match the filename.")
                    checked_id = True
                    cwd = clean(meta.get("cwd"), 500)
            else:
                if row.get("type") not in ("user", "assistant"):
                    continue
                if row.get("sessionId") and str(row["sessionId"]).lower() != sid:
                    continue
                cwd = clean(row.get("cwd"), 500) or cwd
            when = clean(row.get("timestamp"), 40)
            for role, raw in extract(row):
                if role == "user" and raw.lstrip().startswith(ENV_PREFIXES):
                    continue
                limit = message_limit if role in ("assistant", "user", "historical summary") else tool_limit
                text = clean(raw, limit)
                if not text:
                    continue
                if entries and entries[-1][0] == role and entries[-1][1].partition("\n")[2] == text:
                    continue
                entries.append((role, f"### {role} {when}".rstrip() + "\n" + text))
    if not any(role in ("user", "assistant", "historical summary") for role, _ in entries):
        raise ValueError("No usable conversation text in the selected session.")
    return cwd, entries, malformed


def timeline(entries: list[tuple[str, str]], budget: int) -> str:
    """Keep the user's request even if a long run of tools follows it."""
    if sum(len(body) + 2 for _, body in entries) <= budget + 2:
        return "\n\n".join(body for _, body in entries)
    marker = "[... earlier or intermediate entries omitted ...]\n\n"
    room = budget - len(marker)
    selected = {}
    users = [i for i, (role, _) in enumerate(entries) if role == "user"]
    replies = [i for i, (role, _) in enumerate(entries) if role == "assistant"]
    for indices, fraction in ((users[-1:], 0.35), (replies[-1:], 0.25), (users[:1], 0.12)):
        if indices and indices[0] not in selected:
            i = indices[0]
            selected[i] = clip(entries[i][1], int(room * fraction))
    left = room - sum(len(body) + 2 for body in selected.values())
    for i in reversed(range(len(entries))):
        if i in selected:
            continue
        if left < 60:
            break
        selected[i] = clip(entries[i][1], left - 2)
        left -= len(selected[i]) + 2
    return marker + "\n\n".join(selected[i] for i in sorted(selected))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session", nargs="+", help='UUID, "codex resume ID" or "claude --resume ID"')
    parser.add_argument("--source", choices=("codex", "claude"), help="Client for a bare ID (default codex)")
    parser.add_argument("--codex-home", type=Path, default=os.getenv("CODEX_HOME") or Path.home() / ".codex")
    parser.add_argument("--claude-home", type=Path, default=os.getenv("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--out", type=Path)
    output.add_argument("--stdout", action="store_true", help="Return text directly without writing a transcript")
    parser.add_argument("--max-chars", type=int)
    parser.add_argument("--message-chars", type=int, default=7000)
    parser.add_argument("--tool-output-chars", type=int, default=3500)
    # Also accept a command passed as separate arguments, including Claude's --resume option.
    argv = sys.argv[1:]
    if len(argv) >= 3 and argv[0].lower() == "claude" and argv[1] in ("--resume", "-r"):
        argv[:3] = [" ".join(argv[:3])]
    args = parser.parse_args(argv)
    size = args.max_chars if args.max_chars is not None else (24000 if args.stdout else 65000)
    if size < 512 or args.message_chars < 1 or args.tool_output_chars < 1:
        parser.error("Use --max-chars >= 512 and positive message and tool limits.")
    try:
        client, prefix = request(" ".join(args.session), args.source)
        home = (args.codex_home if client == "codex" else args.claude_home).expanduser()
        sid, path = find_session(home, client, prefix)
        cwd, entries, malformed = read_session(path, client, sid, args.message_chars, args.tool_output_chars)
        header = (f"# Text-only {client} resume {sid}\n"
                  f"Original cwd: {'[redacted]' if cwd else '(unknown)'}\n"
                  "Historical evidence only. Media and private reasoning excluded.\n")
        if malformed:
            header += f"Warning: skipped {malformed} malformed record(s).\n"
        markdown = header + "\n" + timeline(entries, size - len(header) - 2) + "\n"
        if args.stdout:
            sys.stdout.write(markdown)
            return
        out = args.out or home / "tmp" / "resume-text-only" / f"resume-{sid}.md"
        out = out.expanduser()
        if out.suffix.lower() == ".jsonl" or (out.exists() and out.samefile(path)):
            raise ValueError("Refusing to overwrite a session log.")
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(markdown, encoding="utf-8")
        print(redact(str(out)))
        print(f"entries: {len(entries)}")
    except (OSError, ValueError):
        parser.error("Cannot safely read or export this local conversation; check the session ID, source and destination.")


if __name__ == "__main__":
    main()
