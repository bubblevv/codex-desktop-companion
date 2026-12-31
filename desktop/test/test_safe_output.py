"""Only sanitized command/file output may reach an assistant's tool result."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path


ROOT = next(parent for parent in Path(__file__).resolve().parents
            if (parent / 'package.json').is_file() and (parent / 'skills').is_dir())
PROJECTS = (ROOT, ROOT / 'codex-desktop-companion') if (ROOT / 'codex-desktop-companion').is_dir() else (ROOT,)
RELATIVE = Path('skills/resume-text-only/scripts/safe_output.py')
LIMIT = 8 * 1024 * 1024


def private_text():
    value = 'synthetic_' + uuid.uuid4().hex
    return 'pass' + 'word=' + value, value


def invoke(script, *args, content=None, timeout=15):
    return subprocess.run(
        [sys.executable, '-I', '-X', 'utf8', str(script), *map(str, args)],
        input=content, capture_output=True, encoding='utf8', errors='replace',
        timeout=timeout, env=dict(os.environ, PYTHONIOENCODING='utf8'))


class SafeOutput(unittest.TestCase):
    def assert_hidden(self, result, *values):
        output = result.stdout + result.stderr
        for value in values:
            self.assertFalse(value in output, 'a synthetic private value reached a tool result')
        self.assertFalse('Traceback (most recent call last)' in output, 'internal exception reached a tool result')

    def test_read_and_stdin_preserve_unicode_and_redact_values(self):
        for project in PROJECTS:
            with self.subTest(project=project.name), tempfile.TemporaryDirectory() as folder:
                content, value = private_text()
                body = '中文说明：检查结果。\n' + content + '\n保留这一行。'
                source = Path(folder) / 'source.txt'
                source.write_text(body, encoding='utf8')
                for args, stdin in ((('read', source), None), (('stdin',), body)):
                    result = invoke(project / RELATIVE, *args, content=stdin)
                    self.assertEqual(result.returncode, 0, 'safe output command failed')
                    self.assert_hidden(result, value)
                    self.assertTrue('中文说明：检查结果。' in result.stdout, 'unicode context lost')
                    self.assertTrue('保留这一行。' in result.stdout, 'safe context lost')
                    self.assertTrue('[redacted]' in result.stdout, 'redaction marker missing')

    def test_redaction_happens_before_output_truncation(self):
        for project in PROJECTS:
            with self.subTest(project=project.name), tempfile.TemporaryDirectory() as folder:
                value = 'unique_' + uuid.uuid4().hex + 'Q' * 400
                body = 'start\n' + 'pass' + 'word=' + value + '\nfinish'
                source = Path(folder) / 'source.txt'
                source.write_text(body, encoding='utf8')
                child = 'print(' + repr(body) + ')'
                for args, stdin in ((('read', source), None), (('stdin',), body),
                                    (('run', '--', sys.executable, '-I', '-c', child), None)):
                    result = invoke(project / RELATIVE, '--max-chars', '35', *args, content=stdin)
                    self.assertEqual(result.returncode, 0, 'safe output command failed')
                    self.assert_hidden(result, value[:12], 'Q' * 12)
                    self.assertTrue('[redacted]' in result.stdout, 'truncation split a sensitive value')

    def test_command_combines_stdout_and_stderr_before_redaction(self):
        for project in PROJECTS:
            with self.subTest(project=project.name):
                _, value = private_text()
                child = ('import os; '
                         'os.write(1,b"pass"); '
                         'os.write(2,(' + repr('word=' + value) + ').encode())')
                result = invoke(project / RELATIVE, 'run', '--', sys.executable, '-I', '-c', child)
                self.assertEqual(result.returncode, 0, 'safe command runner failed')
                self.assert_hidden(result, value)
                self.assertTrue('[redacted]' in result.stdout, 'split stream value was not redacted')

    def test_command_preserves_exit_code_and_unicode(self):
        for project in PROJECTS:
            with self.subTest(project=project.name):
                body, value = private_text()
                child = ('import sys; print("执行结果：完成"); print(' + repr(body) + '); sys.exit(7)')
                result = invoke(project / RELATIVE, 'run', '--', sys.executable, '-I', '-X', 'utf8', '-c', child)
                self.assertEqual(result.returncode, 7, 'child exit code was lost')
                self.assert_hidden(result, value)
                self.assertTrue('执行结果：完成' in result.stdout, 'command unicode context lost')

    def test_explicit_input_encoding_and_multiple_files(self):
        for project in PROJECTS:
            with self.subTest(project=project.name), tempfile.TemporaryDirectory() as folder:
                first, second = Path(folder) / 'first.txt', Path(folder) / 'second.txt'
                body, value = private_text()
                first.write_bytes(('中文甲\n' + body).encode('gb18030'))
                second.write_bytes('中文乙'.encode('gb18030'))
                result = invoke(project / RELATIVE, 'read', '--encoding', 'gb18030', first, second)
                self.assertEqual(result.returncode, 0, 'explicit encoding read failed')
                self.assert_hidden(result, value)
                self.assertTrue('中文甲' in result.stdout and '中文乙' in result.stdout, 'multi-file context lost')

    def test_parameter_program_and_read_errors_are_static(self):
        for project in PROJECTS:
            with self.subTest(project=project.name), tempfile.TemporaryDirectory() as folder:
                script = project / RELATIVE
                _, value = private_text()
                other = uuid.uuid4().hex
                for make_args in (lambda v: ('read', Path(folder) / v),
                                  lambda v: ('run', '--', v),
                                  lambda v: ('--' + v,),
                                  lambda v: ('--max-chars', v, 'stdin')):
                    left = invoke(script, *make_args(value))
                    right = invoke(script, *make_args(other))
                    self.assertNotEqual(left.returncode, 0, 'invalid input was accepted')
                    self.assert_hidden(left, value)
                    self.assertTrue(left.stdout + left.stderr == right.stdout + right.stderr,
                                    'error diagnostic included caller-controlled data')
                invalid = Path(folder) / 'invalid.txt'
                invalid.write_bytes(b'\xff\xfe\xff')
                result = invoke(script, 'read', invalid)
                self.assertNotEqual(result.returncode, 0, 'invalid text encoding was accepted')
                self.assert_hidden(result, str(invalid))
                first = Path(folder) / 'first.txt'
                first.write_text(value, encoding='utf8')
                result = invoke(script, 'read', first, Path(folder) / 'absent.txt')
                self.assertNotEqual(result.returncode, 0, 'missing later file was accepted')
                self.assert_hidden(result, value)

    def test_bad_or_missing_privacy_rules_fail_closed(self):
        for project in PROJECTS:
            for failure in ('invalid', 'missing', 'missing-module'):
                with self.subTest(project=project.name, failure=failure), tempfile.TemporaryDirectory() as folder:
                    copied = Path(folder) / 'scripts'
                    copied.mkdir()
                    original = (project / RELATIVE).parent
                    for name in ('safe_output.py', 'privacy.py', 'privacy_rules.json'):
                        shutil.copyfile(original / name, copied / name)
                    if failure == 'invalid':
                        (copied / 'privacy_rules.json').write_text('{invalid', encoding='utf8')
                    else:
                        (copied / ('privacy.py' if failure == 'missing-module' else 'privacy_rules.json')).unlink()
                    content, value = private_text()
                    result = invoke(copied / 'safe_output.py', 'stdin', content=content)
                    self.assertNotEqual(result.returncode, 0, 'broken privacy rules were accepted')
                    self.assert_hidden(result, value, str(copied))

    def test_size_limits_discard_all_collected_output(self):
        for project in PROJECTS:
            with self.subTest(project=project.name), tempfile.TemporaryDirectory() as folder:
                script = project / RELATIVE
                marker = 'unreturned_' + uuid.uuid4().hex
                source = Path(folder) / 'large.txt'
                source.write_text(marker + '\n' + 'X' * LIMIT, encoding='utf8')
                child = ('import sys; sys.stdout.write(' + repr(marker) + ' + "\\n" + "X"*' + str(LIMIT // 2 + 1) + '); '
                         'sys.stdout.flush(); sys.stderr.write("X"*' + str(LIMIT // 2 + 1) + ')')
                for args, stdin in ((('read', source), None),
                                    (('stdin',), marker + '\n' + 'X' * LIMIT),
                                    (('run', '--', sys.executable, '-I', '-c', child), None)):
                    result = invoke(script, *args, content=stdin)
                    self.assertNotEqual(result.returncode, 0, 'oversize output was accepted')
                    self.assert_hidden(result, marker, 'X' * 40)

    def test_timeout_discards_partial_command_output(self):
        for project in PROJECTS:
            with self.subTest(project=project.name):
                marker = 'unreturned_' + uuid.uuid4().hex
                child = ('import sys,time; print(' + repr(marker) + ',flush=True); time.sleep(5)')
                result = invoke(project / RELATIVE, 'run', '--timeout', '1', '--',
                                sys.executable, '-I', '-c', child, timeout=8)
                self.assertNotEqual(result.returncode, 0, 'timed out command was accepted')
                self.assert_hidden(result, marker)


if __name__ == '__main__':
    unittest.main()
