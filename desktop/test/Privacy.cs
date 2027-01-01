using System;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace Pirten {
  sealed partial class Strip {
    [STAThread]
    public static int Main(){
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      using(var form=new Strip(true)){
        form.timer.Stop();
        string cwd=@"C:\synthetic\password=tooltip-fixture-secret";
        form.status=new Status{id=Guid.NewGuid().ToString(),cwd=cwd,folder="[redacted]",
          label="fixture task",mode="手动选择",globalEnabled=true,enabled=true,local=true};
        using(var popup=form.MakeMenu()){
          ToolStripItem project=null;
          foreach(ToolStripItem item in popup.Items){
            if((item.Text+item.ToolTipText).Contains("tooltip-fixture-secret"))return 2;
            if(item.Text=="本项目自动续接")project=item;
          }
          if(project==null)return 3;
          project.PerformClick();
          string receipt=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"desktop","project.json");
          for(int i=0;i<100 && !File.Exists(receipt);i++)Thread.Sleep(20);
          if(!File.Exists(receipt))return 4;
          var sent=new JavaScriptSerializer().Deserialize<Status>(File.ReadAllText(receipt));
          if(sent.cwd!=cwd || sent.id!=form.status.id || sent.enabled)return 5;
        }
        // The tray can control redaction even when there is no active project.
        foreach(bool applied in new[]{false,true}){
          form.status=new JavaScriptSerializer().Deserialize<Status>(
            "{\"globalEnabled\":false,\"gatewayEnabled\":true,\"gateway\":{\"applied\":"+
            (applied?"true":"false")+"}}");
          using(var popup=form.MakeMenu()){
            ToolStripMenuItem gateway=null;
            foreach(ToolStripItem item in popup.Items){
              if(item.Text=="模型请求脱敏")gateway=item as ToolStripMenuItem;
            }
            if(gateway==null || !gateway.Enabled || !gateway.Checked)return 6;
            if(gateway.ShortcutKeyDisplayString!=(applied?"已接入":"未接入"))return 7;
            if(applied)gateway.PerformClick();
          }
        }
        string toggle=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"desktop","gateway.json");
        for(int i=0;i<100 && !File.Exists(toggle);i++)Thread.Sleep(20);
        if(!File.Exists(toggle))return 8;
      }
      return 0;
    }
  }
}
