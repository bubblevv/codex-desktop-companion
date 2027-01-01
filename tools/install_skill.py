"""Install just the packaged Skill and its marked AGENTS.md block (stdlib)."""
import argparse
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKILL = Path('skills/resume-text-only')
FILES = [SKILL / name for name in ('SKILL.md', 'agents/openai.yaml', 'scripts/cap.json',
                                  'scripts/privacy.py', 'scripts/privacy_rules.json',
                                  'scripts/safe_output.py',
                                  'scripts/resume_legacy.py', 'scripts/resume_text_only.py')]
RULE = Path('rules/resume-text-only.md')
BEGIN = '<!-- codex-pirten-full:resume-text-only:start -->'
END = '<!-- codex-pirten-full:resume-text-only:end -->'


def merge(current, rule):
    nl = '\r\n' if current.partition('\n')[0].endswith('\r') else '\n'
    body = rule.strip().replace('\r\n', '\n').replace('\n', nl)
    block = nl.join([BEGIN, body, END])
    if BEGIN in current or END in current:
        if current.count(BEGIN) != 1 or current.count(END) != 1 or current.index(BEGIN) > current.index(END):
            raise ValueError('AGENTS.md 续接标记不完整或重复，请先手动检查。')
        return current[:current.index(BEGIN)] + block + current[current.index(END) + len(END):]
    if body in current:  # Before 1.3: the identical unmarked rule was installed manually.
        return current.replace(body, block, 1)
    if '## VS Code 纯文本续接' in current:
        raise ValueError('已有自定义续接规则。请先合并或移走旧段落再安装。')
    return current + (nl * 2 if current.strip() else '') + block + nl


def changes(home):
    home = Path(home).resolve()
    paths = [*FILES, Path('AGENTS.md')]
    for rel in paths:
        dest = home / rel
        if dest.resolve() != dest or (dest.exists() and not dest.is_file()):
            raise ValueError(f'拒绝覆盖链接或非文件路径: {dest}')
    for rel in paths:
        dest = home / rel
        old = dest.read_bytes() if dest.exists() else None
        if rel in FILES:
            new = (ROOT / rel).read_bytes()
        else:
            new = merge((old or b'').decode('utf-8'), (ROOT / RULE).read_text('utf-8')).encode('utf-8')
        if new != old:
            yield rel, old, new


def install(home, dry_run=False):
    home = Path(home).resolve()
    plan = list(changes(home))  # Validate before touching any user files.
    if not plan:
        print('Skill、规则均已同步。')
        return
    for rel, _, _ in plan:
        print('更新:', home / rel)
    if dry_run:
        return
    saved = None
    if any(old is not None for _, old, _ in plan):
        base = home / 'backups' / 'codex-pirten-full'
        if base.resolve() != base:
            raise ValueError('备份目录不能是链接。')
        base.mkdir(parents=True, exist_ok=True)
        saved = Path(tempfile.mkdtemp(dir=base, prefix='before-update-'))
        print('备份:', saved)
    for rel, old, new in plan:
        dest = home / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        if old is not None:
            backup = saved / rel
            backup.parent.mkdir(parents=True, exist_ok=True)
            backup.write_bytes(old)
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as tmp:
            tmp.write(new)
        staged = Path(tmp.name)
        try:
            if (dest.read_bytes() if dest.exists() else None) != old:
                raise ValueError(f'文件已被外部修改: {dest}')
            staged.replace(dest)
        finally:
            staged.unlink(missing_ok=True)
    if list(changes(home)):
        raise ValueError('安装核对失败。')


def default_home():
    return Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex').resolve()


def require_stopped():
    """Check the same per-session mutex as the tray application. Never stop it."""
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenMutexW.restype = wintypes.HANDLE
    kernel.OpenMutexW.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR)
    handle = kernel.OpenMutexW(0x00100000, False, r'Local\Pirten.Desktop.Companion.1')
    if handle:
        kernel.CloseHandle(wintypes.HANDLE(handle))
        raise ValueError('桌面伴侣正在运行。请等续接和代理请求结束，从托盘退出伴侣后再安装。')
    if ctypes.get_last_error() != 2:  # ERROR_FILE_NOT_FOUND
        raise ValueError('无法确认桌面伴侣是否已退出，请检查后重试。')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--require-stopped', action='store_true')
    try:
        args = parser.parse_args()
        if args.require_stopped:
            require_stopped()
        install(default_home(), args.dry_run)
    except (OSError, ValueError) as exc:
        sys.exit(str(exc))
