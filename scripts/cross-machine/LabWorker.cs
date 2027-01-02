// 作者：lyty1997（Vincent-lu）
// GitHub：https://github.com/lyty1997
// 文件摘要：168 两个低权限固定任务的无参数入口，只启动本机核准的完整执行器，丢失父进程即收束任务树。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;

internal static class LabWorker {
    private const string Root = @"C:\ProgramData\NarrativeMaestroLab\managed";
    private const string Runtime = Root + @"\runtime";
    private const string Pin = Root + @"\approved-runner.sha256";
    private const string Stop = Root + @"\STOP";
    private const string Node = "b1ace379282a421fdd144e7b4b6870bec23daba268f8919e3405b307d7c5500e";
    private const string Domain = "S-1-5-21-2676549432-1928465842-3074821527-";

    private static bool Account() {
        using (WindowsIdentity user = WindowsIdentity.GetCurrent()) {
            if (Process.GetCurrentProcess().SessionId != 0 || user.User == null || user.Groups == null)
                return false;
            bool batch = false;
            foreach (IdentityReference group in user.Groups) {
                if (group.Value == "S-1-5-32-544") return false;
                if (group.Value == "S-1-5-3") batch = true;
            }
            var name = Environment.UserName.ToLowerInvariant();
            if (!batch || (name != "nm-lab-a" && name != "nm-lab-b")) return false;
            return user.User.Value == Domain + (name == "nm-lab-a" ? "1003" : "1004")
                && String.Equals(user.Name, @"nm-35d23f71\" + name, StringComparison.OrdinalIgnoreCase)
                && String.Equals(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    @"C:\Users\" + name, StringComparison.OrdinalIgnoreCase);
        }
    }
    private static bool Machine() {
        if (!String.Equals(Environment.MachineName, "nm-35d23f71", StringComparison.OrdinalIgnoreCase))
            return false;
        using (var query = new ManagementObjectSearcher("SELECT UUID FROM Win32_ComputerSystemProduct"))
        using (var rows = query.Get()) {
            if (rows.Count != 1) return false;
            foreach (ManagementObject row in rows)
                return String.Equals(row["UUID"] as string, "35d23f71-14f3-4621-a6ff-ec6451273084",
                    StringComparison.OrdinalIgnoreCase);
        }
        return false;
    }
    private static void Plain(string path) {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new IOException();
    }
    private static bool Present(string path) {
        try { Plain(path); return true; }
        catch (FileNotFoundException) { return false; }
    }
    private static string Hex(byte[] hash) {
        return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
    }
    private static void Collect(string folder, List<string> names, int depth) {
        Plain(folder);
        if (depth > 24) throw new IOException();
        foreach (var entry in Directory.GetFileSystemEntries(folder)) {
            Plain(entry);
            if (Directory.Exists(entry)) Collect(entry, names, depth + 1);
            else {
                names.Add(entry.Substring(Runtime.Length + 1).Replace('\\', '/'));
                if (names.Count > 4096) throw new IOException();
            }
        }
    }
    // 文件名与摘要使用独立分隔符，同受管程序按相对路径的 UTF-16 序数排序。
    private static string Measure() {
        var names = new List<string>();
        Collect(Runtime, names, 0);
        names.Sort(StringComparer.Ordinal);
        if (!names.Contains("node.exe") || !names.Contains("windows-task.mjs")) throw new IOException();
        long size = 0;
        var text = new StringBuilder();
        using (var sha = SHA256.Create()) {
            foreach (var name in names) {
                using (var stream = File.OpenRead(Path.Combine(Runtime, name))) {
                    size = checked(size + stream.Length);
                    if (size > 512L * 1024 * 1024) throw new IOException();
                    string hash = Hex(sha.ComputeHash(stream));
                    if (name == "node.exe" && hash != Node) throw new IOException();
                    text.Append(name).Append('\0').Append(hash).Append('\n');
                }
            }
            return Hex(sha.ComputeHash(Encoding.UTF8.GetBytes(text.ToString())));
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, uint length);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    // 只编译 x64。JOBOBJECT_EXTENDED_LIMIT_INFORMATION 的其余限制均为零。
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    private struct Limits { [FieldOffset(16)] public uint LimitFlags; }

    private static int Start(string pin) {
        var info = new ProcessStartInfo(Runtime + @"\node.exe", "--no-global-search-paths windows-task.mjs") {
            WorkingDirectory = Runtime, UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true
        };
        info.EnvironmentVariables.Clear();
        foreach (var key in new[] { "SystemRoot", "windir", "SystemDrive", "ProgramData", "ProgramFiles",
            "ProgramFiles(x86)", "ProgramW6432", "USERDOMAIN", "USERNAME", "USERPROFILE", "ALLUSERSPROFILE",
            "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "COMPUTERNAME", "HOMEDRIVE", "HOMEPATH", "OS" }) {
            string value = Environment.GetEnvironmentVariable(key);
            if (value != null) info.EnvironmentVariables[key] = value;
        }
        info.EnvironmentVariables["PATH"] = @"C:\Windows\System32;C:\Windows;C:\Windows\System32\OpenSSH";
        info.EnvironmentVariables["ComSpec"] = @"C:\Windows\System32\cmd.exe";
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return 35;
        try {
            var limits = new Limits { LimitFlags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits))) return 35;
            using (var child = Process.Start(info)) {
                if (child == null) return 35;
                if (!AssignProcessToJobObject(job, child.Handle)) {
                    child.StandardInput.Close();
                    if (!child.WaitForExit(5000)) child.Kill();
                    return 35;
                }
                if (Present(Stop) || File.ReadAllText(Pin) != pin) return 33;
                // 控制端没有此管道。任务树已受管才放行，管道只传执行器的公开摘要。
                var data = Encoding.ASCII.GetBytes(pin);
                child.StandardInput.BaseStream.Write(data, 0, data.Length);
                child.StandardInput.Close();
                while (!child.WaitForExit(500)) {
                    if (Present(Stop) || !Present(Pin) || File.ReadAllText(Pin) != pin) return 33;
                }
                return child.ExitCode;
            }
        } finally { CloseHandle(job); }
    }
    public static int Main(string[] args) {
        try {
            if (args.Length != 0 || !Environment.Is64BitProcess || !Machine()) return 30;
            if (!Account()) return 31;
            for (DirectoryInfo part = new DirectoryInfo(Root); part != null; part = part.Parent)
                Plain(part.FullName);
            if (AppDomain.CurrentDomain.BaseDirectory != Root + @"\") return 30;
            if (Present(Stop)) return 33;
            if (!Present(Pin)) return 32;
            string pin = File.ReadAllText(Pin);
            if (!Regex.IsMatch(pin, @"\A[0-9a-f]{64}\z") || Measure() != pin) return 34;
            return Start(pin);
        } catch { return 34; }
    }
}
