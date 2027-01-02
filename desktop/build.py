"""Build with the Windows .NET Framework compiler, offline. Python 3.10+."""
import os
import json
import shutil
import subprocess
import tempfile
import argparse
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT/'package.json').read_text('utf8'))['version']
NAME = 'Pirten-Pro-' + VERSION
FILES = [
    'vscode/wire.js','desktop/editor.js',
    'package.json','desktop/core.js','desktop/runtime.js','desktop/service.js','desktop/gateway.js','desktop/README.md',
    'tools/install_skill.py','rules/resume-text-only.md',
    *('counter/'+s+'.js' for s in ('meter','sessions','rounds')),
    *('src/'+s+'.js' for s in ('codex','names','detect','goals','handoff','privacy','request-redaction')),
    *('skills/resume-text-only/'+s for s in ('SKILL.md','agents/openai.yaml','scripts/cap.json',
        'scripts/resume_text_only.py','scripts/resume_legacy.py','scripts/privacy.py','scripts/privacy_rules.json',
        'scripts/safe_output.py'))
]
EXE = 'PirtenPro.exe'
UPDATE = '更新续接组件.cmd'
SETUP = '安装统一版.cmd'
INSTALL = 'python -I -X utf8 tools\\install_skill.py --require-stopped'


def setup_script(vsix):
    # The filenames in the script are ASCII so cmd works on legacy code pages.
    return '\r\n'.join([
        '@echo off', 'setlocal', 'cd /d "%~dp0" || goto failed',
        'where code.cmd >nul 2>&1 || (echo VS Code CLI missing. See the installation guide. & goto failed)',
        'node -e "process.exit(Number(process.versions.node.split(\'.\')[0]) >= 24 ? 0 : 1)"',
        'if errorlevel 1 (echo Node.js 24 or later required. & goto failed)',
        f'if not exist "{vsix.name}" goto failed',
        f'if not exist "{EXE}" goto failed',
        INSTALL,
        'if errorlevel 1 goto failed',
        f'call code.cmd --install-extension "{vsix.name}" --force',
        'if errorlevel 1 goto failed',
        f'start "" "%~dp0{EXE}"',
        'echo Reload all VS Code windows. Enable the link in a trusted local project.',
        'pause', 'exit /b 0', ':failed',
        'echo Setup stopped. Check the message above and try again.',
        'pause', 'exit /b 1', ''
    ]).encode('ascii')


def compile_ui(out,smoke=False):
    fx = Path(os.environ['WINDIR'])/'Microsoft.NET/Framework64/v4.0.30319'
    refs = ('System.dll','System.Core.dll','System.Web.Extensions.dll','System.Drawing.dll','Microsoft.CSharp.dll',
            'System.Windows.Forms.dll','WPF/WindowsBase.dll','WPF/UIAutomationClient.dll',
            'WPF/UIAutomationTypes.dll')
    metadata=out/'CompanionVersion.cs'
    metadata.write_text('using System.Reflection;\n'
        f'[assembly:AssemblyVersion("{VERSION}.0")]\n'
        f'[assembly:AssemblyFileVersion("{VERSION}.0")]\n'
        '[assembly:AssemblyProduct("Pirten 专业版")]\n'
        '[assembly:AssemblyTitle("Pirten 专业版")]\n',encoding='utf8')
    options=['/main:Pirten.Strip',str(ROOT/'desktop/test/Smoke.cs')] if smoke else []
    target=out/('UiTest.exe' if smoke else EXE)
    subprocess.run([str(fx/'csc.exe'),'/nologo','/target:winexe','/platform:x64','/optimize+',
                    '/codepage:65001','/warn:4','/warnaserror+','/nowarn:0649','/out:'+str(target),
                    '/win32icon:'+str(ROOT/'desktop/ui/pirten.ico'),str(metadata),*options,
                    *('/r:'+str(fx/r) for r in refs), *map(str,sorted((ROOT/'desktop/ui').glob('*.cs')))],
                   cwd=ROOT,check=True)
    metadata.unlink()


