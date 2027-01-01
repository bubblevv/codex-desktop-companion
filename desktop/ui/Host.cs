using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

namespace Pirten {
  public class Item {
    public string id, label, folder, state, time, source, child, message, phase;
    public bool waiting;
    public Item[] rounds;
  }
  public class GatewayStatus {
    public bool applied;
  }
  public class Status : Item {
    public string mode, cwd, issue, total, today, cap;
    public int? calls, mainCalls, agentCalls, unknownCalls, users, assistant, hit, empty;
    public double? speed;
    public bool enabled, byId, scanError,globalEnabled,gatewayEnabled,local;
    public GatewayStatus gateway;
    public int pausedCount,pending,editorCount,viewId;
    public bool editorFocused;
    public string latest,problem,matchIssue;
    public string @event;
    public Item[] choices, items;
    public Item last;
  }

  static class Desktop {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RectangleCoords rect);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hwnd,out int pid);
    delegate bool Visitor(IntPtr hwnd,IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visit,IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd,uint command);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,StringBuilder name,int size);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd,IntPtr after,int x,int y,int w,int h,int flags);
    public struct RectangleCoords { public int left,top,right,bottom; }

    public static string Binary(int pid) {
      try {
        using(var p=Process.GetProcessById(pid)){
          if(!String.Equals(p.ProcessName,"ChatGPT",StringComparison.OrdinalIgnoreCase) &&
             !String.Equals(p.ProcessName,"Codex",StringComparison.OrdinalIgnoreCase))return "";
          string exe=p.MainModule.FileName;
          string root=Path.GetDirectoryName(exe);
          var package=Directory.GetParent(root);
          if(package==null || !package.Name.StartsWith("OpenAI.Codex_",StringComparison.OrdinalIgnoreCase) ||
             !package.Name.EndsWith("__2p2nqsd0c76g0",StringComparison.OrdinalIgnoreCase) ||
             !String.Equals(package.Parent.Name,"WindowsApps",StringComparison.OrdinalIgnoreCase))return "";
          var bin=Path.Combine(root,"resources","codex.exe");
          return File.Exists(bin) ? bin : "";
        }
      }catch{return "";}
    }
    public static bool Code(int pid){
      try{using(var p=Process.GetProcessById(pid))return String.Equals(p.ProcessName,"Code",StringComparison.OrdinalIgnoreCase);}
      catch{return false;}
    }
    public static IntPtr Find(out string bin){
      bin="";
      foreach(string name in new[]{"ChatGPT","Codex"}){
        foreach(var p in Process.GetProcessesByName(name))using(p) {
          try{
            IntPtr hwnd=p.MainWindowHandle;
            if(hwnd!=IntPtr.Zero && (bin=Binary(p.Id)).Length>0)return hwnd;
          }catch{}
        }
      }
      return IntPtr.Zero;
    }
    // Electron can share one process and one last-route setting across windows.
    public static bool Multiple(IntPtr hwnd){
      int owner;
      if(hwnd==IntPtr.Zero || GetWindowThreadProcessId(hwnd,out owner)==0)return true;
      return !EnumWindows((other,data)=>{
        if(other==hwnd || !IsWindowVisible(other) || GetWindow(other,4)!=IntPtr.Zero)return true;
        int pid;
        GetWindowThreadProcessId(other,out pid);
        if(pid!=owner)return true;
        var name=new StringBuilder(128);
        GetClassName(other,name,name.Capacity);
        return name.ToString()!="Chrome_WidgetWin_1";
      },IntPtr.Zero);
    }
    public static string Title(IntPtr hwnd){
      // Only the host's main document name. Never collect text, edit controls or embedded pages.
      try {
        var root=AutomationElement.FromHandle(hwnd);
        var filter=new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Document);
        var doc=root.FindFirst(TreeScope.Descendants,filter);
        if(doc==null || doc.Current.IsOffscreen)return "";
        var url=doc.GetCurrentPropertyValue(ValuePattern.ValueProperty) as string;
        if(url==null || !url.StartsWith("app://-/",StringComparison.OrdinalIgnoreCase))return "";
        return doc.Current.Name??"";
      }catch{return "";}
    }
    public static string Link(string id){
      Guid guid;
      if(!Guid.TryParseExact(id,"D",out guid))throw new ArgumentException();
      return "codex://threads/"+guid.ToString("D");
    }
  }

  sealed class Host : IDisposable {
    readonly Process process;
    readonly StreamWriter writer;
    public bool Alive {get {return !process.HasExited;}}
    public Host(Action<Status> receive,bool readOnly=false){
      string root=AppDomain.CurrentDomain.BaseDirectory;
      string path=Path.Combine(root,"desktop","service.js");
      if(!File.Exists(path))throw new FileNotFoundException("请将整个压缩包解压后运行。");
      var folders=new List<string>{
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs","nodejs"),
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"nodejs")
      };
      folders.AddRange((Environment.GetEnvironmentVariable("PATH")??"").Split(';'));
      string node=null;
      foreach(string dir in folders){
        try{
          if(!Path.IsPathRooted(dir))continue;
          string file=Path.Combine(dir,"node.exe");
          if(!File.Exists(file))continue;
          var v=FileVersionInfo.GetVersionInfo(file);
          if(v.FileMajorPart>=24){node=file;break;}
        }catch{}
      }
      if(node==null)throw new FileNotFoundException("未找到 Node.js 24 或更高版本，请先安装再运行。");
      var info=new ProcessStartInfo(node,"--no-warnings \""+path+"\""){
        WorkingDirectory=root,UseShellExecute=false,CreateNoWindow=true,
        RedirectStandardOutput=true,RedirectStandardError=true,RedirectStandardInput=true,
        StandardOutputEncoding=new UTF8Encoding(false),StandardErrorEncoding=new UTF8Encoding(false)
      };
      info.EnvironmentVariables.Remove("NODE_OPTIONS");
      if(readOnly)info.EnvironmentVariables["PIRTEN_DESKTOP_READONLY"]="1";
      process=new Process{StartInfo=info};
      process.OutputDataReceived+=(s,e)=>{
        if(e.Data==null)return;
        try{receive(new JavaScriptSerializer().Deserialize<Status>(e.Data));}
        catch(Exception ex){if(!(ex is ObjectDisposedException))Debug.WriteLine("无法处理桌面伴侣状态。");}
      };
      process.ErrorDataReceived+=(s,e)=>{if(e.Data!=null)Debug.WriteLine("桌面伴侣服务报告了运行错误。");};
      process.Start();
      writer=new StreamWriter(process.StandardInput.BaseStream,new UTF8Encoding(false)){AutoFlush=true};
      process.BeginOutputReadLine();
      process.BeginErrorReadLine();
    }
    public void Send(object message){
      if(Alive)writer.WriteLine(new JavaScriptSerializer().Serialize(message));
    }
    public void Dispose(){
      try{writer.Close();if(!process.WaitForExit(3000))process.Kill();}catch{}
      process.Dispose();
    }
  }

  static class Program {
    [STAThread]
    static int Main(string[] args){
      try{
        Desktop.SetProcessDpiAwarenessContext(new IntPtr(-4));
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if(args.Length==2 && args[0]=="--self-test")return Test(args[1]);
        bool startup=args.Length==1 && args[0]=="--startup";
        bool unique;
        using(var mutex=new Mutex(true,@"Local\Pirten.Desktop.Companion.1",out unique)){
          if(!unique){
            if(!startup)MessageBox.Show("Pirten 专业版或旧版桌面伴侣已在运行。请在系统托盘点击绿色图标。","Pirten 专业版");
            return 0;
          }
          using(var form=new Strip()){
            if(!startup)form.InitializeStartup();
            Application.Run();
          }
          GC.KeepAlive(mutex);
        }
        return 0;
      }catch{
        const string failure="无法启动 Pirten 专业版。请确认压缩包已完整解压、Node.js 24 或更高版本可用，再重新运行。";
        if(args.Length>0){Console.Error.WriteLine(failure);return 1;}
        MessageBox.Show(failure,"Pirten 专业版",MessageBoxButtons.OK,MessageBoxIcon.Error);
        return 1;
      }
    }
    static int Test(string output){
      string bin;
      IntPtr hwnd=Desktop.Find(out bin);
      string title="";
      if(hwnd!=IntPtr.Zero){
        for(int i=0;i<12 && title.Length==0;i++){
          title=Desktop.Title(hwnd);
          if(title.Length==0)Thread.Sleep(450);
        }
      }
      Status result=null;
      int attempts=0;
      string firstIssue=null;
      bool multiple=false;
      using(var ready=new ManualResetEventSlim(false))
      using(var service=new Host(s=>{if(s.@event=="status"){result=s;ready.Set();}},true)){
        // Read a new title and route together after navigation. Never accept
        // the previous match or fall back to the invoking thread.
        var elapsed=Stopwatch.StartNew();
        for(int i=0;i<3;i++){
          if(i>0){Thread.Sleep(450);title=Desktop.Title(hwnd);}
          multiple=Desktop.Multiple(hwnd);
          ready.Reset();
          attempts++;
          service.Send(new {op="view",title=title,visible=true,bin=bin,windowId=hwnd.ToString(),multiple=multiple});
          if(!ready.Wait(Math.Max(0,10000-(int)elapsed.ElapsedMilliseconds))){result=null;break;}
          if(result.id!=null || hwnd==IntPtr.Zero)break;
          if(i==0)firstIssue=result.matchIssue;
        }
      }
      bool fits=Strip.Preview(output);
      File.WriteAllText(output+".json",new JavaScriptSerializer().Serialize(new{
        detected=hwnd!=IntPtr.Zero, titled=title.Length>0,transport=result!=null, fits=fits,
        attempts=attempts, multiple=multiple,firstIssue=firstIssue,matchIssue=result==null?"transport":result.matchIssue,
        matched=result!=null && result.id!=null, byId=result!=null && result.byId,
        current=result!=null && result.id!=null &&
          result.id==Environment.GetEnvironmentVariable("CODEX_THREAD_ID"),
        hasUsage=result!=null && result.calls.HasValue, hasRounds=result!=null && result.assistant.HasValue
      }),new UTF8Encoding(false));
      return result!=null && fits?0:2;
    }
  }
}
