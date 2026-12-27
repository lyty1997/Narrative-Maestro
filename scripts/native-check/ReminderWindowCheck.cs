/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在独立的测试可执行程序中核对通知、明确点击、锁屏清除和关闭。
 */

using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Windows.Forms;

// 只与本次测试构建的窗体链接。测试动作不能从发行程序、命令行或管道触发。
internal static class ReminderWindowCheck {
    static void Check(bool ok, int phase) {
        if (!ok) throw new InvalidOperationException("Window check " + phase);
    }
    [STAThread]
    public static int Main() {
        Application.EnableVisualStyles();
        var events = new List<string>();
        using (var form = new ReminderWindow(events.Add)) {
            const string title = "核对书名 · 林海与星空";
            string detail = Convert.ToBase64String(Encoding.UTF8.GetBytes("Antigravity\r\n" + title));
            var stack = (FlowLayoutPanel)form.Controls[0];
            form.Apply("1\t1\toffer\t1828932300000\t");
            form.Apply("2\t2\toffer\t1828932300000\t");
            Application.DoEvents();
            Check(form.Visible && stack.Controls.Count == 2 && !form.Text.Contains(title),1);
            var first = (ReminderWindow.Card)stack.Controls[0];
            Check(first.primary.Visible && first.close.Visible && !first.text.Text.Contains(title),2);
            first.primary.PerformClick();
            first.primary.PerformClick();
            Check(events.Count == 1 && events[0] == "1\t1\topen",3);
            form.Apply("1\t3\tchecking\t1828932300000\t");
            form.Apply("1\t4\treview\t1828932300000\t"+detail);
            var book = (ReminderWindow.Card)stack.Controls[1];
            Application.DoEvents();
            Check(book.detail.Visible && book.detail.Text.Contains(title) && !form.Text.Contains(title),4);
            book.primary.PerformClick();
            Check(events.Count == 2 && events[1] == "1\t4\tcontinue",5);
            book.close.PerformClick();
            Check(events[2] == "1\t4\tdismiss" && book.detail.Text.Length == 0,6);
            form.Apply("1\t5\thide\t0\t");
            form.Apply("2\t6\treview\t1828932300000\t"+detail);
            var late = (ReminderWindow.Card)stack.Controls[0];
            form.Pause(true,true);
            late.primary.PerformClick();
            Check(!form.Visible && late.detail.Text.Length==0 && events.Count==4 && events[3]=="2\t6\trefresh",7);
            form.Pause(true,false);
            Check(!form.Visible && !late.primary.Enabled && events.Count==5,8);
            form.Apply("2\t7\tunknown\t1828932300000\t");
            form.Pause(false,true);
            form.Pause(false,false);
            Check(!form.Visible && events.Count==7,9);
            form.Apply("2\t8\thide\t0\t");
            Check(!form.Visible && stack.Controls.Count==0,10);
            try {form.Apply("1\t9\toffer\t1828932300000\t"+detail);return 11;}
            catch(InvalidDataException) {}
        }
        Console.WriteLine("Window isolation OK");
        return 0;
    }
}
