"""Offline VSIX container for the editor link."""
import re
from xml.sax.saxutils import escape, quoteattr
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import json

def manifest(meta):
    return f'''<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id={quoteattr(meta['name'])} Version={quoteattr(meta['version'])} Publisher={quoteattr(meta['publisher'])}/>
    <DisplayName>{escape(meta['displayName'])}</DisplayName>
    <Description xml:space="preserve">{escape(meta['description'])}</Description>
    <Categories>Other</Categories>
    <Icon>extension/icon.png</Icon>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value={quoteattr(meta['engines']['vscode'])}/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui"/>
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/>
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/icon.png" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
  </Assets>
</PackageManifest>'''.encode()


def write_zip(path, files):
    with ZipFile(path, 'w') as archive:
        for name, data in sorted(files.items()):
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data, compress_type=ZIP_DEFLATED, compresslevel=9)
    with ZipFile(path) as archive:
        if archive.testzip() is not None:
            raise ValueError(f'ZIP 校验失败: {path}')


def package_extension(out, payload):
    meta = json.loads(payload['package.json'])
    name = f"{meta['name']}-{meta['version']}"
    if not re.fullmatch(r'[a-z0-9-]+-\d+\.\d+\.\d+', name):
        raise ValueError('请核对 package.json 名称与版本号。')
    out.mkdir(parents=True, exist_ok=True)
    if meta['main'].removeprefix('./') not in payload:
        raise ValueError('缺少扩展入口。')
    mime = {'json':'application/json', 'png':'image/png', 'js':'application/javascript', 'md':'text/markdown',
            'vsixmanifest':'text/xml'}
    types = ''.join(f'<Default Extension="{k}" ContentType="{v}"/>' for k,v in mime.items())
    vsix = out / f"Pirten-Pro-VSCode-{meta['version']}.vsix"
    package = {'extension/' + name: data for name, data in payload.items()}
    package['extension.vsixmanifest'] = manifest(meta)
    package['[Content_Types].xml'] = ('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                                      + types + '</Types>').encode()
    write_zip(vsix, package)
    return vsix

def package_link(root, out):
    files = {name: (root / 'vscode' / name).read_bytes()
             for name in ('package.json', 'README.md', 'extension.js', 'wire.js', 'icon.png')}
    return package_extension(out, files)
