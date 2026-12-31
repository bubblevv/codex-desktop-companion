using System;
using System.Drawing;
using System.Windows.Forms;

namespace Pirten {
  sealed partial class Strip {
    public void InitializeStartup(){
      try{StartupLink.Current().Initialize();}
      catch(Exception e){Notify("开机启动设置失败。"+e.Message);}
    }
    void StartupEntry(ToolStripItemCollection list){
      try{
        var link=StartupLink.Current();
        bool on=link.Enabled;
        var item=Entry(list,"开机静默启动",()=>{
          try{link.Set(!on);}
          catch(Exception e){Notify("开机启动设置失败。"+e.Message);}
        });
        item.Checked=on;
        item.ToolTipText="登录 Windows 后在托盘运行，打开 ChatGPT 时显示侧栏。";
      }catch(Exception e){Entry(list,"开机静默启动（不可用）",null).ToolTipText=e.Message;}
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
      menu=MakeMenu();
      menu.Closed+=(s,e)=>{
        interactive=false;
        tip.Active=true;
        if(e.CloseReason==ToolStripDropDownCloseReason.AppClicked)lastOutsideClick=DateTime.UtcNow;
        var fg=Desktop.GetForegroundWindow();
        if(e.CloseReason!=ToolStripDropDownCloseReason.AppFocusChange &&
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
    ContextMenuStrip MakeMenu(){
      var popup=new ContextMenuStrip{AutoClose=true,ShowImageMargin=false,ShowCheckMargin=true,Font=new Font("Microsoft YaHei UI",9)};
      var list=popup.Items;
      var snapshot=status;
      Entry(list,"关闭菜单",()=>popup.Close()).ShortcutKeyDisplayString="Esc";
      list.Add(new ToolStripSeparator());
      if(snapshot.id!=null){
        Entry(list,Cut(snapshot.label,30)+"    "+snapshot.id.Substring(28),null);
        Entry(list,Cut(snapshot.folder,20)+"    "+snapshot.mode,null);
        Entry(list,"成功 "+Num(snapshot.calls)+" 次     "+(snapshot.branch?"子代理":"")+"估算用户 "+Num(snapshot.users)+" 轮 / 助手 "+Num(snapshot.assistant)+" 轮",null);
        Entry(list,Speed(snapshot)+" tok/s     命中 "+Percent(snapshot)+"     本次 "+Money(snapshot.total)+"     今日 "+Money(snapshot.today),null);
        if(snapshot.empty>0)Entry(list,"其中零用量 "+snapshot.empty+" 次",null);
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
      Entry(list,"任务树…",()=>Send(new{op="tree"}));
      if(snapshot.latest!=null){
        var latest=Entry(list,"打开最新一轮",()=>Open(snapshot.latest));
        latest.Enabled=snapshot.latest!=snapshot.id;
        latest.ToolTipText=latest.Enabled?"打开当前任务的最新续接会话":"当前已是最新一轮";
      }
      list.Add(new ToolStripSeparator());
      var master=Entry(list,"自动续接总开关",()=>Send(new{op="global",enabled=!snapshot.globalEnabled}));
      master.Checked=snapshot.globalEnabled;
      master.ToolTipText="默认对所有本地项目开启。关闭后暂停全部项目，仍然保留各项目设置。";
      if(snapshot.id!=null){
        var project=Entry(list,"本项目自动续接",()=>Send(new{op="project",id=snapshot.id,cwd=snapshot.cwd,enabled=!snapshot.enabled}));
        project.Checked=snapshot.enabled;
        project.Enabled=snapshot.globalEnabled && snapshot.local && String.IsNullOrEmpty(snapshot.problem);
        project.ToolTipText=snapshot.cwd+"\n勾选表示开启。取消勾选仅暂停此项目。";
      }
      string state=!String.IsNullOrEmpty(snapshot.problem)?snapshot.problem:
        !snapshot.globalEnabled?"全部项目已暂停":snapshot.pausedCount>0?"已排除 "+snapshot.pausedCount+" 个项目":"默认开启所有本地项目";
      Entry(list,Cut(state,36),null);
      if(snapshot.last!=null){
        Entry(list,"最近  "+Cut(snapshot.last.message,30),null);
        if(snapshot.last.child!=null && snapshot.last.child!=snapshot.id && snapshot.last.child!=snapshot.latest)
          Entry(list,"打开最近的续接会话",()=>Open(snapshot.last.child));
      }
      Entry(list,"查看续接记录",()=>Send(new{op="history"}));
      list.Add(new ToolStripSeparator());
      Entry(list,"精简显示",()=>{reduced=!reduced;LayoutMeter();Invalidate();}).Checked=reduced;
      Entry(list,"停靠左侧",()=>DockSide(true)).Checked=anchorX==0;
      Entry(list,"停靠右侧",()=>DockSide(false)).Checked=anchorX==1;
      Entry(list,"重置位置",()=>DockSide(false));
      StartupEntry(list);
      Entry(list,hidden?"显示统计条":"隐藏到托盘",()=>{hidden=!hidden;nextSend=DateTime.MinValue;});
      Entry(list,"退出桌面伴侣",()=>{
        if(status.pending>0 && MessageBox.Show("仍有续接正在处理。退出后不会撤销已排队的输入，确定退出？",Text,
          MessageBoxButtons.YesNo,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.Yes)return;
        Application.ExitThread();
      });
      return popup;
    }
    void ShowHistory(Item[] entries){
      using(var view=new Form{Text="桌面续接记录",StartPosition=FormStartPosition.CenterScreen,ClientSize=new Size(675,350),
        MinimizeBox=false,MaximizeBox=false,FormBorderStyle=FormBorderStyle.FixedDialog,Font=new Font("Microsoft YaHei UI",9)}){
        var grid=new ListView{View=View.Details,FullRowSelect=true,MultiSelect=false,HideSelection=false,
          Location=new Point(14,14),Size=new Size(647,280)};
        grid.Columns.Add("时间",145);grid.Columns.Add("项目",116);grid.Columns.Add("原会话",80);grid.Columns.Add("状态",282);
        foreach(var item in entries??new Item[0]){
          string source=item.source??"";
          var row=new ListViewItem(new[]{item.time,item.folder,source.Substring(Math.Max(0,source.Length-8)),item.state}){Tag=item};
          grid.Items.Add(row);
        }
        var button=new Button{Text="打开所选新会话",Location=new Point(518,303),Size=new Size(142,34),Enabled=false};
        grid.SelectedIndexChanged+=(s,e)=>button.Enabled=grid.SelectedItems.Count==1 && ((Item)grid.SelectedItems[0].Tag).child!=null;
        button.Click+=(s,e)=>{if(button.Enabled){Open(((Item)grid.SelectedItems[0].Tag).child);view.Close();}};
        grid.DoubleClick+=(s,e)=>button.PerformClick();
        view.Controls.AddRange(new Control[]{grid,button,new Label{AutoSize=true,Location=new Point(16,312),
          Text=grid.Items.Count==0?"尚无桌面端续接记录。":"最近 12 条记录。打开已有会话不会重发恢复命令。"}});
        view.ShowDialog();
      }
    }
  }
}
