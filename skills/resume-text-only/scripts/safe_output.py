"""Read files or capture a command locally, redact, then return bounded text."""
import argparse
import codecs
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import tempfile
import time

MAX_BYTES = 8 * 1024 * 1024
MAX_CHARS = 12000


class SafeError(Exception):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, _message):
        # argparse normally echoes unknown arguments, which may be sensitive.
        raise SafeError('参数无效；使用 --help 查看用法。')


def arguments():
    parser = Parser(description=__doc__)
    parser.add_argument('--max-chars', type=int, default=MAX_CHARS)
    commands = parser.add_subparsers(dest='mode', required=True)
    read = commands.add_parser('read', help='Read local text files before redaction.')
    read.add_argument('--encoding', default='utf-8')
    read.add_argument('files', nargs='+')
    run = commands.add_parser('run', help='Capture both output streams without a shell.')
    run.add_argument('--timeout', type=float, default=30)
    run.add_argument('--encoding', default='utf-8')
    run.add_argument('command', nargs=argparse.REMAINDER)
    stdin = commands.add_parser('stdin', help='Redact finite text received on stdin.')
    stdin.add_argument('--encoding', default='utf-8')
    args = parser.parse_args()
    if not 1 <= args.max_chars <= MAX_BYTES:
        raise SafeError('输出字数须介于 1 和 8388608 之间。')
    codecs.lookup(args.encoding)
    if args.mode == 'run':
        if args.command[:1] == ['--']:
            args.command = args.command[1:]
        if not args.command or not 0 < args.timeout <= 600:
            raise SafeError('程序或超时参数无效。')
    return args


def read_files(files):
    parts = []
    size = 0
    for name in files:
        with Path(name).open('rb') as source:
            content = source.read(MAX_BYTES - size + 1)
        size += len(content)
        if size > MAX_BYTES:
            raise SafeError('输入超过 8 MiB，未返回内容。')
        parts.append(content)
    return b'\n'.join(parts)


def stop_process(process):
    # Only the process tree created by this invocation is eligible for cleanup.
    if os.name == 'nt':
        try:
            subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=5,
                           creationflags=subprocess.CREATE_NO_WINDOW)
        except (OSError, subprocess.SubprocessError):
            pass
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if process.poll() is None:
        process.kill()
    process.wait(timeout=5)


def capture(args):
    options = ({'creationflags': subprocess.CREATE_NO_WINDOW} if os.name == 'nt'
               else {'start_new_session': True})
    # The output is never streamed to the conversation, including stderr.
    with tempfile.TemporaryFile() as output:
        process = subprocess.Popen(args.command, stdin=subprocess.DEVNULL,
                                   stdout=output, stderr=subprocess.STDOUT, **options)
        deadline = time.monotonic() + args.timeout
        try:
            while process.poll() is None:
                if time.monotonic() >= deadline:
                    raise SafeError('命令超时，未返回已收集内容。')
                if os.fstat(output.fileno()).st_size > MAX_BYTES:
                    raise SafeError('输出超过 8 MiB，未返回内容。')
                time.sleep(0.02)
            output.seek(0)
            content = output.read(MAX_BYTES + 1)
            if len(content) > MAX_BYTES:
                raise SafeError('输出超过 8 MiB，未返回内容。')
            return content, process.returncode
        finally:
            if process.poll() is None:
                stop_process(process)


def main():
    try:
        # Broken installations must not run commands or expose their diagnostics.
        redact = runpy.run_path(str(Path(__file__).with_name('privacy.py')))['redact']
        args = arguments()
        code = 0
        if args.mode == 'read':
            content = read_files(args.files)
        elif args.mode == 'run':
            content, code = capture(args)
        else:
            content = sys.stdin.buffer.read(MAX_BYTES + 1)
            if len(content) > MAX_BYTES:
                raise SafeError('输入超过 8 MiB，未返回内容。')
        text = content.decode(args.encoding, errors='strict')
        if '\0' in text:
            raise SafeError('输入不是支持的文本，未返回内容。')
        # Never clip raw input: a truncated assignment can evade redaction.
        clean = redact(text)
        if not isinstance(clean, str):
            raise SafeError('脱敏未完成，未返回内容。')
        clipped = clean[:args.max_chars]
        sys.stdout.write(clipped)
        if len(clean) > args.max_chars:
            sys.stdout.write('\n[脱敏后已截取]\n')
        elif clipped and not clipped.endswith('\n'):
            sys.stdout.write('\n')
        return code
    except SafeError as exc:
        sys.stderr.write('安全输出已停止：' + str(exc) + '\n')
    except (Exception, KeyboardInterrupt):
        # Do not echo filenames, argv, decoding snippets, exceptions or traceback.
        sys.stderr.write('安全输出已停止：无法读取、执行或加载脱敏规则；未返回原文。\n')
    return 2


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    sys.exit(main())
