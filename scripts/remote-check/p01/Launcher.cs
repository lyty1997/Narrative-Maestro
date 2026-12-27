// 作者：lyty1997（Vincent-lu）
// GitHub：https://github.com/lyty1997
// 文件摘要：仅在试验账户中启动独立 P01 包，短码经匿名管道交给同包组件，不落盘。
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

sealed class Launcher : Form {
    readonly TextBox code = new TextBox();
    readonly Label result = new Label();
    readonly Button run = new Button();
    readonly string worker = Path.Combine(Path.GetDirectoryName(typeof(Launcher).Assembly.Location), "check.exe");
    bool busy;

    [STAThread]
    static void Main() {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new Launcher());
    }

    static string EnvironmentLabel() {
        using (var identity = WindowsIdentity.GetCurrent()) {
            var admin = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            if (identity.Groups == null || identity.Groups.Contains(admin)) return "管理员账户 · 仅预验";
        }
        const string key = @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Internet Settings";
        bool configured = Convert.ToInt32(Registry.GetValue(key, "ProxyEnable", 0)) != 0 ||
            !String.IsNullOrEmpty(Convert.ToString(Registry.GetValue(key, "AutoConfigURL", "")));
        return "标准账户 · " + (configured ? "已设置代理或脚本" : "未设置手动代理或脚本");
    }

    Launcher() {
        Text = "Narrative Maestro   /   P01";
        AutoScaleMode = AutoScaleMode.Dpi;
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        ClientSize = new Size(520, 360);
        BackColor = Color.FromArgb(250, 249, 244);
        ForeColor = Color.FromArgb(35, 63, 53);
        Font = new Font("Microsoft YaHei UI", 10);
        Controls.Add(new Label { Text = "连接测试写作机", Font = new Font(Font.FontFamily, 16, FontStyle.Bold),
            Bounds = new Rectangle(28, 22, 450, 40) });
        Controls.Add(new Label { Text = Target.Host + "    ·    " + EnvironmentLabel(),
            Bounds = new Rectangle(30, 69, 470, 28) });
        Controls.Add(new Label { Text = "首次使用会为当前账户安装一份独立测试程序。输入写作机网页上的设备码。已配对可留空。无需分享作品。",
            Bounds = new Rectangle(30, 108, 460, 56) });
        code.SetBounds(30, 178, 214, 38);
        code.Font = new Font(Font.FontFamily, 15);
        code.AccessibleName = "设备配对码";
        code.UseSystemPasswordChar = true;
        code.MaxLength = 9;
        Controls.Add(code);
        run.Text = "连接并验证";
        run.FlatStyle = FlatStyle.Flat;
        run.BackColor = ForeColor;
        run.ForeColor = Color.White;
        run.SetBounds(260, 176, 230, 42);
        run.Click += Start;
        Controls.Add(run);
        AcceptButton = run;
        result.Text = "浏览器将打开三个测试页。请全部保留到验证结束。";
        result.SetBounds(30, 241, 464, 100);
        Controls.Add(result);
        FormClosing += (sender, args) => { args.Cancel = busy && args.CloseReason == CloseReason.UserClosing; };
    }

    async void Start(object sender, EventArgs args) {
        if (busy) return;
        busy = true;
        run.Enabled = code.Enabled = false;
        result.Text = "正在核对程序与连接，请稍候…";
        try {
            var value = code.Text;
            code.Clear();
            int status = await Task.Run(() => Check(value));
            switch (status) {
                case 0:
                    result.Text = "通过  ·  一次合成登录，两个同源页均收到实时事件，异端口未登录。测试入口已关闭，可以关闭浏览器测试页。";
                    break;
                case 11:
                    result.Text = "配对或连接未完成。请核对网页配对窗口、设备码和 OpenSSH。已登记时请留空重试。";
                    break;
                case 12:
                    result.Text = "设备已连接，网页测试未完成。请核对联调时间和浏览器，留空重试，无需重新配对。";
                    break;
                default:
                    result.Text = "未能核验本机安装。请保留现场，报告安装阶段失败。";
                    break;
            }
        } catch {
            result.Text = "未能启动配套组件。请核对测试包是否完整。";
        } finally {
            busy = false;
            run.Enabled = code.Enabled = true;
        }
    }

    int Check(string value) {
        using (var file = File.OpenRead(worker))
        using (var hash = SHA256.Create()) {
            if (BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "") != Target.Digest) return 10;
            var config = new ProcessStartInfo(worker, "test") {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
                RedirectStandardOutput = true, RedirectStandardError = true,
                WorkingDirectory = Path.GetDirectoryName(worker)
            };
            using (var process = Process.Start(config)) {
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                using (var input = process.StandardInput) {
                    input.Write(value);
                }
                if (!process.WaitForExit(350000)) {
                    process.Kill();
                    process.WaitForExit();
                    return 12;
                }
                return process.ExitCode;
            }
        }
    }
}
