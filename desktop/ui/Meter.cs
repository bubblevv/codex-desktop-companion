using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Windows.Forms;
using System.Globalization;

namespace Pirten {
  sealed partial class Strip : Form {
    static readonly Color Ink=Color.FromArgb(241,245,249), Muted=Color.FromArgb(174,188,204),
      Mint=Color.FromArgb(94,232,188), Gold=Color.FromArgb(255,199,99), Red=Color.FromArgb(255,124,116),
      Base=Color.FromArgb(24,30,39), Rule=Color.FromArgb(65,77,91);
    static string Num(int? n){return n.HasValue?n.Value.ToString():"—";}
    static string Speed(Status s){return s.speed.HasValue?s.speed.Value.ToString("0.#",CultureInfo.InvariantCulture):"—";}
    static string Money(string value){return String.IsNullOrEmpty(value)?"—":"$"+value;}
    static string Percent(Status s){return s.hit.HasValue?s.hit+"%":"—";}
    static int Px(float scale,int n){return (int)Math.Round(scale*n);}
    static GraphicsPath Rounded(int w,int h,int radius){
      int d=2*radius;
      var p=new GraphicsPath();
      p.AddArc(0,0,d,d,180,90);p.AddArc(w-d,0,d,d,270,90);
      p.AddArc(w-d,h-d,d,d,0,90);p.AddArc(0,h-d,d,d,90,90);p.CloseFigure();
      return p;
    }
    static void Signal(Graphics g,float dpi,int x,int y,Color color){
      using(var pen=new Pen(color,Math.Max(2,2.3f*dpi))){
        pen.StartCap=LineCap.Round;pen.EndCap=LineCap.Round;
        for(int i=0;i<3;i++){
          int h=Px(dpi,3+i*4),left=x+Px(dpi,i*5);
          g.DrawLine(pen,left,y+Px(dpi,6),left,y+Px(dpi,6)-h);
        }
      }
    }
    const int WidthFull=78,WidthSmall=66;
    const int CallLimit=95,RoundLimit=80,WarningMargin=5;
    static string LimitHint(){
      return "本地提醒    助手 "+RoundLimit+" 轮 / 调用 "+CallLimit+" 次，续接以上游报错为准";
    }
    static Color Accent(Status s){
      if(s.scanError || !String.IsNullOrEmpty(s.problem) || s.cap!=null ||
         s.calls>=CallLimit || s.assistant>=RoundLimit)return Red;
      if(s.calls>=CallLimit-WarningMargin || s.assistant>=RoundLimit-WarningMargin)return Gold;
      return !s.calls.HasValue || s.id==null ? Muted : Mint;
    }
    static Size MeterSize(Status s,float d,bool small,bool minimal){
      bool idle=s.id==null || !s.calls.HasValue;
      int h=idle?118:minimal?124:small?211:365;
      return new Size(Px(d,small||minimal?WidthSmall:WidthFull),Px(d,h));
    }
    static bool Render(Graphics g,Status s,float d,bool small,bool minimal){
      Size size=MeterSize(s,d,small,minimal);
      int w=size.Width,h=size.Height;
      bool idle=!s.calls.HasValue||s.id==null;
      Color accent=Accent(s);
      Color assistantInk=s.assistant>=RoundLimit ? Red : s.assistant>=RoundLimit-WarningMargin ? Gold : Ink;
      g.SmoothingMode=SmoothingMode.AntiAlias;
      g.Clear(Base);
      bool fits=true;
      using(var rule=new Pen(Rule,Math.Max(1,d)))
      using(var dots=new SolidBrush(Muted)){
        Signal(g,d,Px(d,12),Px(d,16),accent);
        for(int i=0;i<3;i++)g.FillEllipse(dots,w-Px(d,23-5*i),Px(d,15),Px(d,2),Px(d,2));
        Action<int> line=y=>g.DrawLine(rule,Px(d,10),Px(d,y),w-Px(d,10),Px(d,y));
        Action<string,int,int,Color,bool> center=(value,y,px,ink,bold)=>{
          var flags=TextFormatFlags.NoPadding|TextFormatFlags.NoPrefix|TextFormatFlags.SingleLine|TextFormatFlags.VerticalCenter|TextFormatFlags.HorizontalCenter;
          for(int n=px;n>=9;n--){
            using(var font=new Font("Microsoft YaHei UI",n*d,bold?FontStyle.Bold:FontStyle.Regular,GraphicsUnit.Pixel)){
              var measured=TextRenderer.MeasureText(g,value,font,new Size(3000,h),
                TextFormatFlags.NoPadding|TextFormatFlags.NoPrefix|TextFormatFlags.SingleLine);
              if(measured.Width>w-Px(d,6) && n>9)continue;
              var box=new Rectangle(0,Px(d,y)-measured.Height/2,w,measured.Height);
              fits&=measured.Width<=w-Px(d,6) && box.Top>=0 && box.Bottom<=h;
              TextRenderer.DrawText(g,value,font,box,ink,flags|TextFormatFlags.EndEllipsis);
              break;
            }
          }
        };
        line(31);
        if(idle){
          string msg=s.id==null?(s.mode??"正在连接"):"暂无记录";
          if(msg.Contains("同名"))msg="同名会话";
          else if(msg.Contains("选择"))msg="选择会话";
          else if(msg.Length>5)msg="读取会话";
          center(msg,49,12,Ink,true);
          center("点击菜单",68,11,Muted,false);
        }else if(minimal){
          center("成功 "+Num(s.calls),48,12,accent,true);
          center("用户 "+Num(s.users),67,12,Ink,true);
          center("助手 "+Num(s.assistant),86,12,assistantInk,true);
        }else{
          Action<string,string,int,Color,int> metric=(caption,value,y,ink,px)=>{
            center(caption,y,11,Muted,false);
            center(value,y+21,px,ink,true);
          };
          metric(s.mode=="手动选择"?"成功·固定":"成功次数",Num(s.calls),43,accent,18);
          int left=Px(d,11);
          int bar=w-2*left;
          using(var fill=new SolidBrush(accent))
          using(var track=new SolidBrush(Rule)){
            g.FillRectangle(track,left,Px(d,79),bar,Px(d,2));
            g.FillRectangle(fill,left,Px(d,79),Math.Min(CallLimit,s.calls.Value)*bar/CallLimit,Px(d,2));
          }
          center("主"+Num(s.mainCalls)+"  子"+Num(s.agentCalls),94,11,Ink,true);
          metric("用户轮",Num(s.users),114,Ink,17);
          metric("助手轮",Num(s.assistant),155,assistantInk,17);
          if(!small){
            line(193);
            metric("tok/s",Speed(s),210,Ink,15);
            metric("命中率",Percent(s),255,Ink,15);
            metric("本次费用",Money(s.total),300,Ink,14);
          }
        }
        int footer=idle?85:minimal?99:small?188:341;
        line(footer);
        string state=!String.IsNullOrEmpty(s.problem)?"待就绪":s.scanError?"巡检异常":
          s.last!=null && s.last.phase!=null?s.last.phase:s.pending>0?"续接中":
          s.id==null && s.globalEnabled?"总开关开":s.enabled?"续接开":"续接关";
        center(state,idle?101:minimal?111:small?199:353,11,s.scanError?Red:s.pending>0?Gold:s.enabled?Mint:Muted,true);
      }
      return fits;
    }
    protected override void OnPaint(PaintEventArgs e){
      Render(e.Graphics,status,scale,compact,mini);
      using(var path=Rounded(Width-1,Height-1,Px(scale,12)))
      using(var pen=new Pen(Rule))e.Graphics.DrawPath(pen,path);
    }
    public static bool Preview(string file){
      var samples=new[]{
        new Status{id="demo",calls=48,mainCalls=36,agentCalls=12,users=4,assistant=35,speed=33.9,hit=96,total="2.41",enabled=true},
        new Status{id="demo",calls=92,mainCalls=64,agentCalls=28,users=6,assistant=63,enabled=true},
        new Status{id="demo",calls=84,mainCalls=81,agentCalls=3,users=10,assistant=80,enabled=true,pending=1},
        new Status{mode="同名会话，请选择"}
      };
      bool fits=Accent(new Status{id="demo",calls=89,assistant=74})==Mint &&
        Accent(new Status{id="demo",calls=90})==Gold && Accent(new Status{id="demo",calls=95})==Red &&
        Accent(new Status{id="demo",calls=82,assistant=75})==Gold && Accent(samples[2])==Red &&
        Accent(new Status{id="demo",calls=2,cap="context"})==Red;
      using(var sheet=new Bitmap(682,778))
      using(var surface=Graphics.FromImage(sheet)){
        surface.Clear(Color.FromArgb(240,243,248));
        int x=24;
        for(int i=0;i<samples.Length;i++){
          var s=samples[i];
          var sz=MeterSize(s,2,i!=0,i==2);
          using(var b=new Bitmap(sz.Width,sz.Height))
          using(var g=Graphics.FromImage(b))
          using(var outline=Rounded(sz.Width-1,sz.Height-1,24)){
            g.SetClip(outline);
            fits&=Render(g,s,2,i!=0,i==2);
            surface.DrawImageUnscaled(b,x,24);
          }
          x+=sz.Width+32;
        }
        foreach(float d in new[]{1.0f,1.25f,1.5f,1.75f,2.0f,2.5f})
          foreach(var sample in samples)
            for(int mode=0;mode<3;mode++){
              var sz=MeterSize(sample,d,mode>0,mode==2);
              using(var panel=new Bitmap(sz.Width,sz.Height))
              using(var g=Graphics.FromImage(panel))
                fits&=Render(g,sample,d,mode>0,mode==2) && sz.Width<sz.Height && sz.Width<Px(d,80);
            }
        sheet.Save(file,ImageFormat.Png);
      }
      return fits;
    }
  }
}