def build(output,verify,smoke=False):
    output.mkdir(parents=True,exist_ok=True)
    app=output/NAME
    with tempfile.TemporaryDirectory(prefix='pirten-pack-') as tmp:
        stage=Path(tmp)/NAME
        stage.mkdir()
        compile_ui(stage)
        for name in FILES:
            src=ROOT/name
            if not src.is_file():
                raise FileNotFoundError(f'缺少 {name}。请检查 Pirten 专业版源码是否完整。')
            dest=stage/name
            dest.parent.mkdir(parents=True,exist_ok=True)
            shutil.copyfile(src,dest)
        (stage/UPDATE).write_bytes('\r\n'.join([
            '@echo off','setlocal','cd /d "%~dp0" || exit /b 1',INSTALL,
            'set "result=%errorlevel%"','pause','exit /b %result%',''
        ]).encode('ascii'))
        (stage/'使用说明.txt').write_text((stage/'desktop/README.md').read_text('utf8'),encoding='utf-8-sig')
        from importlib.util import spec_from_file_location, module_from_spec
        spec=spec_from_file_location('package_link',ROOT/'tools/package_link.py')
        link=module_from_spec(spec)
        spec.loader.exec_module(link)
        vsix=link.package_link(ROOT,stage)
        if vsix.stem!='Pirten-Pro-VSCode-'+VERSION:
            raise ValueError('伴侣与 VS Code 联动版本不一致')
        (stage/SETUP).write_bytes(setup_script(vsix))
        index=[p.relative_to(stage) for p in stage.rglob('*') if p.is_file()]
        assert len(index)==len(FILES)+5
        if verify:
            preview=output/(NAME+'-preview.png')
            subprocess.run([str(stage/EXE),'--self-test',str(preview)],cwd=stage,check=True,timeout=30)
            print(json.loads(Path(str(preview)+'.json').read_text('utf8')))
        if smoke:
            compile_ui(stage,True)
            report=output/(NAME+'-window')
            subprocess.run([str(stage/'UiTest.exe'),str(report)],cwd=stage,check=True,timeout=30)
            print(json.loads(Path(str(report)+'.json').read_text('utf8')))
        source=output/(NAME+'-source.zip')
        sources=[ROOT/filename for filename in FILES]+[ROOT/'desktop/build.py',ROOT/'tools/package_link.py',ROOT/'tools/sync_cap.js',
            *(ROOT/'vscode'/s for s in ('extension.js','package.json','README.md')),
            ROOT/'README.md',ROOT/'vscode/icon.png',ROOT/'desktop/ui/pirten.ico',ROOT/'docs/sidebar.png',ROOT/'docs/tasks.png',
            *sorted((ROOT/'desktop/ui').glob('*.cs')),*sorted((ROOT/'desktop/test').glob('*.test.js')),
            *sorted((ROOT/'desktop/test').glob('test_*.py')),*sorted((ROOT/'desktop/test').glob('*.cjs')),
            *sorted((ROOT/'desktop/test').glob('*.cs'))]
        with ZipFile(source,'w',compression=ZIP_DEFLATED,compresslevel=9) as z:
            for src in sources:
                z.write(src,NAME+'/'+src.relative_to(ROOT).as_posix())
        with ZipFile(source) as z:
            if z.testzip() is not None:raise RuntimeError('源码校验失败')
        archive=output/(NAME+'.zip')
        with ZipFile(archive,'w',compression=ZIP_DEFLATED,compresslevel=9) as z:
            for rel in sorted(index):
                z.write(stage/rel,NAME+'/'+rel.as_posix())
        with ZipFile(archive) as z:
            if z.testzip() is not None:raise RuntimeError('ZIP 校验失败')
        for rel in index:
            dest=app/rel
            dest.parent.mkdir(parents=True,exist_ok=True)
            shutil.copyfile(stage/rel,dest)
    print(app/EXE,archive,source,sep='\n')


if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--verify',action='store_true')
    ap.add_argument('--smoke',action='store_true',help='在当前桌面对话中检查窗口和菜单，需有本机代理记录')
    ap.add_argument('--out',type=Path,default=ROOT/'dist')
    args=ap.parse_args()
    build(args.out.resolve(),args.verify,args.smoke)
