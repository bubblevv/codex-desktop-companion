using System;
using System.Windows.Forms;
using System.Drawing;
using System.Threading;
using System.Threading.Tasks;
using System.Diagnostics;
using System.IO;
using System.Web.Script.Serialization;

namespace Pirten {
  sealed class SampleTree : TaskTree {
    public SampleTree(Item[] items,string id):base(items,id){}
    protected override bool ShowWithoutActivation{get{return true;}}
  }
  sealed partial class Strip {
    [STAThread]
    public static int Main(string[] args){
      Desktop.SetProcessDpiAwarenessContext(new IntPtr(-4));
      Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);
      string bin;
      IntPtr target=Desktop.Find(out bin);
      var original=Desktop.GetForegroundWindow();
      var check=new System.Collections.Generic.Dictionary<string,bool>();
      // Use a private folder so no test can change this user's startup apps.
      string scratch=Path.Combine(Path.GetTempPath(),"companion-logon-"+Guid.NewGuid().ToString("N"));
      Directory.CreateDirectory(scratch);
      try{
        var one=new StartupLink(scratch,scratch,Application.ExecutablePath);
        one.Initialize();
        check["startupDefault"]=one.Enabled && Directory.GetFiles(scratch,"*.lnk").Length==1;
        var two=new StartupLink(scratch,scratch,Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"CodexCompanion.exe"));
        two.Initialize();
        check["startupUpgrade"]=two.Enabled && !one.Enabled && Directory.GetFiles(scratch,"*.lnk").Length==1;
        two.Set(false);
        one.Initialize();
        check["startupOptOut"]=!one.Enabled && Directory.GetFiles(scratch,"*.lnk").Length==0;
        one.Set(true);
        check["startupOptIn"]=one.Enabled;
        one.Set(false);
      }finally{
        File.Delete(Path.Combine(scratch,"startup.configured"));
        Directory.Delete(scratch);
      }
      check["desktop"]=target!=IntPtr.Zero;
      using(var form=new Strip(true)){
        // With a different foreground app, exercise the real document reader and
        // window layout off screen. Never activate or reposition another app.
        form.Tick();
        if(original!=target && target!=IntPtr.Zero){
          check["hiddenInBackground"]=!form.Visible;
          form.timer.Stop();
          form.frame=new Rectangle(-16384,-16384,1400,900);
          form.Send(new {op="view",title=Desktop.Title(target),visible=true,bin=bin});
        }
        var until=DateTime.Now.AddSeconds(10);
        var testing=new System.Windows.Forms.Timer{Interval=350};
        testing.Tick+=(s,e)=>{
          try{
            if(!form.status.calls.HasValue && DateTime.Now<until)return;
            testing.Stop();
            if(original==target)check["nativeBar"]=form.Visible;
            Rectangle frame=form.frame;
            check["inWindow"]=frame.Contains(form.Bounds);
            check["vertical"]=form.Height>form.Width*2;
            check["right"]=form.Right==frame.Right && Math.Abs(form.Top+form.Height/2-(frame.Top+frame.Height/2))<=1;
            check["noFocusChange"]=Desktop.GetForegroundWindow()==original;
            // The user may have switched projects while a build is running.
            string visibleTitle=System.Text.RegularExpressions.Regex.Replace(Desktop.Title(target),"\\s+"," ").Trim();
            check["displayedThread"]=form.status.id!=null && form.status.mode=="自动跟随" &&
              form.status.label==visibleTitle.Substring(0,Math.Min(visibleTitle.Length,100));
            check["readonly"]=!form.status.globalEnabled && !form.status.enabled;
            int h=form.Height;
            if(form.Width>0){
              using(var image=new Bitmap(form.Width,form.Height)){
                form.DrawToBitmap(image,new Rectangle(0,0,image.Width,image.Height));
                image.Save(args[0]+".png",System.Drawing.Imaging.ImageFormat.Png);
              }
            }
            form.status.gatewayEnabled=form.status.globalEnabled=form.status.enabled=form.status.local=true;
            var popup=form.MakeMenu();
            check["projectCheck"]=false;
            check["globalCheck"]=false;
            check["gatewayCheck"]=false;
            check["dismissAction"]=false;
            check["startupMenu"]=false;
            foreach(ToolStripItem entry in popup.Items){
              if(entry.Text=="开机静默启动")check["startupMenu"]=true;
              if(entry.Text=="本项目自动续接")check["projectCheck"]=((ToolStripMenuItem)entry).Checked;
              if(entry.Text=="自动续接总开关")check["globalCheck"]=((ToolStripMenuItem)entry).Checked;
              if(entry.Text=="模型请求脱敏")check["gatewayCheck"]=((ToolStripMenuItem)entry).Checked;
              if(entry.Text=="关闭菜单")check["dismissAction"]=entry.Enabled;
            }
            foreach(ToolStripItem entry in popup.Items){
              if(entry.Text=="精简显示")entry.PerformClick();
            }
            check["menuCompact"]=form.Height<h && form.reduced;
            foreach(ToolStripItem entry in popup.Items)if(entry.Text=="停靠左侧")entry.PerformClick();
            check["left"]=form.Left==frame.Left;
            foreach(ToolStripItem entry in popup.Items)if(entry.Text=="重置位置")entry.PerformClick();
            check["reset"]=form.Right==frame.Right;
            check["menuSessions"]=popup.Items.Count>=8;
            foreach(ToolStripItem entry in popup.Items){
              if(entry.Text=="隐藏到托盘")entry.PerformClick();
            }
            if(original==target)form.Tick();
            check["hidden"]=!form.Visible && form.hidden;
            popup.Dispose();
            var root=new Item{id=Guid.NewGuid().ToString(),label="桌面伴侣功能优化",folder="WebBot",rounds=new[]{
              new Item{id=Guid.NewGuid().ToString(),label="桌面伴侣功能优化 · 第 2 轮",time="12-31 16:20"},
              new Item{id=Guid.NewGuid().ToString(),label="桌面伴侣功能优化 · 第 3 轮",time="12-31 17:40"}
            }};
            var other=new Item{id=Guid.NewGuid().ToString(),label="统计与用量核对",folder="WebBot",rounds=new[]{
              new Item{id=Guid.NewGuid().ToString(),label="统计与用量核对 · 第 2 轮",time="12-31 15:30"}
            }};
            using(var view=new SampleTree(new[]{root,other},root.rounds[0].id)){
              view.StartPosition=FormStartPosition.Manual;
              view.Location=new Point(-8192,-8192);view.ShowInTaskbar=false;
              view.Show();view.Update();
              var nodes=view.Tree.Nodes;
              check["flatTree"]=nodes.Count==2 && nodes[0].Nodes.Count==2 && nodes[0].Nodes[0].Nodes.Count==0;
              check["selectedRound"]=view.SelectedId==root.rounds[0].id && view.LatestId==root.rounds[1].id;
              view.Search.Text="统计";
              check["search"]=nodes.Count==1 && view.LatestId==other.rounds[0].id;
              view.Search.Text="找不到";
              check["emptySearch"]=nodes.Count==0 && view.SelectedId==null && view.LatestId==null;
              view.Search.Clear();
              check["visibleRounds"]=nodes[0].IsExpanded && nodes[0].Nodes[1].IsVisible;
              check["noTreeFocusChange"]=Desktop.GetForegroundWindow()==original;
              using(var image=new Bitmap(view.Width,view.Height)){
                view.DrawToBitmap(image,new Rectangle(Point.Empty,image.Size));
                image.Save(args[0]+"-tree.png",System.Drawing.Imaging.ImageFormat.Png);
              }
            }
            // Modeless forms need explicit close handlers. A DialogResult alone
            // only dismisses forms shown with ShowDialog.
            using(var view=new SampleTree(null,root.rounds[0].id)){
              view.StartPosition=FormStartPosition.Manual;
              view.Location=new Point(-8192,-8192);view.ShowInTaskbar=false;
              view.Show();
              view.LoadItems(new[]{root,other});
              check["lateDataSelection"]=view.SelectedId==root.rounds[0].id;
              view.AcceptButton.PerformClick();
              check["modelessSelection"]=view.IsDisposed && view.OpenId==root.rounds[0].id;
            }
            using(var view=new SampleTree(new[]{root},root.id)){
              view.StartPosition=FormStartPosition.Manual;
              view.Location=new Point(-8192,-8192);view.ShowInTaskbar=false;
              view.Show();
              view.CancelButton.PerformClick();
              check["modelessCancel"]=view.IsDisposed && view.OpenId==null;
            }
            check["complete"]=true;
            File.WriteAllText(args[0]+".json",new JavaScriptSerializer().Serialize(check));
            Application.ExitThread();
          }catch(Exception ex){
            File.WriteAllText(args[0]+".err",ex.ToString());
            Application.ExitThread();
          }
        };
        testing.Start();
        Application.Run();
        testing.Dispose();
      }
      return !check.ContainsKey("complete")||check.ContainsValue(false)?2:0;
    }
  }
}
