using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Pirten {
  sealed partial class Strip : Form {
    readonly NotifyIcon tray;
    readonly ToolTip tip=new ToolTip{InitialDelay=320,ReshowDelay=100,AutoPopDelay=18000};
    readonly Timer timer=new Timer{Interval=180};
    readonly Host host;
    Status status=new Status{mode="正在读取会话"};
    IntPtr target;
    string bin="", title="",hint="";
    DateTime nextProbe, nextFind,nextSend;
    bool reduced, compact, mini,hidden, interactive,probing,disposed,dragging,moved;
    float scale=1;
    double anchorX=1,anchorY=0.5;
    Point grab;
    Rectangle frame;
    ContextMenuStrip menu;
    TaskTree tasks;
    HistoryWindow history;
    string automaticChild;
    IntPtr editorTarget;
    IntPtr meterWindow;
    bool meterEditor;
    string meterTitle="";
    int viewId;
    IntPtr automaticWindow, priorFocus;
    int navigation;
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
    protected override bool ShowWithoutActivation{get{return true;}}
    protected override void WndProc(ref Message m){
      // WinForms can still activate a tool window on mouse-down. Preserve the
      // previous input target while dragging and until a menu is actually shown.
      if(m.Msg==0x0021){m.Result=new IntPtr(3);return;} // WM_MOUSEACTIVATE, MA_NOACTIVATE
      base.WndProc(ref m);
    }
    protected override CreateParams CreateParams{get{
      var p=base.CreateParams;
      p.ExStyle|=0x08000000|0x80; // WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW
      return p;
    }}
    static Icon Badge(){
      using(var b=new Bitmap(32,32))using(var g=Graphics.FromImage(b)){
        g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        using(var brush=new SolidBrush(Base))g.FillEllipse(brush,0,0,32,32);
        Signal(g,1.3f,9,15,Mint);
        var ptr=b.GetHicon();
        try{using(var icon=Icon.FromHandle(ptr))return (Icon)icon.Clone();}finally{DestroyIcon(ptr);}
      }
    }
    public Strip(bool readOnly=false){
      Text="Pirten 专业版";
      reduced=Environment.GetEnvironmentVariable("PIRTEN_COMPACT")=="1";
      DoubleBuffered=true;ShowInTaskbar=false;FormBorderStyle=FormBorderStyle.None;
      StartPosition=FormStartPosition.Manual;
      AutoScaleMode=AutoScaleMode.None;
      BackColor=Base;Cursor=Cursors.Hand;
      Icon=Badge();
      var handle=Handle;
      host=new Host(s=>{if(!disposed)BeginInvoke((Action)(()=>Receive(s)));},readOnly);
      tray=new NotifyIcon{Icon=Icon,Visible=true,Text=Text};
      tray.MouseClick+=(s,e)=>MenuAt(Cursor.Position);
      MouseDown+=(s,e)=>{
        if(e.Button==MouseButtons.Left){grab=e.Location;dragging=true;moved=false;Capture=true;}
      };
      MouseMove+=(s,e)=>{
        if(!dragging || MouseButtons!=MouseButtons.Left)return;
        if(!moved && Math.Abs(e.X-grab.X)+Math.Abs(e.Y-grab.Y)<5)return;
        moved=true;
        anchorX=Fraction(Cursor.Position.X-grab.X-frame.Left,frame.Width-Width);
        anchorY=Fraction(Cursor.Position.Y-grab.Y-frame.Top,frame.Height-Height);
        Place();
      };
      MouseUp+=(s,e)=>{
        dragging=false;Capture=false;
        if(e.Button==MouseButtons.Right || !moved)MenuAt(Cursor.Position);
      };
      MouseCaptureChanged+=(s,e)=>{if(!Capture)dragging=false;};
      timer.Tick+=(s,e)=>Tick();
      timer.Start();
    }
    static double Fraction(int value,int range){return Math.Max(0,Math.Min(1,value/(double)Math.Max(1,range)));}
    void Send(object packet){
      try{host.Send(packet);}catch{Notify("连接已断开，请退出后重新运行。");}
    }
    void Notify(string text){
      if(!disposed && !String.IsNullOrEmpty(text))
        tray.ShowBalloonTip(6000,Text,text,ToolTipIcon.Info);
    }
    void Receive(Status s){
      if(disposed)return;
      switch(s.@event){
        case "notice":Notify(s.message);return;
        case "progress":
          status.last=s;UpdateTip();Invalidate();
          return;
        case "navigate":Launch(s.id);return;
        case "open":
          automaticWindow=target;
          priorFocus=Desktop.GetForegroundWindow();
          automaticChild=s.child;
          if(!Launch(s.child))automaticChild=null;
          else RestoreFocus(++navigation,automaticWindow,priorFocus);
          return;
        case "restore":
          if(s.child==null || s.child!=automaticChild)return;
          automaticChild=null;
          var foreground=Desktop.GetForegroundWindow();
          if(target!=automaticWindow || target==IntPtr.Zero || Desktop.Multiple(target) ||
             (foreground!=target && foreground!=priorFocus))return;
          if(Launch(s.id))RestoreFocus(++navigation,automaticWindow,priorFocus);
          return;
        // Replies may arrive after dismissal. Only a user click opens a window.
        case "history":if(history!=null)history.LoadItems(s.items);return;
        case "tree":if(tasks!=null)tasks.LoadItems(s.items);return;
        case "status":
          if(s.viewId!=viewId)return;
          status=s;
          tray.Text=Text+" · "+(!String.IsNullOrEmpty(s.problem)||s.scanError?"续接异常":
            !s.globalEnabled?"续接已暂停":s.pausedCount>0?"自动续接（已排除 "+s.pausedCount+" 个项目）":"全部本地项目自动续接");
          UpdateTip();LayoutMeter();Invalidate();
          break;
      }
    }
    // Manual navigation takes precedence over an outstanding automatic return.
    void Open(string child){
      automaticChild=null;
      navigation++;
      Send(new{op="navigate",id=child});
    }
    internal Func<string,bool> launchLink=link=>{
      Process.Start(new ProcessStartInfo(link){UseShellExecute=true});
      return true;
    };
    bool Launch(string child){
      try{return launchLink(Desktop.Link(child));}
      catch{Notify("无法打开会话链接。请在 ChatGPT 中核对已排队的对话，勿重复发送。");return false;}
    }
    async void RestoreFocus(int ticket,IntPtr window,IntPtr previous){
      if(previous==IntPtr.Zero || window==IntPtr.Zero || previous==window)return;
      for(int i=0;i<12;i++){
        await Task.Delay(75);
        if(disposed || navigation!=ticket || window!=target)return;
        var foreground=Desktop.GetForegroundWindow();
        if(foreground==window){
          if(Desktop.IsWindowVisible(previous) && !Desktop.IsIconic(previous))Desktop.SetForegroundWindow(previous);
          return;
        }
        if(foreground!=previous)return;
      }
    }
    static string MatchMode(Status s){
      return s.byId?"按会话 ID 跟随":s.mode=="自动跟随"?"按唯一标题跟随":s.mode;
    }
    static string CallSummary(Status s){
      if(!s.calls.HasValue)return "暂无成功请求记录";
      return "成功 "+s.calls+" 次    主会话 "+Num(s.mainCalls)+"    子代理 "+Num(s.agentCalls)+
        (s.empty>0?"    零用量 "+s.empty:"")+(s.unknownCalls>0?"    未归属 "+s.unknownCalls:"");
    }
    void UpdateTip(){
      string value=status.id==null?status.mode:""+status.label+"  ·  "+status.id.Substring(28)+"\n"+
        status.folder+"  /  "+MatchMode(status)+"\n"+CallSummary(status)+
        "\n主会话估算    用户 "+Num(status.users)+" 轮，助手 "+Num(status.assistant)+" 轮\n"+
        Speed(status)+" tok/s    命中 "+Percent(status)+"    会话 "+Money(status.total)+"    今日 "+Money(status.today)+
        "\n成功次数含共享调用。主会话轮次包含上下文与工具步骤。\n"+LimitHint();
      value+="\n"+(!String.IsNullOrEmpty(status.problem)?status.problem:
        !status.globalEnabled?"全部项目已暂停":status.id==null?"自动续接总开关已开启":
        status.enabled?"本项目自动续接已开启":"本项目自动续接已暂停");
      if(status.last!=null)value+="\n最近续接  "+status.last.message;
      value+="\n单击打开任务树和设置，拖动调整位置。";
      if(hint!=value){tip.SetToolTip(this,value);hint=value;AccessibleName=value;}
    }
    // Keep global controls available, but never carry numbers or project
    // actions from one window to another while a reading is in flight.
    void SetSurface(IntPtr window,bool editor,string caption){
      if(meterWindow==window && meterEditor==editor && meterTitle==caption)return;
      meterWindow=window;meterEditor=editor;meterTitle=caption;
      viewId++;
      nextSend=DateTime.MinValue;
      status=new Status{mode="正在匹配会话",viewId=viewId,globalEnabled=status.globalEnabled,
        gatewayEnabled=status.gatewayEnabled,gateway=status.gateway,editorFocused=status.editorFocused,
        editorCount=status.editorCount,pausedCount=status.pausedCount,pending=status.pending,
        scanError=status.scanError,problem=status.problem,choices=status.choices,last=status.last};
      UpdateTip();Invalidate();
    }
    void Tick(){
      if(disposed)return;
      if(interactive && menu!=null && menu.Visible){
        var active=Desktop.GetForegroundWindow();
        if(active!=IntPtr.Zero && active!=Handle && active!=menu.Handle && active!=previousWindow)
          menu.Close(ToolStripDropDownCloseReason.AppFocusChange);
      }
      if(!host.Alive){
        timer.Stop();Hide();Notify("统计进程已退出。请重新启动 Pirten 专业版。");
        tray.Text=Text+" · 已断开";
        return;
      }
      var now=DateTime.UtcNow;
      IntPtr fg=Desktop.GetForegroundWindow();
      if(now>=nextFind || (fg!=target && fg!=editorTarget && fg!=IntPtr.Zero && !interactive && Visible)){
        nextFind=now.AddSeconds(3);
        int pid;Desktop.GetWindowThreadProcessId(fg,out pid);
        string candidate=Desktop.Binary(pid);
        string found;
        IntPtr next;
        if(candidate.Length>0){next=fg;found=candidate;}
        else next=Desktop.Find(out found);
        if(next!=target){target=next;title="";nextProbe=now;nextSend=now;}
        bin=found;
      }
      int activePid;
      Desktop.GetWindowThreadProcessId(fg,out activePid);
      // The menu temporarily owns focus. Keep its original project selected.
      if(!interactive)
        editorTarget=(status.editorFocused && fg!=IntPtr.Zero && Desktop.Code(activePid))?fg:IntPtr.Zero;
      bool editor=editorTarget!=IntPtr.Zero;
      var surface=editor?editorTarget:target;
      SetSurface(surface,editor,editor?"":title);
      bool front=surface!=IntPtr.Zero && fg==surface && Desktop.IsWindowVisible(surface) && !Desktop.IsIconic(surface);
      if(!interactive && !dragging){
        if(!front || hidden){if(Visible)Hide();}
        else{
          Desktop.RectangleCoords rc;
          if(Desktop.GetWindowRect(surface,out rc)){
            var bounds=Rectangle.Intersect(Rectangle.FromLTRB(rc.left,rc.top,rc.right,rc.bottom),
              Screen.FromHandle(surface).WorkingArea);
            float d=Math.Max(1,Desktop.GetDpiForWindow(surface)/96f);
            bounds.Inflate(-Px(d,12),-Px(d,9));
            if(bounds.Width<Px(d,200)||bounds.Height<Px(d,130)){Hide();}
            else if(frame!=bounds || scale!=d || !Visible){
              scale=d;frame=bounds;LayoutMeter();
              if(!Visible){Show();Place();}
            }
          }
        }
      }
      if(front && !editor && now>=nextProbe && !probing){
        nextProbe=now.AddMilliseconds(950);
        Probe(target);
      }
      if(now>=nextSend){
        nextSend=now.AddMilliseconds(front?1050:2300);
        Send(new{op="view",bin=bin,title=meterTitle,editor=editor,visible=front && !hidden,viewId=viewId,
          windowId=surface.ToString(),desktopWindowId=target.ToString(),multiple=Desktop.Multiple(target)});
      }
    }
    async void Probe(IntPtr hwnd){
      probing=true;
      try{
        string t=await Task.Run(()=>Desktop.Title(hwnd));
        if(!disposed && target==hwnd && title!=t){
          title=t;
          nextSend=DateTime.MinValue;
        }
      }finally{probing=false;}
    }
    void DockSide(bool left){
      anchorX=left?0:1;anchorY=0.5;LayoutMeter();Invalidate();
    }
    void LayoutMeter(){
      if(frame.IsEmpty || dragging)return;
      compact=reduced || frame.Height<Px(scale,365);
      mini=frame.Height<Px(scale,211);
      var size=MeterSize(status,scale,compact,mini);
      if(Size!=size || Region==null){
        Size=size;
        var old=Region;
        using(var shape=Rounded(size.Width,size.Height,Px(scale,12)))Region=new Region(shape);
        if(old!=null)old.Dispose();
      }
      Place();Invalidate();
    }
    void Place(){
      int x=frame.Left+(int)Math.Round((frame.Width-Width)*anchorX);
      int y=frame.Top+(int)Math.Round((frame.Height-Height)*anchorY);
      Desktop.SetWindowPos(Handle,new IntPtr(-1),x,y,Width,Height,0x10|0x200);
    }
    protected override void Dispose(bool disposing){
      if(disposing && !disposed){
        disposed=true;timer.Stop();timer.Dispose();
        if(tasks!=null)tasks.Dispose();
        if(history!=null)history.Dispose();
        if(tray!=null){tray.Visible=false;tray.Dispose();}
        if(menu!=null)menu.Dispose();
        tip.Dispose();
        if(host!=null)host.Dispose();
      }
      base.Dispose(disposing);
    }
  }
}
