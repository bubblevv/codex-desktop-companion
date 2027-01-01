using System;
using System.Collections.Generic;
using System.Windows.Forms;

namespace Pirten {
  sealed partial class Strip {
    [STAThread]
    public static int Main(){
      Application.EnableVisualStyles();
      using(var form=new Strip(true)){
        form.timer.Stop();
        var links=new List<string>();
        form.launchLink=link=>{links.Add(link);return true;};
        string child=Guid.NewGuid().ToString(),previous=Guid.NewGuid().ToString();
        form.Receive(new Status{@event="open",child=child});
        if(links.Count!=1 || links[0]!="codex://threads/"+child)return 1;
        form.Receive(new Status{@event="restore",child=previous,id=child});
        if(links.Count!=1 || form.automaticChild!=child)return 2;
        form.Open(previous);
        if(links.Count!=2 || links[1]!="codex://threads/"+previous)return 3;
        form.Receive(new Status{@event="restore",child=child,id=previous});
        if(links.Count!=2 || form.automaticChild!=null)return 4;
        try{Desktop.Link("invalid");return 5;}catch(ArgumentException){}
        using(var menu=form.MakeMenu()){
          foreach(ToolStripItem item in menu.Items)
            if(item.Text=="追加指令" || item.Text=="停止后台续接")return 6;
        }
      }
      return 0;
    }
  }
}
