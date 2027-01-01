using System;
using System.Drawing;
using System.Windows.Forms;

namespace Pirten {
  // A window is tied to one turn for its entire lifetime. Never move a draft
  // into a new turn, even if a Goal continues in the same thread.
  class SteerWindow : Form {
    readonly string id,turn;
    readonly Action<object> submit;
    readonly Timer timeout=new Timer{Interval=25000};
    readonly Label preview=new Label(),count=new Label();
    internal readonly Label Feedback=new Label();
    internal readonly TextBox Input=new TextBox();
    internal readonly Button SendButton=new Button();
    string request;
    bool ended,uncertain;
    int accepted;
    const int Limit=12000;
    static readonly Color Ink=Color.FromArgb(30,42,52),Muted=Color.FromArgb(80,96,110),
      Green=Color.FromArgb(0,108,82),Error=Color.FromArgb(157,57,24);

    public SteerWindow(Item task,Action<object> send){
      id=task.id;turn=task.turn;submit=send;
      SuspendLayout();
      Text="追加指令 · "+task.folder+" · "+id.Substring(28);
      AutoScaleDimensions=new SizeF(96,96);AutoScaleMode=AutoScaleMode.Dpi;
      Font=new Font("Microsoft YaHei UI",9.5f);
      ClientSize=new Size(580,384);MinimumSize=new Size(508,380);
      BackColor=Color.FromArgb(245,247,249);ForeColor=Ink;
      ShowIcon=false;StartPosition=FormStartPosition.CenterScreen;
      var wide=AnchorStyles.Left|AnchorStyles.Right;
      var title=new Label{Text=task.label,AutoEllipsis=true,UseMnemonic=false,
        Font=new Font(Font,FontStyle.Bold),Anchor=wide|AnchorStyles.Top};
      title.SetBounds(18,15,544,25);
      preview.SetBounds(18,45,544,68);
      preview.Anchor=wide|AnchorStyles.Top;preview.AutoEllipsis=true;
      preview.UseMnemonic=false;preview.ForeColor=Muted;
      ShowProgress(task);
      var prompt=new Label{Text="补充或调整本轮任务",AutoSize=true,Location=new Point(18,122)};
      count.SetBounds(232,119,330,24);
      count.TextAlign=ContentAlignment.MiddleRight;
      count.Anchor=AnchorStyles.Right|AnchorStyles.Top;
      Input.SetBounds(20,150,540,126);
      Input.Multiline=true;Input.AcceptsReturn=true;Input.MaxLength=0;
      Input.ScrollBars=ScrollBars.Vertical;Input.AccessibleName=prompt.Text;
      Input.Anchor=wide|AnchorStyles.Top|AnchorStyles.Bottom;
      Input.TextChanged+=(s,e)=>{
        if(uncertain && !ended){
          uncertain=false;request=null;
          Report("请先核对上一条指令，避免重复发送。",Error);
        }
        EnableSend();
      };
      Feedback.SetBounds(18,284,544,43);
      Feedback.Anchor=wide|AnchorStyles.Bottom;Feedback.UseMnemonic=false;
      Feedback.AutoEllipsis=true;
      Report("指令只发给当前轮次。关闭此窗口不会停止任务。",Muted);
      var close=new Button{Text="关闭",UseVisualStyleBackColor=true};
      close.SetBounds(324,332,90,34);close.Click+=(s,e)=>Close();
      SendButton.Text="发送指令";SendButton.SetBounds(424,332,136,34);
      SendButton.BackColor=Green;SendButton.ForeColor=Color.White;
      SendButton.FlatStyle=FlatStyle.Flat;SendButton.FlatAppearance.BorderSize=0;
      SendButton.Click+=(s,e)=>SendInstruction();
      close.Anchor=SendButton.Anchor=AnchorStyles.Right|AnchorStyles.Bottom;
      var hint=new Label{Text="Enter 换行    Ctrl + Enter 发送",AutoSize=true,
        ForeColor=Muted,Location=new Point(18,339),Anchor=AnchorStyles.Left|AnchorStyles.Bottom};
      Controls.AddRange(new Control[]{title,preview,prompt,count,Input,Feedback,hint,close,SendButton});
      CancelButton=close;ActiveControl=Input;
      timeout.Tick+=(s,e)=>Unconfirmed();
      FormClosing+=(s,e)=>{
        if(timeout.Enabled && e.CloseReason==CloseReason.UserClosing){
          e.Cancel=true;Report("正在等待本轮确认，请稍后关闭。",Muted);
        }
      };
      ResumeLayout(true);
      EnableSend();
    }
    void Report(string text,Color color){Feedback.Text=text;Feedback.ForeColor=color;}
    void ShowProgress(Item task){
      preview.Text=String.IsNullOrEmpty(task.preview)?"后台运行中，等待助手更新进度。":"最近回复    "+task.preview;
    }
    void EnableSend(){
      int size=Input.TextLength;
      count.Text=size+" / "+Limit;count.ForeColor=size>Limit?Error:Muted;
      Input.ReadOnly=timeout.Enabled;
      SendButton.Enabled=!ended && request==null && size<=Limit && !String.IsNullOrWhiteSpace(Input.Text);
      SendButton.Text=timeout.Enabled?"发送中…":"发送指令";
      SendButton.BackColor=SendButton.Enabled?Green:Color.FromArgb(221,227,232);
    }
    protected override bool ProcessCmdKey(ref Message msg,Keys keys){
      if(keys==(Keys.Control|Keys.Enter)){
        if(SendButton.Enabled)SendInstruction();
        return true;
      }
      return base.ProcessCmdKey(ref msg,keys);
    }
    void SendInstruction(){
      if(!SendButton.Enabled || request!=null || ended)return;
      request=Guid.NewGuid().ToString();
      timeout.Start();EnableSend();Report("正在等当前轮次确认接收…",Muted);
      try{submit(new{op="steer",id,turn,request,text=Input.Text});}
      catch{Unconfirmed();}
    }
    void Unconfirmed(){
      timeout.Stop();uncertain=true;
      Report("未确认送达，草稿已保留。请先核对进度，修改后可再发送。",Error);
      EnableSend();
    }
    internal void Receipt(Status reply){
      if(request==null || reply.request!=request || reply.id!=id || reply.turn!=turn)return;
      timeout.Stop();
      if(reply.ok){
        request=null;uncertain=false;accepted++;
        Input.Clear();Input.ClearUndo();
        Report("本窗口已确认接收 "+accepted+" 条指令。"+(ended?"原轮次已结束。":"可以继续追加。"),Green);
      }else{
        uncertain=reply.uncertain;
        if(!uncertain)request=null;
        Report(reply.message,Error);
      }
      EnableSend();
      if(!ended && ContainsFocus && Desktop.GetForegroundWindow()==Handle)Input.Focus();
    }
    internal void UpdateTasks(Item[] running){
      if(ended)return;
      var current=Array.Find(running,item=>item.id==id && item.turn==turn);
      if(current!=null){ShowProgress(current);return;}
      ended=true;
      preview.Text="原轮次已结束或切换。草稿不会自动发送到其他轮次。";
      if(request==null)Report("请从伴侣菜单选择正在运行的任务，或返回 ChatGPT 继续。",Muted);
      EnableSend();
    }
    internal void Disconnect(){
      ended=true;
      if(timeout.Enabled)Unconfirmed();
      preview.Text="与伴侣服务的连接已断开，请核对任务进度。";
      EnableSend();
    }
    protected override void Dispose(bool disposing){
      if(disposing)timeout.Dispose();
      base.Dispose(disposing);
    }
  }
}
