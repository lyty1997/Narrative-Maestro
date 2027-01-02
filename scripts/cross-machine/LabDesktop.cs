// 作者：lyty1997（Vincent-lu）
// GitHub：https://github.com/lyty1997
// 文件摘要：在指定测试用户的交互桌面中操作受管安装和首配窗口，仅从标准输入接收当轮指令。
using System;
using System.Diagnostics;
using System.Linq;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using Accessibility;

sealed class LabDesktop {
    sealed class Job {
        public string action { get; set; }
        public string user { get; set; }
        public string dest { get; set; }
        public string desktop { get; set; }
        public int parent { get; set; }
        public string writer { get; set; }
        public string code { get; set; }
        public bool manual { get; set; }
    }
    static AutomationElement window;
    static int stage=10;
    static T Wait<T>(Func<T> read) where T:class {
        var timer=Stopwatch.StartNew();
        do {
            try {
                var result=read();
                if(result!=null) return result;
            } catch(ElementNotAvailableException) {}
            Thread.Sleep(180);
        } while(timer.Elapsed.TotalSeconds<35);
        throw new TimeoutException();
    }
    // 不扫描其他窗口的内容，候选不唯一时由 SingleOrDefault 拒绝继续。
    static AutomationElement[] Controls() {
        return window.FindAll(TreeScope.Descendants,Condition.TrueCondition).Cast<AutomationElement>().ToArray();
    }
    static AutomationElement Button(string label) {
        return Wait(()=>Controls().SingleOrDefault(c=>c.Current.ControlType==ControlType.Button &&
            c.Current.IsEnabled && c.Current.Name==label));
    }
    [DllImport("oleacc.dll")]
    static extern int AccessibleObjectFromWindow(IntPtr hwnd,uint objectId,ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out IAccessible accessible);
    // UIA 定位并核实当前向导的唯一可用按钮。使用它自己的可访问性默认动作，
    // 避免 Invoke 的前台焦点依赖。只执行一次，不在未知结果后补点。
    static void Press(AutomationElement button,string label) {
        var ctl=button.Current;
        if(!ctl.IsEnabled || ctl.ControlType!=ControlType.Button || ctl.Name!=label ||
            ctl.ProcessId!=window.Current.ProcessId || ctl.NativeWindowHandle==0)
            throw new InvalidOperationException();
        var iid=typeof(IAccessible).GUID;
        IAccessible target;
        const uint client=0xfffffffc;
        if(stage==26) stage=27;
        Marshal.ThrowExceptionForHR(AccessibleObjectFromWindow(new IntPtr(ctl.NativeWindowHandle),client,ref iid,out target));
        const int self=0, pushButton=43, unavailable=1;
        if(target.get_accName(self)!=label || Convert.ToInt32(target.get_accRole(self))!=pushButton ||
            (Convert.ToInt32(target.get_accState(self)) & unavailable)!=0 ||
            button.Current.ProcessId!=ctl.ProcessId || !button.Current.IsEnabled)
            throw new InvalidOperationException();
        if(stage==27) stage=28;
        target.accDoDefaultAction(self);
    }
    static void Click(string label) {
        Press(Button(label),label);
    }
    static ValuePattern Field(bool secret) {
        var element=Wait(()=>Controls().SingleOrDefault(c=>c.Current.ControlType==ControlType.Edit &&
            c.Current.IsEnabled && c.Current.IsPassword==secret));
        return (ValuePattern)element.GetCurrentPattern(ValuePattern.Pattern);
    }
    static AutomationElement Target(Job job) {
        using(var find=new ManagementObjectSearcher("SELECT ProcessId, ExecutablePath FROM Win32_Process WHERE Name='maestro-desktop.exe' AND ParentProcessId="+job.parent))
        using(var rows=find.Get()) {
            var row=rows.Cast<ManagementObject>().SingleOrDefault();
            if(row==null) return null;
            if((string)row["ExecutablePath"]!=job.desktop) throw new InvalidOperationException();
            using(var process=Process.GetProcessById(Convert.ToInt32(row["ProcessId"]))) {
                var handle=process.MainWindowHandle;
                if(handle==IntPtr.Zero) return null;
                var root=AutomationElement.FromHandle(handle);
                if(root.Current.ProcessId!=process.Id) throw new InvalidOperationException();
                return root;
            }
        }
    }
    static void Install(Job job) {
        // 初始目录的异步核对完成后才能更换目录，否则可能读到上一次的预览。
        stage=29;
        Button("预览安装");
        stage=11;
        var path=Field(false);
        stage=24;
        path.SetValue(job.dest);
        stage=25;
        Wait(()=>Field(false).Current.Value==job.dest ? job.dest : null);
        stage=26;
        Click("核对目录");
        stage=12;
        Click("预览安装");
        stage=13;
        var main=window;
        var dialog=new AndCondition(new PropertyCondition(AutomationElement.ProcessIdProperty,main.Current.ProcessId),
            new PropertyCondition(AutomationElement.NameProperty,"确认安装"));
        // WinForms 拥有的模态窗口也可能挂在主窗口的 UIA 子树。
        window=Wait(()=>main.FindAll(TreeScope.Children,dialog).Cast<AutomationElement>().SingleOrDefault() ??
            AutomationElement.RootElement.FindAll(TreeScope.Children,dialog).Cast<AutomationElement>().SingleOrDefault());
        stage=14;
        string plan=String.Join("\n",Controls().Select(c=>c.Current.Name));
        if(!plan.Contains(job.dest) || !plan.Contains("使用说明（Skill） · 跳过") ||
            !plan.Contains("Antigravity · 未找到配置") || !plan.Contains("Codex · 未找到配置") ||
            plan.Contains("尝试同步")) throw new InvalidOperationException();
        stage=15;
        var ok=Wait(()=>Controls().SingleOrDefault(c=>c.Current.ControlType==ControlType.Button &&
            c.Current.IsEnabled && c.Current.AutomationId=="1" &&
            (c.Current.Name=="确定" || c.Current.Name=="OK")));
        Press(ok,ok.Current.Name);
        stage=16;
        window=main;
        Button("打开管理窗口");
        stage=17;
        ((WindowPattern)main.GetCurrentPattern(WindowPattern.Pattern)).Close();
    }
    static void Pair(Job job) {
        stage=18;
        Click("连接写作机");
        stage=19;
        Wait(()=>Controls().SingleOrDefault(c=>Regex.IsMatch(c.Current.Name,"^未发现写作机。|^请核对地址并输入本次配对码。")));
        stage=20;
        var address=Field(false);
        if(job.action=="probe") {
            // 仅核对输入能力，使用文档示例地址，不向任何设备发起配对。
            address.SetValue("192.0.2.1");
            if(address.Current.Value!="192.0.2.1") throw new InvalidOperationException();
            stage=21;
            Field(true).SetValue("TEST-ONLY");
            Field(true).SetValue("");
            stage=22;
            Click("稍后连接");
            Button("连接写作机");
            Click("退出管理");
            return;
        }
        if(address.Current.Value!="" && address.Current.Value!=job.writer &&
            address.Current.Value!=job.writer+":43627") throw new InvalidOperationException();
        bool discovered=address.Current.Value!="" && !job.manual;
        if(!discovered) address.SetValue(job.writer+":43627");
        if(address.Current.Value!=job.writer && address.Current.Value!=job.writer+":43627")
            throw new InvalidOperationException();
        stage=21;
        Field(true).SetValue(job.code);
        stage=23;
        Click("确认连接");
        Button("打开工作台");
        Click("退出管理");
    }
    [MTAThread]
    static int Main() {
        try {
            if(!Environment.UserInteractive || !Regex.IsMatch(Environment.UserName,@"^nm-lab-[a-z0-9]{1,12}$")) return 2;
            Console.InputEncoding=Encoding.UTF8;
            var job=new JavaScriptSerializer { MaxJsonLength=4096 }.Deserialize<Job>(Console.ReadLine());
            if(job.user!=Environment.UserName || job.parent<=0) return 2;
            window=Wait(()=>Target(job));
            if(job.action=="install") Install(job);
            else if(job.action=="pair" || job.action=="probe") Pair(job);
            else return 2;
            return 0;
        // 只传阶段和异常种类，异常消息可能包含本机路径、输入框内容或委托资料。
        } catch(TimeoutException) { return 100+stage; }
        catch(ElementNotAvailableException) { return 200+stage; }
        catch(ElementNotEnabledException) { return 300+stage; }
        catch(InvalidOperationException) { return 400+stage; }
        catch(System.Runtime.InteropServices.COMException) { return 500+stage; }
        catch(UnauthorizedAccessException) { return 600+stage; }
        catch { return stage; }
    }
}
