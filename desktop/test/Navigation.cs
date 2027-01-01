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
        // A response can still be in the UI queue when the other app takes focus.
        form.SetSurface(new IntPtr(1),false,"桌面");
        int desktopView=form.viewId;
        form.Receive(new Status{@event="status",viewId=desktopView,id=previous,calls=7,
          globalEnabled=true,editorFocused=true,editorCount=1});
        if(form.status.calls!=7)return 8;
        form.SetSurface(new IntPtr(2),true,"");
        if(form.status.id!=null || form.status.calls.HasValue || !form.status.editorFocused ||
           !form.status.globalEnabled || form.status.editorCount!=1)return 9;
        form.Receive(new Status{@event="status",viewId=desktopView,id=previous,calls=8});
        if(form.status.id!=null || form.status.calls.HasValue)return 10;
        form.Receive(new Status{@event="status",viewId=form.viewId,id=child,calls=3});
        form.SetSurface(new IntPtr(2),true,"");
        if(form.status.id!=child || form.status.calls!=3)return 11;
        form.SetSurface(new IntPtr(1),false,"桌面");
        if(form.status.id!=null || form.viewId==desktopView)return 12;
        form.Receive(new Status{@event="status",viewId=form.viewId,id=previous,calls=9});
        form.SetSurface(new IntPtr(1),false,"新页面");
        if(form.status.id!=null || form.status.calls.HasValue)return 13;
        form.Receive(new Status{@event="open",child=child});
        if(links.Count!=1 || links[0]!="codex://threads/"+child)return 1;
        form.Receive(new Status{@event="restore",child=previous,id=child});
        if(links.Count!=1 || form.automaticChild!=child)return 2;
        form.Open(previous);
        if(links.Count!=1 || form.automaticChild!=null)return 7;
        form.Receive(new Status{@event="navigate",id=previous});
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
