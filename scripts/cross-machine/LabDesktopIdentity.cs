// 作者：lyty1997（Vincent-lu）
// GitHub：https://github.com/lyty1997
// 文件摘要：168 本机管理员单独准备回执身份，生成期间只使用受限目录，不授予调度和服务权限。
using System;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

internal static class LabDesktopIdentity {
    private const string Root = @"C:\ProgramData\NarrativeMaestroLab";
    private const string Managed = Root + @"\managed";
    private const string Home = Managed + @"\identity";
    private const string Runtime = Root + @"\runner25\node.exe";
    private const string Admin = "S-1-5-32-544";
    private const string SystemSid = "S-1-5-18";
    private const string Program = @"
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
process.exitCode = 2;
if (process.platform !== 'win32' || process.version !== 'v26.15.1' ||
    process.cwd() !== 'C:\\ProgramData\\NarrativeMaestroLab\\managed\\identity') throw Error();
const keyFile = path.join('private','desktop.pk8');
if (fs.readdirSync('.').length !== 1 || fs.readdirSync('private').length) throw Error();
const {privateKey,publicKey} = crypto.generateKeyPairSync('ed25519');
const bytes = privateKey.export({type:'pkcs8',format:'der'});
try { fs.writeFileSync(keyFile,bytes,{flag:'wx',flush:true}); } finally { bytes.fill(0); }
const again = fs.readFileSync(keyFile);
try {
  const saved = crypto.createPrivateKey({key:again,type:'pkcs8',format:'der'});
  if (!crypto.createPublicKey(saved).equals(publicKey)) throw Error();
} finally { again.fill(0); }
const exported = publicKey.export({type:'spki',format:'der'}).toString('base64url')+'\n';
if(exported.length !== 60) throw Error();
fs.writeFileSync('desktop.pub',exported,{flag:'wx',flush:true});
if (fs.readFileSync('desktop.pub','utf8') !== exported) throw Error();
process.exitCode = 0;
";
    [DllImport("kernel32.dll")]
    private static extern uint WTSGetActiveConsoleSessionId();

    private static void Require(bool ok) { if (!ok) throw new InvalidOperationException(); }

    private static void CheckACL(string path, bool exclusive) {
        var attributes = File.GetAttributes(path);
        Require((attributes & FileAttributes.ReparsePoint) == 0);
        FileSystemSecurity acl;
        if ((attributes & FileAttributes.Directory) != 0) acl = Directory.GetAccessControl(path);
        else acl = File.GetAccessControl(path);
        var sid = typeof(SecurityIdentifier);
        string owner = acl.GetOwner(sid).Value;
        Require(owner == Admin || owner == SystemSid);
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, sid)) {
            string subject = rule.IdentityReference.Value;
            if (subject == Admin || subject == SystemSid || rule.AccessControlType == AccessControlType.Deny)
                continue;
            Require(!exclusive && ((int)rule.FileSystemRights & 0xd0156) == 0);
        }
    }

    private static string Digest(string file) {
        using (var sha = SHA256.Create())
        using (var input = File.OpenRead(file))
            return BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }
    private static void Verify() {
        Require(Environment.MachineName.ToLowerInvariant() == "nm-35d23f71");
        Require(!Console.IsInputRedirected && !Console.IsOutputRedirected && Environment.UserInteractive);
        uint id = (uint)Process.GetCurrentProcess().SessionId;
        Require(id > 0 && id == WTSGetActiveConsoleSessionId());
        using (var current = WindowsIdentity.GetCurrent()) {
            Require(new WindowsPrincipal(current).IsInRole(WindowsBuiltInRole.Administrator));
        }
        using (var query = new ManagementObjectSearcher("SELECT UUID FROM Win32_ComputerSystemProduct"))
        using (var rows = query.Get()) {
            Require(rows.Count == 1);
            foreach (ManagementObject row in rows)
                Require(String.Equals(row["UUID"] as string, "35d23f71-14f3-4621-a6ff-ec6451273084", StringComparison.OrdinalIgnoreCase));
        }
        Require(AppDomain.CurrentDomain.BaseDirectory == Managed + @"\");
        CheckACL(Root,false);
        CheckACL(Managed,false);
        CheckACL(Path.GetDirectoryName(Runtime),false);
        CheckACL(Runtime,false);
        Require(Digest(Runtime) == "b1ace379282a421fdd144e7b4b6870bec23daba268f8919e3405b307d7c5500e");
        Require(Directory.GetFileSystemEntries(Managed,"identity").Length == 0);
        Require(Directory.GetFileSystemEntries(Managed,"approved-runner.sha256").Length == 0);
    }
    private static void Prepare() {
        var admin = new SecurityIdentifier(Admin);
        var acl = new DirectorySecurity();
        acl.SetOwner(admin);
        acl.SetAccessRuleProtection(true, false);
        foreach (var s in new[] {admin,new SecurityIdentifier(SystemSid)})
            acl.AddAccessRule(new FileSystemAccessRule(s, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
        Directory.CreateDirectory(Home,acl);
        CheckACL(Home,true);
        Directory.CreateDirectory(Home + @"\private",acl);
        CheckACL(Home + @"\private",true);
        var info = new ProcessStartInfo(Runtime, "--no-global-search-paths --no-addons -") {
            WorkingDirectory=Home, UseShellExecute=false, CreateNoWindow=true, RedirectStandardInput=true
        };
        info.EnvironmentVariables.Clear();
        info.EnvironmentVariables["SystemRoot"] = @"C:\Windows";
        info.EnvironmentVariables["windir"] = @"C:\Windows";
        info.EnvironmentVariables["PATH"] = @"C:\Windows\System32";
        using (var node = Process.Start(info)) {
            var bytes = Encoding.ASCII.GetBytes(Program);
            node.StandardInput.BaseStream.Write(bytes,0,bytes.Length);
            node.StandardInput.Close();
            if (!node.WaitForExit(30000)) { node.Kill(); throw new TimeoutException(); }
            Require(node.ExitCode == 0);
        }
        CheckACL(Home,true);
        CheckACL(Home + @"\private",true);
        CheckACL(Home + @"\private\desktop.pk8",true);
        CheckACL(Home + @"\desktop.pub",true);
        Require(new FileInfo(Home + @"\desktop.pub").Length == 60);
        Console.WriteLine("PREPARED desktop.pub SHA256 " + Digest(Home + @"\desktop.pub"));
    }
    public static int Main(string[] args) {
        try {
            Require(args.Length == 0);
            Verify();
            Console.WriteLine("168 ONLY - RECEIPT IDENTITY / NO ACTIVATION / NO SSH CHANGE");
            Console.WriteLine("Program SHA256 " + Digest(typeof(LabDesktopIdentity).Assembly.Location));
            Console.Write("Type CHECK or IDENTITY 168: ");
            string text = Console.ReadLine();
            Verify();
            if (text == "CHECK") { Console.WriteLine("CHECK OK"); return 0; }
            Require(text == "IDENTITY 168");
            Prepare();
            return 0;
        } catch {
            Console.WriteLine("STOP 168 LOCAL IDENTITY / NO ACTIVATION / PRESERVE CURRENT STATE");
            return 1;
        }
    }
}
