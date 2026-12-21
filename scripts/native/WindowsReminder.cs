/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：Windows 到期提示只接收父进程的专用显示帧，锁屏和唤醒后先清空详情并复核。
 */

using System;
using System.IO;
using System.Text;
using System.Drawing;
using System.Threading;
using System.Globalization;
using System.Windows.Forms;
using System.Collections.Generic;
using Microsoft.Win32;

// 无命令入口、凭据、网络或磁盘存储。每一行只描述一个窗口项，回传临时位置、版本和用户动作。
// 父进程关闭管道，或窗口无法处理一次显示时，整个消息循环随即结束。
internal sealed class ReminderWindow : Form {
    const int MaxLine = 131072;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    readonly FlowLayoutPanel stack = new FlowLayoutPanel();
    readonly Dictionary<int, Card> cards = new Dictionary<int, Card>();
    readonly Action<string> emit;
    bool closing, locked, asleep;
    int result;

    internal ReminderWindow(Action<string> send) {
        emit = send;
        Text = "Narrative Maestro · 协作提醒";
        Font = SystemFonts.MessageBoxFont;
        AutoScaleMode = AutoScaleMode.Dpi;
        BackColor = SystemColors.Window;
        ForeColor = SystemColors.WindowText;
        Size = new Size(450, 260);
        MinimumSize = new Size(400, 220);
        StartPosition = FormStartPosition.Manual;
        MaximizeBox = false;
        TopMost = true;
        stack.Dock = DockStyle.Fill;
        stack.FlowDirection = FlowDirection.TopDown;
        stack.WrapContents = false;
        stack.AutoScroll = true;
        stack.Padding = new Padding(12);
        Controls.Add(stack);
        stack.ClientSizeChanged += delegate { LayoutCards(); };
        FormClosing += delegate(object sender, FormClosingEventArgs e) {
            if (closing || e.CloseReason != CloseReason.UserClosing) return;
            e.Cancel = true;
            foreach (Card item in cards.Values) item.Send("dismiss");
            Hide();
        };
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    void LayoutCards() {
        foreach (Card item in cards.Values)
            item.Width = Math.Max(300, stack.ClientSize.Width - stack.Padding.Horizontal - SystemInformation.VerticalScrollBarWidth - 8);
    }
    internal sealed class Card : TableLayoutPanel {
        internal readonly Button primary = new Button(), close = new Button();
        internal readonly Label text = new Label();
        internal readonly TextBox detail = new TextBox();
        readonly Action<string> emit;
        readonly string code;
        readonly string action;
        bool dismissed;

        internal Card(string id, string revision, string kind, string until, string description, Action<string> send) {
            emit = send;
            code = id + "\t" + revision + "\t";
            ColumnCount = 1;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
            Padding = new Padding(8);
            Margin = new Padding(0,0,0,8);
            BackColor = SystemColors.Control;
            ForeColor = SystemColors.ControlText;
            text.UseMnemonic = false;
            text.AutoSize = true;
            text.Dock = DockStyle.Fill;
            text.Padding = new Padding(0,4,0,6);
            Controls.Add(text);
            switch (kind) {
                case "offer":
                    text.Text = "一份写作协作将于 " + until + " 自动收回。\r\n打开后可核对助手和分享范围。";
                    action = "open"; primary.Text = "查看协作"; break;
                case "checking": text.Text = "正在向写作机核对当前授权…"; break;
                case "review":
                    if (description.Length == 0) throw new InvalidDataException();
                    text.Text = "请核对本次分享 · " + until + " 自动收回";
                    detail.ReadOnly = true; detail.Multiline = true;
                    detail.ScrollBars = ScrollBars.Vertical;
                    detail.Height = Math.Max(120, Font.Height * 7 + 12);
                    detail.Dock = DockStyle.Top;
                    detail.Text = description;
                    detail.AccessibleName = "分享范围与助手";
                    Controls.Add(detail);
                    action = "continue"; primary.Text = "继续协作"; break;
                case "signing": text.Text = "请本人完成 Windows Hello。\r\n等待写作机确认，尚未核实延长。"; break;
                case "unknown":
                    text.Text = "暂时无法核对，是否延长未知。\r\n请在原网页检查分享状态。";
                    action = "open"; primary.Text = "重新核对"; break;
                case "web": text.Text = "未完成本人验证。\r\n要继续分享，请回原网页操作。"; break;
                case "updated": text.Text = "写作机已确认，分享延长至 " + until + "。"; break;
                default: throw new InvalidDataException();
            }
            var buttons = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, Padding = new Padding(0,4,0,0) };
            close.AutoSize = true;
            close.Text = action == null ? "关闭" : "暂不继续";
            close.Click += delegate { Send("dismiss"); };
            buttons.Controls.Add(close);
            if (action != null) {
                primary.AutoSize = true;
                primary.Click += delegate { primary.Enabled = false; Send(action); };
                buttons.Controls.Add(primary);
            } else primary.Dispose();
            Controls.Add(buttons);
            if (kind != "review") detail.Dispose();
        }
        internal void Mask() {
            if (!detail.IsDisposed) detail.Clear();
            if (!primary.IsDisposed) primary.Enabled = false;
        }
        internal void Send(string choice) {
            if (dismissed) return;
            if (choice == "dismiss") { dismissed = true; Enabled = false; Mask(); }
            emit(code + choice);
        }
    }
    internal void Apply(string line) {
        string[] args = line.Split('\t');
        int id, rev;
        long millis;
        if (args.Length != 5 || !Int32.TryParse(args[0], NumberStyles.None, CultureInfo.InvariantCulture, out id)
            || !Int32.TryParse(args[1], NumberStyles.None, CultureInfo.InvariantCulture, out rev)
            || id <= 0 || rev <= 0 || !Int64.TryParse(args[3], NumberStyles.None, CultureInfo.InvariantCulture, out millis))
            throw new InvalidDataException();
        Card old;
        if (cards.TryGetValue(id, out old)) {
            cards.Remove(id); stack.Controls.Remove(old); old.Dispose();
        }
        if (args[2] != "hide") {
            string details = Utf8.GetString(Convert.FromBase64String(args[4]));
            if (args[2] != "review" && details.Length > 0) throw new InvalidDataException();
            var until = DateTimeOffset.FromUnixTimeMilliseconds(millis).LocalDateTime.ToString("MM-dd HH:mm:ss", CultureInfo.InvariantCulture);
            var part = new Card(args[0],args[1],args[2],until,details,emit);
            cards[id] = part;
            stack.Controls.Add(part);
            if (locked || asleep) part.Mask();
        }
        if (cards.Count == 0) { Hide(); return; }
        LayoutCards();
        Rectangle area = Screen.FromControl(this).WorkingArea;
        int desired = Math.Min(area.Height - 32,stack.PreferredSize.Height + Height - ClientSize.Height + 12);
        Height = Math.Max(MinimumSize.Height, desired);
        if (!Visible && !locked && !asleep) {
            Location = new Point(Math.Max(area.Left, area.Right-Width-16),Math.Max(area.Top,area.Bottom-Height-16));
            Show();
        } else if (Bottom > area.Bottom) Top = Math.Max(area.Top, area.Bottom - Height - 16);
    }

