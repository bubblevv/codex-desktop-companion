using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace Pirten {
  // One ordinary per-user shortcut. Do not rewrite Windows' own disabled-app
  // flags, or recreate a shortcut the user intentionally removed.
  sealed class StartupLink {
    const string Title="Pirten 专业版";
    const string LegacyTitle="Codex 桌面伴侣";
    const string Description=Title+" · 登录后静默启动";
    const string LegacyDescription=LegacyTitle+" · 登录后静默启动";
    const string Arguments="--startup";
    readonly string file,marker,exe;
    public StartupLink(string startup,string settings,string application){
      if(String.IsNullOrEmpty(startup)||!Path.IsPathRooted(startup)||!Path.IsPathRooted(settings))
        throw new IOException("未找到 Windows 启动目录。");
      // Windows remembers whether an existing startup item is disabled by name.
      // Reuse the previous shortcut on upgrade. Fresh installs use the new name.
      string legacy=Path.Combine(startup,LegacyTitle+".lnk");
      file=File.Exists(legacy)?legacy:Path.Combine(startup,Title+".lnk");
      marker=Path.Combine(settings,"startup.configured");
      exe=Path.GetFullPath(application);
    }
    public static StartupLink Current(){
      return new StartupLink(Environment.GetFolderPath(Environment.SpecialFolder.Startup),
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
          "Pirten","CodexCompanion"),Application.ExecutablePath);
    }
    bool Inspect(bool save){
      bool exists=File.Exists(file);
      if(!exists && !save)return false;
      dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell",true));
      try{
        dynamic link=shell.CreateShortcut(file);
        try{
          bool legacy=Path.GetFileNameWithoutExtension(file)==LegacyTitle && link.Description==LegacyDescription;
          if(exists && ((!legacy && link.Description!=Description) || link.Arguments!=Arguments))
            throw new IOException("启动目录中已有同名快捷方式，未覆盖。");
          if(save){
            link.TargetPath=exe;
            link.WorkingDirectory=Path.GetDirectoryName(exe);
            link.Arguments=Arguments;
            link.Description=Description;
            link.Save();
          }
          return String.Equals((string)link.TargetPath,exe,StringComparison.OrdinalIgnoreCase) &&
            (string)link.Arguments==Arguments;
        }finally{Marshal.FinalReleaseComObject((object)link);}
      }finally{Marshal.FinalReleaseComObject((object)shell);}
    }
    public bool Enabled {get{return Inspect(false);}}
    public void Initialize(){
      if(!File.Exists(file) && File.Exists(marker))return;
      if(!Enabled)Set(true);
    }
    public void Set(bool on){
      Directory.CreateDirectory(Path.GetDirectoryName(marker));
      if(on){
        Directory.CreateDirectory(Path.GetDirectoryName(file));
        Inspect(true);
        if(!Enabled)throw new IOException("无法核对启动快捷方式。");
      }else if(Enabled)File.Delete(file);
      if(!File.Exists(marker))File.WriteAllText(marker,"1");
    }
  }
}
