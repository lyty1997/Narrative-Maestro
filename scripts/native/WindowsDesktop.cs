/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：当前用户图形安装、设备配对和托盘管理。通过父进程私有管道复用已登记的客户端。
 */

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Principal;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

internal sealed class Desktop : Form {
    const string Product = "Narrative Maestro";
    static readonly Color Ink = Color.FromArgb(33,52,45);
    static readonly Color Green = Color.FromArgb(38,96,78);
    static readonly Color Muted = Color.FromArgb(80,99,93);
    readonly bool setup;
    readonly Panel page = new Panel();
    readonly Label message;
    // 使用 NOTIFYICONDATAW 的 V1 前缀。只有 Shell 确认登记后，关闭按钮才允许隐藏。
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
    struct TrayData {
        public int Size;
        public IntPtr Window;
        public uint Id, Flags, Callback;
        public IntPtr Icon;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=64)] public string Tip;
    }
    [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
    static extern bool Shell_NotifyIcon(uint action, ref TrayData data);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern int RegisterWindowMessage(string name);
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr window);
    const int TrayEvent=0x8001;
    readonly int recreated=RegisterWindowMessage("TaskbarCreated");
    readonly ContextMenuStrip menu=new ContextMenuStrip();
    bool registered;
    bool Tray(uint action) {
        var data=new TrayData {Size=Marshal.SizeOf(typeof(TrayData)),Window=Handle,Id=1,
            Flags=7,Callback=TrayEvent,Icon=Icon.Handle,Tip=Product};
        return Shell_NotifyIcon(action,ref data);
    }
    // DPI 变化也会广播 TaskbarCreated。原图标仍在时，重复添加会失败。
    bool EnsureTray() {
        return Tray(1) || Tray(0);
    }
    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    static extern int GetDpiForWindow(IntPtr window);
    [StructLayout(LayoutKind.Sequential)]
    struct NativeRect { public int Left, Top, Right, Bottom; }

    // 两个编译器生成的程序都从 Main 启用 PerMonitorV2，早于任何窗口句柄。
    static void EnableDpi() {
        try { if(SetProcessDpiAwarenessContext(new IntPtr(-4)))return; }
        catch(EntryPointNotFoundException) { }
        SetProcessDPIAware();
    }
    int WindowDpi() {
        try { int value=GetDpiForWindow(Handle); if(value>0)return value; }
        catch(EntryPointNotFoundException) { }
        using(var g=CreateGraphics())return (int)Math.Round(g.DpiX);
    }

    // 所有页面（包括异步创建的控件）从 96 DPI 基准计算，避免逐次取整漂移。
    sealed class LayoutSpec {
        public Rectangle Box;
        public int Points;
        public bool Bold;
    }
    int dpi=96;
    readonly Dictionary<int,Font> fonts=new Dictionary<int,Font>();
    int Px(int value) { return (value*dpi+48)/96; }
    Font Face(int points,bool bold) {
        int key=bold?-points:points;
        Font face;
        if(!fonts.TryGetValue(key,out face)) {
            face=new Font("Microsoft YaHei UI",points*dpi/72f,
                bold?FontStyle.Bold:FontStyle.Regular,GraphicsUnit.Pixel);
            fonts.Add(key,face);
        }
        return face;
    }
    void Place(Control control,int x,int y,int w,int h,int points=10,bool bold=false) {
        control.Tag=new LayoutSpec {Box=new Rectangle(x,y,w,h),Points=points,Bold=bold};
        Arrange(control);
    }
    void Arrange(Control control) {
        var spec=control.Tag as LayoutSpec;
        if(spec==null)return;
        Rectangle r=spec.Box;
        control.Font=Face(spec.Points,spec.Bold);
        control.Bounds=Rectangle.FromLTRB(Px(r.Left),Px(r.Top),Px(r.Right),Px(r.Bottom));
        var panel=control as Panel;
        if(panel!=null && panel.AutoScroll)panel.AutoScrollPosition=Point.Empty;
        foreach(Control child in control.Controls)Arrange(child);
    }
    void FitWindow(int target,Rectangle proposed,bool center) {
        Rectangle area=Screen.FromRectangle(proposed).WorkingArea;
        SuspendLayout();
        try {
            AutoScrollPosition=Point.Empty;
            AutoScrollMinSize=Size.Empty;
            AutoScroll=false;
            if(target!=dpi) {
                var old=new List<Font>(fonts.Values);
                fonts.Clear();
                dpi=target;
                Font=Face(10,false);
                foreach(Control child in Controls)Arrange(child);
                foreach(Font face in old)face.Dispose();
            }
            var content=new Size(Px(640),Px(508));
            ClientSize=content;
            int width=Math.Min(area.Width,Width+(Height>area.Height?SystemInformation.VerticalScrollBarWidth:0));
            int height=Math.Min(area.Height,Height+(Width>area.Width?SystemInformation.HorizontalScrollBarHeight:0));
            int x=center?area.Left+(area.Width-width)/2:Math.Max(area.Left,Math.Min(area.Right-width,proposed.Left));
            int y=center?area.Top+(area.Height-height)/2:Math.Max(area.Top,Math.Min(area.Bottom-height,proposed.Top));
            SetBounds(x,y,width,height);
            AutoScrollMinSize=content;
            AutoScroll=true;
        } finally { ResumeLayout(true); }
    }
    protected override void OnLoad(EventArgs e) {
        base.OnLoad(e);
        FitWindow(WindowDpi(),Bounds,true);
    }
    protected override void WndProc(ref Message m) {
        if(m.Msg==0x02E0 && m.LParam!=IntPtr.Zero) { // WM_DPICHANGED
            var rect=(NativeRect)Marshal.PtrToStructure(m.LParam,typeof(NativeRect));
            FitWindow((int)(m.WParam.ToInt64()&0xffff),
                Rectangle.FromLTRB(rect.Left,rect.Top,rect.Right,rect.Bottom),false);
            return;
        }
        if(m.Msg==0x007E && IsHandleCreated && Visible) { // WM_DISPLAYCHANGE（含同 DPI 分辨率变化）
            BeginInvoke(new Action(()=>{if(!IsDisposed && WindowState==FormWindowState.Normal)
                FitWindow(WindowDpi(),Bounds,false);}));
        }
        if(!setup && !quitting && recreated!=0 && m.Msg==recreated) {
            registered=EnsureTray();
            if(!registered){Reveal();Note("通知区域暂不可用，请保留管理窗口。",true);}
        }
        if(!setup && m.Msg==TrayEvent && registered && !locked && m.WParam.ToInt64()==1){
            int click=m.LParam.ToInt32();
            if(click==0x203)Reveal();
            if(click==0x205){SetForegroundWindow(Handle);menu.Show(Cursor.Position);}
            return;
        }
        base.WndProc(ref m);
    }
    readonly System.Windows.Forms.Timer clock = new System.Windows.Forms.Timer();
    readonly EventWaitHandle focus;
    bool busy, locked, quitting, pairing, suspend, opened;
    bool sessionLocked, disconnected, asleep;
    readonly Stopwatch refreshClock = Stopwatch.StartNew();
    TimeSpan refreshAfter = TimeSpan.MaxValue;
    TextBox path;
    CheckBox[] skills;
    string registeredHosts;
    CheckBox command;
    Button review, remove, rescan;
    Label version;
    string selected;

    [STAThread]
    static int Main(string[] args) {
        EnableDpi();
        if(args.Length==1 && args[0]=="unregistered"){
            MessageBox.Show("此处的客户端尚未登记或已被替换。请先双击安装包中的 maestro-setup.exe，安装后从管理窗口继续。",Product);
            return 2;
        }
        if (args.Length != 1 || (args[0]!="setup" && args[0]!="home")) return 2;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (args[0]=="setup") {
            Application.Run(new Desktop(true,null));
            return 0;
        }
        // 升级期间旧程序可继续持有原版本。只有重复打开同一个安装版本才唤醒旧窗。
        string id=@"Local\NarrativeMaestro."+WindowsIdentity.GetCurrent().User.Value;
        using(var hash=System.Security.Cryptography.SHA256.Create()) {
            byte[] path=Encoding.UTF8.GetBytes(Application.ExecutablePath.ToUpperInvariant());
            id+="."+BitConverter.ToString(hash.ComputeHash(path));
        }
        bool first;
        using (var wake = new EventWaitHandle(false,EventResetMode.AutoReset,id,out first)) {
            if (!first) { wake.Set(); return 0; }
            Application.Run(new Desktop(false,wake));
        }
        return 0;
    }

    Desktop(bool install, EventWaitHandle wake) {
        setup=install;
        focus=wake;
        Text=Product+(setup?"  ·  安装与维护":"  ·  写作机");
        BackColor=Color.FromArgb(247,248,243);
        ForeColor=Ink;
        Font=Face(10,false);
        Disposed+=(s,e)=>{foreach(Font face in fonts.Values)face.Dispose();};
        StartPosition=FormStartPosition.CenterScreen;
        FormBorderStyle=FormBorderStyle.FixedSingle;
        MaximizeBox=false;
        AutoScaleMode=AutoScaleMode.None;
        ClientSize=new Size(640,508);
        Label brand=Line(this,Product,26,10,420,36,15,true);
        brand.ForeColor=Green;
        Line(this,setup?"安装与维护":"设备与授权",474,14,136,28,10,true).TextAlign=ContentAlignment.MiddleRight;
        Place(page,26,58,588,382);
        page.BackColor=Color.White;
        Controls.Add(page);
        message=Line(this,"",26,444,588,58,9,false);
        if(!setup) {
            Icon=SystemIcons.Application;
            menu.Items.Add("显示管理窗口",null,(s,e)=>Reveal());
            menu.Items.Add("打开工作台",null,async(s,e)=>{Reveal();if(!busy && !locked && !pairing)await OpenWeb();});
            menu.Items.Add("重开工作台",null,async(s,e)=>{Reveal();await ReopenWeb();});
            menu.Items.Add("刷新",null,async(s,e)=>{Reveal();if(!pairing)await RefreshStatus();});
            menu.Items.Add("退出管理",null,(s,e)=>Quit());
            registered=Tray(0);
            SystemEvents.SessionSwitch+=Session;
            SystemEvents.PowerModeChanged+=Power;
            clock.Interval=500;
            clock.Tick+=async(s,e)=>{
                if(focus.WaitOne(0)) Reveal();
                if(!busy && !locked && !pairing && refreshClock.Elapsed>=refreshAfter) await RefreshStatus();
            };
            clock.Start();
        }
        Shown+=async(s,e)=>{
            if(setup) await SetupPage();
            else await RefreshStatus();
        };
    }
    Label Line(Control box,string text,int x,int y,int w,int h,int size,bool bold) {
        var l=new Label {Text=text,AutoEllipsis=true,UseMnemonic=false,TextAlign=ContentAlignment.MiddleLeft,
            ForeColor=bold?Ink:Muted};
        Place(l,x,y,w,h,size,bold);
        box.Controls.Add(l);
        return l;
    }
    void Title(string title,string hint) {
        while(page.Controls.Count>0)page.Controls[0].Dispose();
        Line(page,title,24,14,540,38,14,true);
        Line(page,hint,24,53,540,33,10,false);
    }
    Button Action(string text,int x,int y,int width,bool primary,EventHandler click) {
        var b=new Button {Text=text, FlatStyle=FlatStyle.Flat, BackColor=primary?Green:Color.White,
             ForeColor=primary?Color.White:Green,Cursor=Cursors.Hand};
        b.FlatAppearance.BorderColor=primary?Green:Color.FromArgb(195,208,201);
        Place(b,x,y,width,38);
        b.Click+=click;
        page.Controls.Add(b);
        return b;
    }
    CheckBox Option(string text,int x,int y,int width) {
        var b=new CheckBox {Text=text};
        Place(b,x,y,width,30);
        page.Controls.Add(b);
        return b;
    }
    void Note(string text,bool failed=false) {
        message.ForeColor=failed?Color.FromArgb(150,63,39):Muted;
        message.Text=text;
    }
    async Task<string[]> Ask(params string[] values) {
        if(busy || (locked && values[0]!="close"))return null;
        busy=true;
        page.Enabled=false;
        UseWaitCursor=true;
        try {
            Console.WriteLine(String.Join("\t",Array.ConvertAll(values,v=>Convert.ToBase64String(Encoding.UTF8.GetBytes(v)))));
            string raw=await Task.Run(()=>Console.ReadLine());
            if(raw==null)throw new IOException();
            if(suspend || locked)return null;
            // Mono 默认引用集还有 Split(char, options)，Windows .NET Framework 只有数组版。
            var r=Array.ConvertAll(raw.Split(new char[]{'\t'}),v=>Encoding.UTF8.GetString(Convert.FromBase64String(v)));
            if(r[0]!="error")return r;
            Note(r[1],true);
        } catch {
            MessageBox.Show("与程序的连接已结束。请重新打开。",Product);
            quitting=true; Close();
        } finally {
            busy=false;
            if(!IsDisposed) {
                UseWaitCursor=false;
                page.Enabled=!locked;
                if(suspend)BeginInvoke(new MethodInvoker(Seal));
            }
        }
        return null;
    }
    static string Digits(CheckBox[] boxes) {
        string digits="";
        for(int i=0;i<boxes.Length;i++)if(boxes[i].Checked)digits+=(i+1).ToString();
        return digits;
    }
    async Task SetupPage() {
        Title("Narrative Maestro MCP · 随客户端安装","所有助手共用同一套工具。请选择当前用户的专用安装目录。");
        path=new TextBox();
        Place(path,24,94,403,32);
        page.Controls.Add(path);
        Action("浏览…",440,87,124,false,async(s,e)=>{
            using(var picker=new FolderBrowserDialog()){
                picker.Description="选择 Narrative Maestro 专用目录";
                if(picker.ShowDialog(this)==DialogResult.OK){path.Text=picker.SelectedPath;await Inspect();}
            }
        });
        version=Line(page,"",24,126,538,29,9,false);
        Line(page,"安装使用说明（Skill，可选）",24,169,540,30,10,true);
        skills=new[]{Option("Antigravity",24,204,152),Option("Codex / 通用",187,204,170),Option("Claude Code",368,204,192)};
        Line(page,"使用说明可多选、跳过或稍后安装，不影响 MCP 工具。",24,235,540,25,9,false);
        command=Option("同步当前用户的命令路径（可选）",24,273,490);
        remove=Action("卸载",24,320,86,false,async(s,e)=>await Preview(true));
        rescan=Action("重新检测",122,320,132,false,async(s,e)=>await Preview(false,true));
        Action("核对目录",288,320,114,false,async(s,e)=>await Inspect());
        review=Action("预览安装",412,320,152,true,async(s,e)=>await Preview(false));
        path.TextChanged+=(s,e)=>{
            selected=null;
            version.Text="目录已更改，请先核对目录。";
            review.Enabled=remove.Enabled=command.Enabled=false;
            rescan.Visible=false;
            registeredHosts=null;
            foreach(var b in skills)b.Enabled=false;
        };
        string existing=selected!=null?Path.Combine(selected,"version"):Registry.GetValue(@"HKEY_CURRENT_USER\Environment","NarrativeMaestroCommandDir","") as string;
        path.Text=String.IsNullOrEmpty(existing)?Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Narrative Maestro"):Path.GetDirectoryName(existing);
        await Inspect();
    }
    async Task Inspect() {
        Note("正在核对安装登记…");
        string dir=path.Text.Trim();
        var result=await Ask("inspect",dir);
        if(result==null)return;
        selected=dir;
        // 沿用已核对的受管入口，Skill 的选择不能改变 MCP 登记。
        registeredHosts=result[1];
        for(int i=0;i<skills.Length;i++){skills[i].Enabled=true;skills[i].Checked=result[2].Contains((i+1).ToString());}
        rescan.Visible=remove.Enabled=result[3]!="";
        command.Enabled=review.Enabled=true;
        command.Checked=remove.Enabled;
        version.Text=(remove.Enabled?"已安装 "+result[3]+"    →    ":"新安装    ")+result[4];
        Note("点击「预览安装」核对变更，确认后才会写入。");
    }
    async Task Preview(bool uninstall,bool detect=false) {
        Note("正在检查文件和助手配置…");
        var plan=await Ask(uninstall?"remove":detect?"rescan":"preview",selected,registeredHosts,Digits(skills),command.Checked?"1":"0");
        if(plan==null)return;
        if(MessageBox.Show(this,plan[1],uninstall?"确认卸载":"确认安装",MessageBoxButtons.OKCancel,
            MessageBoxIcon.Information,MessageBoxDefaultButton.Button2)!=DialogResult.OK){ Note("已取消，未改动安装。");return; }
        Note("正在应用已确认的变更…");
        var done=await Ask("commit");
        if(done==null)return;
        if(done[0]=="removed"){ Title("已卸载","请在写作机另行核对和收回作品授权。");Line(page,done[1],24,94,540,150,10,false);Note("");return; }
        Title("安装完成","可以直接连接写作机，也可以稍后双击已安装的客户端。");
        Line(page,done[1],24,88,540,78,10,false);
        Line(page,done[2],24,170,540,111,10,true);
        Action("管理安装选项",24,320,165,false,async(s,e)=>await SetupPage());
        Action("打开管理窗口",397,320,167,true,async(s,e)=>{if(await Ask("start")!=null)Close();});
        Note("已登记的助手需要重启后才能使用新入口。配对设备不会自动分享作品。");
    }

    async Task RefreshStatus() {
        if(locked || busy)return;
        pairing=false;
        refreshClock.Restart();
        refreshAfter=TimeSpan.FromMinutes(1);
        Title("正在核实连接","仅检查设备和作品授权状态，不读取正文。");
        Note("");
        var r=await Ask("refresh");
        if(IsDisposed || locked || suspend)return;
        bool online=r!=null && (r[0]=="online" || r[0]=="unknown");
        bool empty=r!=null && r[0]=="empty";
        bool legacy=r!=null && r[0]=="legacy";
        Title(online?"已连接  ·  "+r[1]:empty?"连接第一台写作机":legacy?"原连接需要核对":"暂时无法核实连接",
            online?"设备尾号 "+r[2]+"    ·    本次核验 "+DateTime.Now.ToString("HH:mm:ss"):
            empty?"请在写作机网页中打开「设置」，点击「连接新电脑」。":"已保留原设置。检查网络后刷新，切换写作机需重新配对。");
        Line(page,"本设备获准的作品",24,94,352,32,11,true);
        Action("重开工作台",418,88,146,false,async(s,e)=>await ReopenWeb()).Enabled=online;
        if(!online || r[0]=="unknown" || r.Length==3){
            Line(page,!online?"连接后可核验授权。":r[0]=="unknown"?"未能核实授权。请检查服务后刷新。":"当前没有核实到有效的单书授权。",24,137,538,53,10,false);
        } else {
            var list=new Panel {AutoScroll=true};
            Place(list,24,132,540,161);
            page.Controls.Add(list);
            int y=0;
            for(int i=3;i+2<r.Length;i+=3){
                DateTimeOffset end=DateTimeOffset.Parse(r[i+2]);
                TimeSpan left=end-DateTimeOffset.Now;
                string estimate=left.TotalSeconds>0?"本机估算剩余 "+Math.Ceiling(left.TotalMinutes)+" 分钟":"写作机确认有效";
                Line(list,r[i]+"   ·   "+r[i+1],0,y,499,30,10,true);
                Line(list,estimate+"    ·    "+end.ToLocalTime().ToString("yyyy-MM-dd HH:mm zzz")+" 截止",0,y+30,499,30,9,false);
                y+=68;
                if(left.TotalSeconds>0 && left<refreshAfter)refreshAfter=left;
            }
        }
        Action("退出管理",24,320,103,false,(s,e)=>Quit());
        Action("刷新",145,320,83,false,async(s,e)=>await RefreshStatus());
        Action(empty?"连接写作机":"重新配对",244,320,132,empty,async(s,e)=>{
            if(!empty && MessageBox.Show(this,"重新配对会新建设备登记。成功后切换目标，原作品授权不会转移。仅检查连接请取消并刷新。","重新配对",MessageBoxButtons.OKCancel,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.OK)return;
            await Pair();
        });
        Action("打开工作台",391,320,173,true,async(s,e)=>await OpenWeb()).Enabled=online;
        if(r!=null)Note(registered?"关闭后可从通知区域或双击程序重开。退出管理会断开工作台，MCP 和授权仍有效。":"托盘不可用，请保留窗口。退出管理不会撤销授权。");
    }
    async Task Pair() {
        pairing=true;
        var pending=await Ask("pending");
        if(pending==null)return;
        if(pending[0]=="pending"){
            Title("上次配对尚待核实","优先核对原申请。写作机确认设备后才会切换，原作品授权不会转移。");
            Action("返回",24,320,110,false,async(s,e)=>await RefreshStatus());
            var fresh=Action("改用新码",255,320,125,false,async(s,e)=>{
                if(MessageBox.Show(this,"仅在确认原登记无效后继续，新码将用于新建设备。","改用新码",MessageBoxButtons.OKCancel,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)==DialogResult.OK)await NewPair();
            });
            fresh.Enabled=false;
            Action("核实原申请",405,320,159,true,async(s,e)=>{
                if(await Ask("recover")!=null)await Paired();
                else if(!fresh.IsDisposed)fresh.Enabled=true;
            });
            Note("请先核实原申请，无需再次输入配对码。");
            return;
        }
        await NewPair();
    }
    async Task Paired(){
        opened=false;
        await RefreshStatus();
        if(!locked && !suspend && !IsDisposed && message.ForeColor==Muted)Note("设备已连接，尚未分享作品。");
    }
    async Task NewPair(){
        Title("配对写作机","先在写作机网页点「连接新电脑」。未发现设备时可直接填写私网地址。");
        Line(page,"写作机地址    ·    配对端口 43627",24,94,530,30,10,true);
        var host=new ComboBox();
        Place(host,24,131,382,33);
        page.Controls.Add(host);
        var code=new TextBox { UseSystemPasswordChar=true, MaxLength=32,ShortcutsEnabled=false };
        Line(page,"八位配对码",24,183,530,32,10,true);
        Place(code,24,222,382,33);
        page.Controls.Add(code);
        Action("重新查找",425,125,139,false,async(s,e)=>await FindWriter(host));
        Action("稍后连接",24,320,124,false,async(s,e)=>await RefreshStatus());
        Action("确认连接",405,320,159,true,async(s,e)=>{
            Note("正在核验写作机和设备登记…");
            string value=code.Text;
            code.Clear();
            var result=await Ask("pair",host.Text,value);
            if(result!=null)await Paired();
            else if(!suspend && !locked && !IsDisposed) {
                string failure=message.Text;
                var state=await Ask("pending");
                if(state!=null && state[0]=="pending")await Pair();
                else Note(failure,true);
            }
        });
        await FindWriter(host);
    }
    async Task FindWriter(ComboBox box) {
        Note("正在局域网内查找…");
        var result=await Ask("discover");
        if(result==null)return;
        string manual=box.Text;
        box.Items.Clear();
        for(int i=1;i<result.Length;i++)box.Items.Add(result[i]);
        if(manual!="")box.Text=manual;
        else if(result.Length==2)box.SelectedIndex=0;
        Note(result.Length==1?"未发现写作机。可填写网页显示的地址，配对码过期请在网页重新获取。":"请核对地址并输入本次配对码。连接成功后仍需单独授权作品。");
    }
    async Task ReopenWeb() {
        if(busy || locked || pairing || suspend)return;
        if(MessageBox.Show(this,"重开会断开所有旧工作台页面。请先保存或复制未提交的修改。新页面需要重新登录，已有作品授权不受影响。","重开工作台",MessageBoxButtons.OKCancel,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.OK)return;
        if(!busy && !locked && !pairing && !suspend)await OpenWeb(true);
    }
    async Task OpenWeb(bool reopen=false) {
        Note("正在核实写作机并打开默认浏览器…");
        var r=await Ask(reopen?"reopen":"open");
        if(r==null)return;
        if(r[0]!="opened"){ Note("请先核实设备连接。",true);return; }
        try {
            opened=true;
            Process.Start(new ProcessStartInfo(r[1]) { UseShellExecute=true });
            Note("已请求浏览器打开工作台。请在浏览器中登录作者账号。");
            return;
        }catch{
            opened=false;
        }
        await Ask("close");
        Note("无法打开浏览器，请检查默认浏览器设置。",true);
    }
    void Reveal() {
        if(locked)return;
        Show();
        WindowState=FormWindowState.Normal;
        // 隐藏在托盘期间远程桌面可能更换了显示器或工作区。
        FitWindow(WindowDpi(),Bounds,false);
        Activate();
    }
    void Session(object sender,SessionSwitchEventArgs e) {
        PostPrivacy(()=>{
            switch(e.Reason) {
                case SessionSwitchReason.SessionLock: sessionLocked=true;break;
                case SessionSwitchReason.SessionUnlock: sessionLocked=false;break;
                case SessionSwitchReason.RemoteDisconnect:
                case SessionSwitchReason.ConsoleDisconnect: disconnected=true;break;
                case SessionSwitchReason.RemoteConnect:
                case SessionSwitchReason.ConsoleConnect: disconnected=false;break;
                default: return;
            }
            Privacy();
        });
    }
    void Power(object sender,PowerModeChangedEventArgs e) {
        if(e.Mode!=PowerModes.StatusChange)PostPrivacy(()=>{
            asleep=e.Mode==PowerModes.Suspend;
            Privacy();
        });
    }
    void PostPrivacy(MethodInvoker action) {
        // SystemEvents 可能在窗口退订前已经发出回调。
        try {
            BeginInvoke(new MethodInvoker(()=>{if(!IsDisposed && !quitting)action();}));
        } catch(InvalidOperationException) {
            if(IsHandleCreated && !Disposing && !IsDisposed)throw;
        }
    }
    void Privacy() {
        // 恢复电源或重连桌面都不能单独解除会话锁。
        bool hide=sessionLocked || disconnected || asleep;
        if(locked==hide)return;
        locked=hide;
        if(!hide){
            if(!registered)Reveal();
            if(!busy && !suspend)Seal();
            return;
        }
        menu.Close();
        Hide();
        Title("已暂停显示","");
        Note("");
        suspend=true;
        if(busy)Console.WriteLine("cancel");
        else Seal();
    }
    async void Seal() {
        suspend=false;
        pairing=false;
        await Ask("close");
        opened=false;
        if(!locked && !IsDisposed)await RefreshStatus();
    }
    void Quit() {
        if(opened && MessageBox.Show(this,"退出会关闭浏览器与写作机的连接。请先保存编辑。不会结束作品授权或 MCP。",Product,MessageBoxButtons.OKCancel)!=DialogResult.OK)return;
        quitting=true;
        Close();
    }
    protected override void OnFormClosing(FormClosingEventArgs e) {
        if((e.CloseReason==CloseReason.UserClosing || e.CloseReason==CloseReason.None) && !quitting) {
            if(!setup){
                e.Cancel=true;
                registered=EnsureTray();
                if(registered)Hide();
                else Note("托盘登记失败，已保留窗口。可使用「退出管理」。",true);
                return;
            }
            if(setup && busy){e.Cancel=true;return;}
        }
        base.OnFormClosing(e);
    }
    protected override void OnFormClosed(FormClosedEventArgs e) {
        if(!setup) {
            SystemEvents.SessionSwitch-=Session;
            SystemEvents.PowerModeChanged-=Power;
        }
        clock.Dispose();
        if(registered)Tray(2);
        menu.Dispose();
        base.OnFormClosed(e);
    }
}