    internal void Pause(bool session, bool paused) {
        if (session) locked = paused; else asleep = paused;
        Hide();
        foreach (Card item in cards.Values) {
            item.Mask();
            item.Send("refresh");
        }
    }
    void Post(Action next) {
        try { BeginInvoke(next); } catch (InvalidOperationException) { }
    }
    void Power(object sender, PowerModeChangedEventArgs e) {
        if (e.Mode == PowerModes.Suspend || e.Mode == PowerModes.Resume)
            Post(delegate { Pause(false,e.Mode == PowerModes.Suspend); });
    }
    void Switch(object sender, SessionSwitchEventArgs e) {
        if (e.Reason == SessionSwitchReason.SessionLock || e.Reason == SessionSwitchReason.SessionUnlock)
            Post(delegate { Pause(true,e.Reason == SessionSwitchReason.SessionLock); });
    }
    void Stop(int status) {
        if (closing) return;
        closing = true;
        result = status;
        Close();
        Application.ExitThread();
    }
    void Read() {
        try {
            var input = new StreamReader(Console.OpenStandardInput(),Encoding.ASCII,false);
            var line = new StringBuilder();
            for (;;) {
                int ch = input.Read();
                if (ch < 0) { Post(delegate { Stop(line.Length == 0 ? 0 : 1); }); return; }
                if (ch == '\n') {
                    string data = line.ToString();
                    line.Clear();
                    Invoke(new Action(delegate { Apply(data); }));
                } else if (ch > 126 || (ch < 32 && ch != 9) || line.Length >= MaxLine) throw new InvalidDataException();
                else line.Append((char)ch);
            }
        } catch { Post(delegate { Stop(1); }); }
    }
    int Run() {
        if (Handle == IntPtr.Zero) return 1;
        SystemEvents.PowerModeChanged += Power;
        SystemEvents.SessionSwitch += Switch;
        try {
            Application.ThreadException += OnFailure;
            var worker = new Thread(Read) { IsBackground = true };
            Post(delegate { worker.Start(); });
            Application.Run();
            return result;
        } finally {
            Application.ThreadException -= OnFailure;
            SystemEvents.PowerModeChanged -= Power;
            SystemEvents.SessionSwitch -= Switch;
        }
    }
    void OnFailure(object sender, ThreadExceptionEventArgs e) { Stop(1); }

    [STAThread]
    public static int Main(string[] args) {
        try {
            if (args.Length != 0 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 2;
            Application.EnableVisualStyles();
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            using (var form = new ReminderWindow(delegate(string s) { Console.WriteLine(s); Console.Out.Flush(); }))
                return form.Run();
        } catch { return 1; }
    }
}
