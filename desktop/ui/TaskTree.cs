using System;
using System.Drawing;
using System.Windows.Forms;

namespace Pirten {
  class TaskTree : Form {
    internal readonly TreeView Tree=new TreeView();
    internal readonly TextBox Search=new TextBox();
    readonly Button open=new Button(),latest=new Button();
    readonly Label info=new Label();
    Item[] tasks;
    Item[] running=new Item[0];
    string current;
    public string OpenId {get;private set;}
    public string SelectedId {
      get{return Tree.SelectedNode==null?null:((Item)Tree.SelectedNode.Tag).id;}
    }
    public string LatestId {
      get{
        var node=Tree.SelectedNode;
        if(node==null)return null;
        var root=node.Parent??node;
        return ((Item)(root.LastNode??root).Tag).id;
      }
    }
    public TaskTree(Item[] items,string selected){
      SuspendLayout();
      tasks=items??new Item[0];current=selected;
      Text="任务树 · Codex 桌面伴侣";
      AutoScaleDimensions=new SizeF(96,96);AutoScaleMode=AutoScaleMode.Dpi;
      Font=new Font("Microsoft YaHei UI",9.5f);
      StartPosition=FormStartPosition.CenterScreen;
      MinimizeBox=false;ShowIcon=false;
      ClientSize=new Size(660,434);MinimumSize=new Size(500,310);
      BackColor=Color.FromArgb(245,247,249);ForeColor=Color.FromArgb(30,42,52);
      var prompt=new Label{Text="搜索",AutoSize=true,Location=new Point(16,19)};
      Search.SetBounds(64,16,580,27);
      Search.AccessibleName="搜索任务、项目或会话编号";
      Search.Anchor=AnchorStyles.Top|AnchorStyles.Left|AnchorStyles.Right;
      Search.TextChanged+=(s,e)=>Populate();
      Tree.SetBounds(16,56,628,316);
      Tree.AccessibleName="主任务和各次续接";
      Tree.Anchor=AnchorStyles.Top|AnchorStyles.Left|AnchorStyles.Right|AnchorStyles.Bottom;
      Tree.ItemHeight=29;Tree.Indent=24;Tree.HideSelection=false;Tree.ShowNodeToolTips=true;
      Tree.BorderStyle=BorderStyle.FixedSingle;
      Tree.AfterSelect+=(s,e)=>Selection();
      Tree.NodeMouseDoubleClick+=(s,e)=>{
        if(e.Button==MouseButtons.Left && e.Node.Bounds.Contains(e.Location))Choose(((Item)e.Node.Tag).id);
      };
      info.AutoEllipsis=true;info.TextAlign=ContentAlignment.MiddleLeft;
      info.SetBounds(16,385,264,32);
      info.Anchor=AnchorStyles.Bottom|AnchorStyles.Left|AnchorStyles.Right;
      open.Text="打开所选";latest.Text="打开最新一轮";
      var close=new Button{Text="关闭"};
      close.Click+=(s,e)=>Close();
      foreach(var button in new[]{open,latest,close}){
        button.Anchor=AnchorStyles.Right|AnchorStyles.Bottom;
        button.UseVisualStyleBackColor=true;
      }
      open.SetBounds(300,384,100,34);latest.SetBounds(408,384,134,34);close.SetBounds(550,384,94,34);
      open.Click+=(s,e)=>Choose(SelectedId);
      latest.Click+=(s,e)=>Choose(LatestId);
      Controls.AddRange(new Control[]{prompt,Search,Tree,info,open,latest,close});
      AcceptButton=open;CancelButton=close;
      ResumeLayout(true);
      Populate();
      if(items==null)info.Text="正在读取任务…";
      ActiveControl=Tree;
      Shown+=(s,e)=>{if(Tree.SelectedNode!=null)Tree.SelectedNode.EnsureVisible();};
    }
    internal void SetCurrent(string id){current=id;}
    internal void SetRunning(Item[] items){
      running=items??new Item[0];
      Selection();
    }
    internal void LoadItems(Item[] items){
      tasks=items??new Item[0];
      Populate();
      if(Tree.SelectedNode!=null)Tree.SelectedNode.EnsureVisible();
    }
    void Choose(string id){
      if(id==null)return;
      OpenId=id;Close();
    }
    static bool Matches(Item item,string term){
      return (item.folder+" "+item.label+" "+item.id).IndexOf(term,StringComparison.OrdinalIgnoreCase)>=0;
    }
    static string Short(string value){
      return value.Length<=38?value:value.Substring(0,37)+"…";
    }
    void Populate(){
      string term=Search.Text.Trim();
      Tree.BeginUpdate();
      try{
        Tree.Nodes.Clear();
        TreeNode selection=null;
        foreach(var task in tasks){
          var rounds=task.rounds??new Item[0];
          bool rootMatch=Matches(task,term);
          if(!rootMatch && !Array.Exists(rounds,r=>Matches(r,term)))continue;
          string summary=rounds.Length>0?"    ·    续接 "+rounds.Length+" 次":"";
          var root=new TreeNode("["+task.folder+"]  "+Short(task.label)+summary){
            Tag=task,ToolTipText=task.label+"    "+task.id};
          Tree.Nodes.Add(root);
          if(task.id==current)selection=root;
          for(int i=0;i<rounds.Length;i++){
            var r=rounds[i];
            var node=new TreeNode("续 "+(i+1)+"       "+r.time+"       "+r.id.Substring(28)+
              (i==rounds.Length-1?"       最新":"")+(r.id==current?"       当前":"")+(r.waiting?"       待打开":"")){
              Tag=r,ToolTipText=r.label+"    "+r.id};
            if(i==rounds.Length-1)node.ForeColor=Color.FromArgb(0,111,85);
            root.Nodes.Add(node);
            if(r.id==current || (!rootMatch && Matches(r,term)))selection=node;
          }
          if(term.Length>0 || (selection!=null && (selection.Parent??selection)==root))root.Expand();
        }
        if(Tree.Nodes.Count>0){
          if(selection==null){selection=Tree.Nodes[0];selection.Expand();}
          Tree.SelectedNode=selection;
        }
      }finally{Tree.EndUpdate();}
      Selection();
    }
    void Selection(){
      open.Enabled=latest.Enabled=SelectedId!=null;
      bool active=Array.Exists(running,r=>r.id==SelectedId);
      open.Text=active?"追加指令":"打开所选";
      latest.Text=Array.Exists(running,r=>r.id==LatestId)?"调整最新一轮":"打开最新一轮";
      info.Text=SelectedId==null?(tasks.Length==0?"暂无本地任务":"没有匹配的任务"):
        active?"后台运行中    ·    双击追加指令":Tree.Nodes.Count+" 个任务    ·    双击打开会话";
    }
  }
}
