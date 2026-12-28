/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在独立 STA 进程加载待验 Windows 管理器，使用虚构授权和本窗口的真实通知图标。
 */
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class TrayCheck {
    const BindingFlags Private=BindingFlags.NonPublic|BindingFlags.Instance;
    static Type desktop;
    static Form window;
    static readonly StringWriter requests=new StringWriter();
    static int failures;

    [DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr window,int msg,IntPtr wParam,IntPtr lParam);
    [DllImport("user32.dll")]
    static extern IntPtr GetWindowDpiAwarenessContext(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool AreDpiAwarenessContextsEqual(IntPtr a,IntPtr b);

    static object Call(string name,params object[] args) {
        return desktop.GetMethod(name,Private).Invoke(window,args);
    }
    static T Field<T>(string name) {
        return (T)desktop.GetField(name,Private).GetValue(window);
    }
    static void Check(bool ok,string name) {
        if(!ok)failures++;
        Console.Error.WriteLine((ok?"PASS ":"FAIL ")+name);
    }
    static void Pump(Func<bool> ready) {
        var timer=Stopwatch.StartNew();
        do {
            Application.DoEvents();
            if(timer.ElapsedMilliseconds>5000)throw new TimeoutException("desktop event");
            Thread.Sleep(10);
        } while(!ready() || Field<bool>("busy"));
    }
    static void Settle() { Pump(()=>true); }
    static void Session(SessionSwitchReason reason) {
        Call("Session",null,new SessionSwitchEventArgs(reason));
        Settle();
    }
    static void Power(PowerModes mode) {
        Call("Power",null,new PowerModeChangedEventArgs(mode));
        Settle();
    }
    static void Broadcast() {
        int id=Field<int>("recreated");
        if(id==0)throw new Exception("TaskbarCreated unavailable");
        SendMessage(window.Handle,id,IntPtr.Zero,IntPtr.Zero);
        Settle();
    }
    static bool HasBook() {
        foreach(Control child in Field<Panel>("page").Controls)
            foreach(Control label in child.Controls)
                if(label.Text.Contains("Fixture A"))return true;
        return false;
    }
    static void Layout(string capture) {
        int actual=Field<int>("dpi");
        bool pmv2=AreDpiAwarenessContextsEqual(GetWindowDpiAwarenessContext(window.Handle),new IntPtr(-4));
        Check(pmv2,"PerMonitorV2 dpi="+actual);
        if(capture!=null) {
            using(var image=new Bitmap(window.Width,window.Height)){
                window.DrawToBitmap(image,new Rectangle(Point.Empty,image.Size));
                image.Save(capture,System.Drawing.Imaging.ImageFormat.Png);
            }
        }
        var page=Field<Panel>("page");
        var original=page.Bounds;
        foreach(int dpi in new int[]{96,120,144,168,192,144,96,actual}) {
            Call("FitWindow",dpi,window.Bounds,false);
            foreach(Control child in page.Controls) {
                if(!page.ClientRectangle.Contains(child.Bounds))throw new Exception("Clipped control "+dpi);
                foreach(Control other in page.Controls)
                    if(other!=child && other.Bounds.IntersectsWith(child.Bounds))
                        throw new Exception("Overlapping controls "+dpi);
            }
        }
        Check(original==page.Bounds && HasBook(),"96..192 round trip");
    }
    static void CheckTray(AutoResetEvent wake) {
        if(!Field<bool>("registered"))throw new Exception("Interactive shell required");
        window.Close();
        Settle();
        Check(!window.Visible && !window.IsDisposed,"close to tray");
        Broadcast();
        Check(Field<bool>("registered") && !window.Visible,"repeated TaskbarCreated");
        if(window.Visible)window.Close();
        // 删除本窗口图标后再发重建消息，不重启用户的 Explorer。
        Check((bool)Call("Tray",2u),"remove own icon");
        Broadcast();
        Check(Field<bool>("registered") && !window.Visible && (bool)Call("Tray",1u),"recreate in background");
        wake.Set();
        Pump(()=>window.Visible);
        Check(HasBook(),"launch again");
        Session(SessionSwitchReason.SessionLock);
        Check(!window.Visible && !HasBook(),"lock clears view");
        int count=requests.GetStringBuilder().Length;
        Power(PowerModes.Suspend);
        Power(PowerModes.Resume);
        Check(!HasBook() && count==requests.GetStringBuilder().Length,"resume does not unlock or read");
        Session(SessionSwitchReason.SessionUnlock);
        Check(HasBook(),"unlock refresh");
        Session(SessionSwitchReason.RemoteDisconnect);
        Session(SessionSwitchReason.SessionLock);
        Session(SessionSwitchReason.RemoteConnect);
        Check(!HasBook(),"reconnect does not unlock");
        // 模拟锁定时 Shell 拒绝登记后的状态。不能把这个注入当成真实 Explorer 故障。
        Call("Tray",2u);
        desktop.GetField("registered",Private).SetValue(window,false);
        Session(SessionSwitchReason.SessionUnlock);
        Check(window.Visible && HasBook() && Field<Panel>("page").Enabled,"no icon fallback on unlock");
        Broadcast();
        Check(Field<bool>("registered"),"tray back online");
    }
    [STAThread]
    static int Main(string[] args) {
        desktop=Assembly.LoadFrom(Path.GetFullPath(args[0])).GetType("Desktop",true);
        desktop.GetMethod("EnableDpi",BindingFlags.Static|BindingFlags.NonPublic).Invoke(null,null);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var data=new string[]{"online","Fixture","012345","Fixture A","Read only",DateTimeOffset.UtcNow.AddHours(2).ToString("o")};
        string reply=String.Join("\t",Array.ConvertAll(data,x=>Convert.ToBase64String(Encoding.UTF8.GetBytes(x))));
        var lines=new StringBuilder();
        for(int i=0;i<24;i++)lines.AppendLine(reply);
        Console.SetIn(new StringReader(lines.ToString()));
        Console.SetOut(requests);
        using(var wake=new AutoResetEvent(false)) {
            window=(Form)desktop.GetConstructors(Private)[0].Invoke(new object[]{false,wake});
            try {
                window.Show();
                Pump(HasBook);
                Layout(args.Length==2?args[1]:null);
                CheckTray(wake);
            } finally {
                Call("Quit");
                Check(window.IsDisposed,"explicit exit");
                window.Dispose();
            }
        }
        return failures==0?0:1;
    }
}
