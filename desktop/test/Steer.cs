using System;
using System.Drawing;
using System.Linq;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;

namespace Pirten {
  sealed class SampleEditor : SteerWindow {
    public SampleEditor(Item task,Action<object> submit):base(task,submit){}
    protected override bool ShowWithoutActivation{get{return true;}}
    public void Shortcut(){
      var msg=new Message();
      ProcessCmdKey(ref msg,Keys.Control|Keys.Enter);
    }
  }
  sealed partial class Strip {
    static string Uuid(){return Guid.NewGuid().ToString();}
    static bool Acknowledged(SteerWindow view){
      var until=DateTime.UtcNow.AddSeconds(4);
      while(view.Input.ReadOnly && DateTime.UtcNow<until){
        Application.DoEvents();Thread.Sleep(10);
      }
      return !view.Input.ReadOnly;
    }
    [STAThread]
    public static int Main(){
      Desktop.SetProcessDpiAwarenessContext(new IntPtr(-4));
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      try{
        var task=new Item{id=Uuid(),turn=Uuid(),label="进度复核",folder="演示项目"};
        var other=new Item{id=Uuid(),turn=Uuid(),label=task.label,folder=task.folder};
        using(var form=new Strip(true)){
          form.timer.Stop();
          var state=new Status{@event="status",running=new[]{task,other},latest=task.id,queueOnly=true};
          form.Receive(state);
          using(var menu=form.MakeMenu()){
            var items=menu.Items.OfType<ToolStripMenuItem>();
            var adjust=items.Single(i=>i.Text=="追加指令");
            if(adjust.DropDownItems.Count!=2 || !adjust.DropDownItems[1].Text.Contains(other.id.Substring(28)))return 1;
            if(!items.Single(i=>i.Text=="仅排队，点开后运行").Checked)return 2;
            if(!items.Single(i=>i.Text=="调整最新一轮").Enabled)return 18;
          }
          var json=new JavaScriptSerializer();
          int attempts=0;
          Status ack=null;
          using(var view=new SampleEditor(task,packet=>{
            attempts++;
            ack=json.Deserialize<Status>(json.Serialize(packet));
            ack.@event="steered";ack.ok=true;
            form.host.Send(packet);
          })){
            form.editors.Add(EditorKey(task),view);
            view.StartPosition=FormStartPosition.Manual;view.ShowInTaskbar=false;
            view.Location=new Point(-16000,-16000);view.Show();view.Update();
            if(view.Input.Height<80 || view.SendButton.Enabled || view.Input.ReadOnly)return 3;
            if(Desktop.GetForegroundWindow()==view.Handle)return 4;
            view.Input.Text=new string('x',12001);
            if(view.SendButton.Enabled)return 5;
            view.Input.Text="第一条\r\n保留草稿";
            view.SendButton.PerformClick();
            view.Shortcut();
            if(attempts!=1 || view.SendButton.Enabled || !view.Input.ReadOnly)return 6;
            if(ack.id!=task.id || ack.turn!=task.turn || String.IsNullOrEmpty(ack.request))return 7;
            string first=ack.request;
            ack.id=other.id;form.Receive(ack);
            ack.id=task.id;ack.turn=other.turn;form.Receive(ack);
            ack.turn=task.turn;ack.request=Uuid();form.Receive(ack);
            if(!view.Input.ReadOnly || view.Input.TextLength==0)return 8;
            if(!Acknowledged(view) || view.Input.TextLength>0 || view.Input.CanUndo)return 9;
            view.Input.Text="第二条";view.Shortcut();
            if(attempts!=2 || ack.request==first)return 10;
            if(!Acknowledged(view) || view.Input.TextLength>0)return 11;
            view.Input.Text="未确认的草稿";view.Shortcut();
            if(!Acknowledged(view) || view.Input.Text!="未确认的草稿" || !view.SendButton.Enabled)return 12;
            view.Input.Text="换轮后的草稿";
            var next=new Item{id=task.id,turn=Uuid()};
            form.Receive(new Status{@event="status",running=new[]{next,other}});
            form.Receive(state);
            view.Shortcut();
            if(attempts!=3 || view.SendButton.Enabled || view.Input.Text!="换轮后的草稿")return 13;
            if(Desktop.GetForegroundWindow()==view.Handle)return 14;
            form.editors.Remove(EditorKey(task));
            view.Close();
          }
          using(var view=new SampleEditor(task,packet=>{throw new InvalidOperationException();})){
            view.Input.Text="待核对";view.Shortcut();
            if(view.Input.ReadOnly || view.Input.Text!="待核对" || view.SendButton.Enabled)return 15;
            view.Input.AppendText("已修改");
            if(!view.SendButton.Enabled)return 16;
            view.Disconnect();
            if(view.SendButton.Enabled)return 17;
          }
        }
        return 0;
      }catch{return 99;}
    }
  }
}
