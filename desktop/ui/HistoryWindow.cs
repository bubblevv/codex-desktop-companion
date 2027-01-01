using System;
using System.Drawing;
using System.Windows.Forms;

namespace Pirten {
  sealed class HistoryWindow : Form {
    readonly ListView grid=new ListView{View=View.Details,FullRowSelect=true,MultiSelect=false,HideSelection=false,
      Location=new Point(14,14),Size=new Size(647,280)};
    readonly Button open=new Button{Text="打开所选新会话",Location=new Point(518,303),Size=new Size(142,34),Enabled=false};
    readonly Label summary=new Label{AutoSize=true,Location=new Point(16,312),Text="正在读取记录…"};
    public HistoryWindow(Action<string> navigate){
      SuspendLayout();
      Text="续接记录 · Pirten 专业版";
      AutoScaleDimensions=new SizeF(96,96);AutoScaleMode=AutoScaleMode.Dpi;
      Font=new Font("Microsoft YaHei UI",9);
      MaximizeBox=false;FormBorderStyle=FormBorderStyle.FixedDialog;
      ClientSize=new Size(675,350);
      grid.Columns.Add("时间",145);grid.Columns.Add("项目",116);
      grid.Columns.Add("原会话",80);grid.Columns.Add("状态",282);
      grid.SelectedIndexChanged+=(s,e)=>open.Enabled=SelectedChild!=null;
      open.Click+=(s,e)=>{
        string id=SelectedChild;
        if(id!=null){Close();navigate(id);}
      };
      grid.DoubleClick+=(s,e)=>open.PerformClick();
      Controls.AddRange(new Control[]{grid,open,summary});
      AcceptButton=open;
      ResumeLayout(true);
    }
    string SelectedChild {
      get{return grid.SelectedItems.Count==1?((Item)grid.SelectedItems[0].Tag).child:null;}
    }
    protected override bool ProcessDialogKey(Keys key){
      if(key==Keys.Escape){Close();return true;}
      return base.ProcessDialogKey(key);
    }
    internal void LoadItems(Item[] entries){
      grid.BeginUpdate();
      try{
        grid.Items.Clear();
        open.Enabled=false;
        foreach(var item in entries??new Item[0]){
          string source=item.source??"";
          grid.Items.Add(new ListViewItem(new[]{item.time,item.folder,source.Substring(Math.Max(0,source.Length-8)),item.state}){Tag=item});
        }
        summary.Text=grid.Items.Count==0?"尚无续接记录。":"最近 12 条记录。打开已有会话不会重发恢复命令。";
      }finally{grid.EndUpdate();}
    }
  }
}
