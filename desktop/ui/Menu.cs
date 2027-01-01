using System;
using System.Drawing;
using System.Linq;
using System.Windows.Forms;

namespace Pirten {
  sealed partial class Strip {
    public void InitializeStartup(){
      try{StartupLink.Current().Initialize();}
      catch{Notify("开机启动设置失败，请检查启动目录权限后重试。");}
    }
    void StartupEntry(ToolStripItemCollection list){
      try{
        var link=StartupLink.Current();
        bool on=link.Enabled;
        var item=Entry(list,"开机静默启动",()=>{
          try{link.Set(!on);}
          catch{Notify("开机启动设置失败，请检查启动目录权限后重试。");}
        });
        item.Checked=on;
        item.ToolTipText="登录 Windows 后在托盘运行，打开 ChatGPT 时显示侧栏。";
      }catch{Entry(list,"开机静默启动（不可用）",null).ToolTipText="请检查启动目录权限后重试。";}
    }
    static string Cut(string text,int length){
      string s=(text??"").Replace("&","&&");
      return s.Length<=length?s:s.Substring(0,length)+"…";
    }
    static ToolStripMenuItem Entry(ToolStripItemCollection list,string label,Action action){
      var item=new ToolStripMenuItem(label);
      if(action==null)item.Enabled=false;
      else item.Click+=(s,e)=>action();
      list.Add(item);return item;
    }
    IntPtr previousWindow;
    DateTime lastOutsideClick;
    void MenuAt(Point where){
      if(disposed)return;
      if(interactive){
        menu.Close(ToolStripDropDownCloseReason.CloseCalled);
        return;
      }
      // The mouse-up that follows a click on our own strip should only dismiss.
      if((DateTime.UtcNow-lastOutsideClick).TotalMilliseconds<180)return;
      if(menu!=null)menu.Dispose();
      bool openingWindow=false;
      menu=MakeMenu(()=>openingWindow=true);
      menu.Closed+=(s,e)=>{
        interactive=false;
        tip.Active=true;
        if(e.CloseReason==ToolStripDropDownCloseReason.AppClicked)lastOutsideClick=DateTime.UtcNow;
        var fg=Desktop.GetForegroundWindow();
        if(!openingWindow && e.CloseReason!=ToolStripDropDownCloseReason.AppFocusChange &&
          (fg==Handle || fg==menu.Handle) && previousWindow!=IntPtr.Zero &&
          Desktop.IsWindowVisible(previousWindow) && !Desktop.IsIconic(previousWindow))
          Desktop.SetForegroundWindow(previousWindow);
      };
      // WS_EX_NOACTIVATE keeps the meter passive. A menu opened by an explicit
      // click needs a foreground owner for normal outside-click and Esc handling.
      previousWindow=Desktop.GetForegroundWindow();
      if(previousWindow==Handle)previousWindow=target;
      Desktop.SetForegroundWindow(Handle);
      interactive=true;tip.Active=false;
      if(Visible && Bounds.Contains(where)){
        bool left=Left-Screen.FromPoint(where).WorkingArea.Left>Screen.FromPoint(where).WorkingArea.Right-Right;
        menu.Show(new Point(left?Left-3:Right+3,where.Y),left?ToolStripDropDownDirection.Left:ToolStripDropDownDirection.Right);
      }else menu.Show(where);
    }
    protected override void OnDeactivate(EventArgs e){
      base.OnDeactivate(e);
      if(interactive && menu!=null && menu.Visible && Desktop.GetForegroundWindow()!=menu.Handle)
        menu.Close(ToolStripDropDownCloseReason.AppFocusChange);
    }
    ContextMenuStrip MakeMenu(Action openingWindow=null){
      var popup=new ContextMenuStrip{AutoClose=true,ShowImageMargin=false,ShowCheckMargin=true,Font=new Font("Microsoft YaHei UI",9)};
      var list=popup.Items;
      var snapshot=status;
      Entry(list,"关闭菜单",()=>popup.Close()).ShortcutKeyDisplayString="Esc";
      list.Add(new ToolStripSeparator());
      if(snapshot.id!=null){
        Entry(list,Cut(snapshot.label,30)+"    "+snapshot.id.Substring(28),null);
        Entry(list,Cut(snapshot.folder,20)+"    "+MatchMode(snapshot),null);
        Entry(list,CallSummary(snapshot),null);
        Entry(list,"主会话估算    用户 "+Num(snapshot.users)+" 轮 / 助手 "+Num(snapshot.assistant)+" 轮",null);
        Entry(list,LimitHint(),null);
        Entry(list,Speed(snapshot)+" tok/s     命中 "+Percent(snapshot)+"     本次 "+Money(snapshot.total)+"     今日 "+Money(snapshot.today),null);
      }else Entry(list,snapshot.mode??"等待桌面端",null);
      list.Add(new ToolStripSeparator());
      var choose=Entry(list,"选择会话",null);choose.Enabled=true;
      var sub=choose.DropDownItems;
      Entry(sub,"自动跟随窗口",()=>Send(new{op="pin",id=""})).Checked=snapshot.mode!="手动选择";
      if(snapshot.choices!=null){
        foreach(var c in snapshot.choices){
          var item=c;
          var option=Entry(sub,Cut(c.folder,18)+"  /  "+Cut(c.label,29)+"    "+c.id.Substring(28),
            ()=>Send(new{op="pin",id=item.id}));
          option.Checked=c.id==snapshot.id;
          option.ToolTipText=c.label;
        }
      }
      var treeItem=Entry(list,"任务树…",ShowTasks);
      if(snapshot.running!=null && snapshot.running.Length>0){
        var adjust=Entry(list,"追加指令",null);adjust.Enabled=true;
        adjust.ToolTipText="选择正在后台运行的任务，直接调整当前轮次。";
        adjust.DropDown.ItemClicked+=(s,e)=>{if(openingWindow!=null)openingWindow();};
        var stop=Entry(list,"停止后台续接",null);stop.Enabled=true;
        foreach(var current in snapshot.running){
          var task=current;
          string label=Cut(task.folder,16)+"  /  "+Cut(task.label,26)+"    "+task.id.Substring(28);
          Entry(adjust.DropDownItems,label,()=>ShowEditor(task)).ToolTipText=task.label;
          Entry(stop.DropDownItems,label,()=>{
            if(MessageBox.Show("停止这个后台任务的当前轮次？\n"+label,Text,
              MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)==DialogResult.Yes)
              Send(new{op="interrupt",id=task.id,turn=task.turn});
          });
        }
      }
      if(snapshot.latest!=null){
        var active=Array.Find(snapshot.running??new Item[0],t=>t.id==snapshot.latest);
        if(active!=null)Entry(list,"调整最新一轮",()=>ShowEditor(active));
        else{
          var latest=Entry(list,"打开最新一轮",()=>Open(snapshot.latest));
          latest.Enabled=snapshot.latest!=snapshot.id;
          latest.ToolTipText=latest.Enabled?"打开当前任务的最新续接会话":"当前已是最新一轮";
        }
      }
      list.Add(new ToolStripSeparator());
      var master=Entry(list,"自动续接总开关",()=>Send(new{op="global",enabled=!snapshot.globalEnabled}));
      master.Checked=snapshot.globalEnabled;
      master.ToolTipText="关闭后暂停新的续接，保留各项目设置。已开始的任务可在“停止后台续接”中单独停止。";
      var manual=Entry(list,"仅排队，点开后运行",()=>Send(new{op="queueOnly",enabled=!snapshot.queueOnly}));
      manual.Checked=snapshot.queueOnly;
      manual.ToolTipText="勾选后，新续接会等你打开会话，再由 ChatGPT 运行。可直接用原输入框调整。"+
        "\n取消勾选后自动在后台运行，可在伴侣中追加指令。不会改变已开始的任务。";
      var gateway=Entry(list,"模型请求脱敏",()=>Send(new{op="gateway",enabled=!snapshot.gatewayEnabled}));
      gateway.Checked=snapshot.gatewayEnabled;
      gateway.ShortcutKeyDisplayString=!snapshot.gatewayEnabled?"已关闭":
        snapshot.gateway!=null && snapshot.gateway.applied?"已接入":"未接入";
      gateway.ToolTipText="默认开启，适用于共用当前 Codex → CC Switch 路由的所有供应商。"+
        "\n接入状态以本机路由配置为准。切换后如未生效，请重启 ChatGPT 桌面端。";
      if(snapshot.id!=null){
        var project=Entry(list,"本项目自动续接",()=>Send(new{op="project",id=snapshot.id,cwd=snapshot.cwd,enabled=!snapshot.enabled}));
        project.Checked=snapshot.enabled;
        project.Enabled=snapshot.globalEnabled && snapshot.local && String.IsNullOrEmpty(snapshot.problem);
        project.ToolTipText=snapshot.folder+"\n勾选表示开启。取消勾选仅暂停此项目。";
      }
      string state=!String.IsNullOrEmpty(snapshot.problem)?snapshot.problem:
        !snapshot.globalEnabled?"全部项目已暂停":snapshot.pausedCount>0?"已排除 "+snapshot.pausedCount+" 个项目":"默认开启所有本地项目";
      Entry(list,Cut(state,36),null);
      if(snapshot.last!=null){
        Entry(list,"最近  "+Cut(snapshot.last.message,30),null);
        if(snapshot.last.child!=null && snapshot.last.child!=snapshot.id && snapshot.last.child!=snapshot.latest)
          Entry(list,"打开最近的续接会话",()=>Open(snapshot.last.child));
      }
      var historyItem=Entry(list,"查看续接记录",ShowHistory);
      // ItemClicked precedes Closed, which in turn precedes the item's Click.
      // Keep foreground permission until the requested window has been shown.
      popup.ItemClicked+=(s,e)=>{
        if(openingWindow!=null && (e.ClickedItem==treeItem || e.ClickedItem==historyItem))openingWindow();
      };
      list.Add(new ToolStripSeparator());
      Entry(list,"精简显示",()=>{reduced=!reduced;LayoutMeter();Invalidate();}).Checked=reduced;
      Entry(list,"停靠左侧",()=>DockSide(true)).Checked=anchorX==0;
      Entry(list,"停靠右侧",()=>DockSide(false)).Checked=anchorX==1;
      Entry(list,"重置位置",()=>DockSide(false));
      StartupEntry(list);
      Entry(list,hidden?"显示统计条":"隐藏到托盘",()=>{hidden=!hidden;nextSend=DateTime.MinValue;});
      Entry(list,"退出桌面伴侣",()=>{
        if(status.pending>0 && MessageBox.Show("仍有续接正在处理。退出会中断后台任务，已排队的输入不会撤销。确定退出？",Text,
          MessageBoxButtons.YesNo,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.Yes)return;
        Application.ExitThread();
      });
      return popup;
    }
    // The meter hides as soon as another window takes focus. These windows
    // must remain independent of it and must never disable it with ShowDialog.
    void Present(Form window){
      if(window.WindowState==FormWindowState.Minimized)window.WindowState=FormWindowState.Normal;
      if(!window.Visible || !Screen.AllScreens.Any(s=>s.WorkingArea.IntersectsWith(
          new Rectangle(window.Left,window.Top,window.Width,SystemInformation.CaptionHeight)))){
        var area=Screen.FromPoint(Cursor.Position).WorkingArea;
        window.StartPosition=FormStartPosition.Manual;
        window.Location=new Point(area.Left+Math.Max(0,(area.Width-window.Width)/2),
          area.Top+Math.Max(0,(area.Height-window.Height)/2));
      }
      if(!window.Visible)window.Show();
      window.BringToFront();
      window.Activate();
      if(Desktop.GetForegroundWindow()!=window.Handle)Desktop.SetForegroundWindow(window.Handle);
    }
    void ShowTasks(){
      if(tasks==null){
        var view=new TaskTree(null,status.id);
        tasks=view;
        view.FormClosed+=(s,e)=>{
          tasks=null;
          if(!disposed && view.OpenId!=null)Open(view.OpenId);
        };
      }
      tasks.SetCurrent(status.id);
      tasks.SetRunning(status.running);
      Present(tasks);
      Send(new{op="tree"});
    }
    static string EditorKey(Item item){return item.id+"/"+item.turn;}
    void ShowEditor(Item task){
      if(disposed || task==null || task.turn==null)return;
      SteerWindow editor;
      string key=EditorKey(task);
      if(!editors.TryGetValue(key,out editor)){
        editor=new SteerWindow(task,packet=>{
          if(!host.Alive)throw new InvalidOperationException();
          host.Send(packet);
        });
        editors.Add(key,editor);
        editor.FormClosed+=(s,e)=>editors.Remove(key);
      }
      if(status.running!=null)editor.UpdateTasks(status.running);
      Present(editor);
    }
    void ShowHistory(){
      if(history==null){
        history=new HistoryWindow(Open);
        history.FormClosed+=(s,e)=>history=null;
      }
      Present(history);
      Send(new{op="history"});
    }
  }
}
