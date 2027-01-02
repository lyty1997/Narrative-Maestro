// 作者：lyty1997（Vincent-lu）
// GitHub：https://github.com/lyty1997
// 文件摘要：为 168 的专用传送入口核对 OpenSSH 配置，在本机控制台核准或停用。无调度、签发和产品权限。
using System;
using System.Diagnostics;
using System.DirectoryServices.AccountManagement;
using System.IO;
using System.Linq;
using System.Management;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;

internal static class LabTransfer {
    private const string Root = @"C:\ProgramData\NarrativeMaestroLab";
    private const string Work = Root + @"\transfer-init";
    private const string Jail = Root + @"\transfer";
    private const string Config = @"C:\ProgramData\ssh\sshd_config";
    private const string Keys = @"C:\ProgramData\ssh\nm348_transfer_authorized_keys";
    private const string Backup = Work + @"\previous.conf";
    private const string Receipt = Work + @"\account.sid";
    private const string Pub = Work + @"\transfer-168.pub";
    private const string Name = "nm-lab-transfer";
    private const string Admin = "S-1-5-32-544";
    private const string SystemSid = "S-1-5-18";
    private const string Sshd = @"C:\Windows\System32\OpenSSH\sshd.exe";
    private const string Rules = @"Match User nm-lab-transfer
    AllowUsers nm-lab-transfer@192.168.0.163
    AuthenticationMethods publickey
    PasswordAuthentication no
    PubkeyAuthentication yes
    DisableForwarding yes
    PermitTTY no
    PermitUserRC no
    AuthorizedKeysFile C:/ProgramData/ssh/nm348_transfer_authorized_keys
    ChrootDirectory C:/ProgramData/NarrativeMaestroLab/transfer
    ForceCommand internal-sftp -d / -p realpath,stat,lstat,opendir,readdir,fstat,open,read,write,close";
    private static string phase = "instance";
    private static readonly SecurityIdentifier Administrators = new SecurityIdentifier(Admin);

    [DllImport("kernel32.dll")]
    private static extern uint WTSGetActiveConsoleSessionId();

    private static void Require(bool ok) { if (!ok) throw new InvalidOperationException(); }

    private static void CheckACL(string path, bool exclusive, SecurityIdentifier writer = null) {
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
            if (writer != null && subject == writer.Value) {
                var allowed = FileSystemRights.ReadAndExecute | FileSystemRights.Write | FileSystemRights.Synchronize;
                Require((rule.FileSystemRights & ~allowed) == 0);
                if ((rule.FileSystemRights & FileSystemRights.CreateDirectories) != 0)
                    Require((rule.PropagationFlags & PropagationFlags.InheritOnly) != 0);
                continue;
            }
            Require(!exclusive && ((int)rule.FileSystemRights & 0xd0156) == 0);
        }
    }

    private static string Digest(string file) {
        using (var sha = SHA256.Create())
        using (var input = File.OpenRead(file))
            return BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }

    private static string HashView(string view) {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(view))).Replace("-", "").ToLowerInvariant();
    }

    private static void LocalAdmin(bool console) {
        Require(Environment.MachineName.ToLowerInvariant() == "nm-35d23f71");
        using (var current = WindowsIdentity.GetCurrent())
            Require(new WindowsPrincipal(current).IsInRole(WindowsBuiltInRole.Administrator));
        using (var query = new ManagementObjectSearcher("SELECT UUID FROM Win32_ComputerSystemProduct"))
        using (var result = query.Get()) {
            Require(result.Count == 1);
            foreach (ManagementObject row in result)
                Require(String.Equals(row["UUID"] as string, "35d23f71-14f3-4621-a6ff-ec6451273084", StringComparison.OrdinalIgnoreCase));
        }
        if (console) {
            phase = "PVE-console-required";
            Require(!Console.IsInputRedirected && !Console.IsOutputRedirected && Environment.UserInteractive);
            uint session = (uint)Process.GetCurrentProcess().SessionId;
            Require(session > 0 && session == WTSGetActiveConsoleSessionId());
        }
        phase = "paths";
        Require(AppDomain.CurrentDomain.BaseDirectory == Work + @"\");
        Require(typeof(LabTransfer).Assembly.Location == Work + @"\NM348Transfer.exe");
        CheckACL(Root, false);
        CheckACL(Work, true);
        CheckACL(Work + @"\NM348Transfer.exe", true);
        CheckACL(Path.GetDirectoryName(Config), false);
        CheckACL(Config, false);
        Require(Digest(Sshd) == LabTransferPins.Server);
        using (var query = new ManagementObjectSearcher("SELECT PathName FROM Win32_Service WHERE Name='sshd'"))
        using (var rows = query.Get()) {
            Require(rows.Count == 1);
            foreach (ManagementObject service in rows)
                Require(String.Equals(((string)service["PathName"]).Trim('"'),Sshd,StringComparison.OrdinalIgnoreCase));
        }
    }

    private static string PublicLine() {
        CheckACL(Pub, true);
        Require(Digest(Pub) == LabTransferPins.Public);
        string key = File.ReadAllText(Pub, Encoding.ASCII);
        Require(Regex.IsMatch(key, @"\Assh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43} nm348-transfer-168\r?\n\z"));
        return "from=\"192.168.0.163\",restrict " + key.TrimEnd() + "\n";
    }

    private static byte[] Candidate(string original) {
        Require(Digest(original) == LabTransferPins.Original);
        byte[] extra = Encoding.ASCII.GetBytes("\r\n" + Rules.Replace("\r","").Replace("\n","\r\n") + "\r\n");
        return File.ReadAllBytes(original).Concat(extra).ToArray();
    }

    private static string Native(string file, string user) {
        string arg = user == null ? "-t" :
            "-T -C user=" + user + ",addr=192.168.0.163,host=192.168.0.163,laddr=192.168.0.168,lport=22";
        var start = new ProcessStartInfo(Sshd, arg + " -f \"" + file + "\"") {
            UseShellExecute=false, RedirectStandardOutput=true, RedirectStandardError=true,
            WorkingDirectory=Path.GetDirectoryName(Sshd), CreateNoWindow=true
        };
        using (var p = Process.Start(start)) {
            var output = p.StandardOutput.ReadToEndAsync();
            var errors = p.StandardError.ReadToEndAsync();
            if (!p.WaitForExit(30000)) {
                p.Kill();
                throw new System.TimeoutException();
            }
            if (p.ExitCode != 0 || !String.IsNullOrWhiteSpace(errors.Result)) {
                phase += errors.Result.Contains("ga_init") ? "-group-lookup" : "-sshd";
                throw new InvalidOperationException();
            }
            return output.Result.Replace("\r","");
        }
    }

    // 仅在工作目录做两条分支的差分，所有副本都不交给服务加载。
    // Win32 OpenSSH 在本机控制台对另一用户做 -T 时可能无法解析其组。
    private static void CompareBothBranches(string original, string proposed) {
        var rule = new Regex(@"(?m)^Match Group administrators(?=\r?$)");
        var utf8 = new UTF8Encoding(false,true);
        string a = utf8.GetString(File.ReadAllBytes(original));
        string b = utf8.GetString(File.ReadAllBytes(proposed));
        Require(rule.Matches(a).Count == 1 && rule.Matches(b).Count == 1);
        foreach (bool member in new [] {true,false}) {
            var clause = member ? "Match User *" : "Match User nm348-no-such-branch";
            string probe = Path.Combine(Work,Guid.NewGuid().ToString("N"));
            string left = probe + ".before", right = probe + ".after";
            try {
                NewFile(left,utf8.GetBytes(rule.Replace(a,clause)));
                NewFile(right,utf8.GetBytes(rule.Replace(b,clause)));
                foreach (var name in new [] {"lyzim","administrator","nm-lab-a","nm-lab-b"}) {
                    phase = "compare-" + name + (member ? "-in" : "-out");
                    string view = Native(left,name);
                    Require(view.Length > 100 && view == Native(right,name));
                    if (member && name == "lyzim") Require(HashView(view) == LabTransferPins.Maintenance);
                }
                // 受限传送身份必须是非管理员。真实组成员在建号时和启用前后分别检查。
                if (!member) CheckTransfer(Native(right,Name));
            } finally {
                File.Delete(left);
                File.Delete(right);
            }
        }
    }

    private static void Compare(string original, string proposed, bool liveProbe = false) {
        phase = "configuration";
        Require(Candidate(original).SequenceEqual(File.ReadAllBytes(proposed)));
        Native(original, null);
        Native(proposed, null);
        if (liveProbe) {
            phase = "actual-maintenance";
            string current = Native(original,"lyzim");
            Require(current == Native(proposed,"lyzim") && HashView(current) == LabTransferPins.Maintenance);
            CheckTransfer(Native(proposed, Name));
        }
        phase = "both-branches";
        CompareBothBranches(original,proposed);
        Require(Candidate(original).SequenceEqual(File.ReadAllBytes(proposed)));
    }

    private static void CheckTransfer(string view) {
        phase = "effective-sftp";
        Require(HashView(view) == LabTransferPins.Transfer);
        string[] effective = view.Split('\n');
        foreach (string line in Rules.Replace("\r","").Split('\n').Skip(1)) {
            string expected = line.Trim();
            string directive = expected.Substring(0,expected.IndexOf(' ')).ToLowerInvariant();
            string[] actual = effective.Where(s=>s.StartsWith(directive + " ",StringComparison.Ordinal)).ToArray();
            Require(actual.Length == 1 && actual[0] == directive + expected.Substring(directive.Length));
        }
    }

    private static void Probe(bool liveProbe = false) {
        phase = "precheck";
        Require(!File.Exists(Backup) && !File.Exists(Receipt) && !File.Exists(Keys) && !Directory.Exists(Jail));
        PublicLine();
        string test = Path.Combine(Work,Guid.NewGuid().ToString("N"));
        string active = test + ".original", proposed = test + ".conf", backup = test + ".backup";
        try {
            NewFile(active,File.ReadAllBytes(Config));
            NewFile(proposed,Candidate(active));
            File.Replace(proposed,active,backup);
            Compare(backup,active,liveProbe);
            phase = "rollback-check";
            File.Replace(backup,active,null);
            Require(Digest(active) == LabTransferPins.Original);
            Native(active,null);
        } finally {
            File.Delete(proposed);
            File.Delete(backup);
            File.Delete(active);
        }
        phase = "account-unused";
        using (var ctx = new PrincipalContext(ContextType.Machine))
        using (var prior = UserPrincipal.FindByIdentity(ctx,IdentityType.SamAccountName,Name)) {
            Require(prior == null);
        }
    }

    // 传送目录只有固定收发两个子目录。普通账号在收件区只能创建和写入文件，不能建目录、改 ACL 或写结果区。
    private static void Folder(string path, SecurityIdentifier user, bool inbox) {
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.SetOwner(Administrators);
        var both = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        foreach (string sid in new [] {Admin,SystemSid})
            acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid),FileSystemRights.FullControl,
                both, PropagationFlags.None, AccessControlType.Allow));
        if (!inbox) {
            acl.AddAccessRule(new FileSystemAccessRule(user,FileSystemRights.ReadAndExecute,
                both,PropagationFlags.None,AccessControlType.Allow));
        } else {
            acl.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.CreateFiles | FileSystemRights.ReadAndExecute,
                AccessControlType.Allow));
            acl.AddAccessRule(new FileSystemAccessRule(user,FileSystemRights.Write | FileSystemRights.ReadAttributes,
                InheritanceFlags.ObjectInherit,PropagationFlags.InheritOnly,AccessControlType.Allow));
        }
        Require(!Directory.Exists(path) && !File.Exists(path));
        Directory.CreateDirectory(path,acl);
        CheckACL(path,false,inbox ? user : null);
    }

    private static void NewFile(string target, byte[] content) {
        using (var file = new FileStream(target,FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
            file.Write(content,0,content.Length);
            file.Flush(true);
        }
        Require(File.ReadAllBytes(target).SequenceEqual(content));
    }

    private static void Reload() {
        phase = "sshd-restart";
        using (var service = new ServiceController("sshd")) {
            if (service.Status == ServiceControllerStatus.Running) service.Stop();
            service.WaitForStatus(ServiceControllerStatus.Stopped,TimeSpan.FromSeconds(25));
            service.Start();
            service.WaitForStatus(ServiceControllerStatus.Running,TimeSpan.FromSeconds(25));
        }
    }

    private static void StopAccount(PrincipalContext ctx) {
        phase = "disable";
        CheckACL(Receipt,true);
        using (var user = UserPrincipal.FindByIdentity(ctx, IdentityType.SamAccountName,Name)) {
            Require(user != null && user.Sid.Value == File.ReadAllText(Receipt));
            user.Enabled = false;
            user.Save();
        }
        using (var user = UserPrincipal.FindByIdentity(ctx, IdentityType.SamAccountName,Name))
            Require(user != null && user.Enabled == false && user.Sid.Value == File.ReadAllText(Receipt));
    }

    // 原配置或受管部分有外部变化时仅停用本账号，绝不能覆盖管理员的后续修改。
    private static void Restore() {
        phase = "restore";
        if (File.Exists(Keys)) {
            CheckACL(Keys,false);
            Require(File.ReadAllText(Keys) == PublicLine());
            File.Move(Keys,Work + @"\disabled_authorized_keys");
        }
        if (Digest(Config) == LabTransferPins.Original) {
            Native(Config,null);
            return;
        }
        CheckACL(Backup,true);
        Require(Candidate(Backup).SequenceEqual(File.ReadAllBytes(Config)));
        Native(Backup,null);
        var rollback = Path.Combine(Work,Guid.NewGuid().ToString("N") + ".conf");
        NewFile(rollback, File.ReadAllBytes(Backup));
        File.Replace(rollback,Config,null);
        Require(Digest(Config) == LabTransferPins.Original);
        Native(Config, null);
        Reload();
    }

    private static SecurityIdentifier RestrictedUser(PrincipalContext ctx) {
        phase = "create-disabled";
        using (var user = new UserPrincipal(ctx)) {
            user.SamAccountName = Name;
            user.Name = Name;
            user.Enabled = false;
            user.UserCannotChangePassword = true;
            user.PasswordNeverExpires = true;
            var entropy = new byte[48];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(entropy);
            try { user.SetPassword("Xa7!" + Convert.ToBase64String(entropy)); }
            finally { Array.Clear(entropy,0,entropy.Length); }
            user.Save();
            Require(user.Sid != null);
            NewFile(Receipt, Encoding.ASCII.GetBytes(user.Sid.Value));
            return user.Sid;
        }
    }

    private static void CheckUser(UserPrincipal user, SecurityIdentifier sid, bool enabled) {
        Require(user != null && user.Sid == sid && user.Enabled == enabled);
        using (var groups = user.GetGroups())
            foreach (var group in groups)
                Require(group.Sid.Value == "S-1-5-32-545");
    }

    private static void Activate(PrincipalContext ctx) {
        Probe();
        var sid = RestrictedUser(ctx);
        try {
            using (var user = UserPrincipal.FindByIdentity(ctx, IdentityType.SamAccountName, Name))
                CheckUser(user,sid,false);
            phase = "inbox";
            StopAccount(ctx);
            phase = "inbox";
            Folder(Jail,sid,false);
            Folder(Jail + @"\inbox",sid,true);
            Folder(Jail + @"\outbox",sid,false);
            phase = "restricted-public-key";
            string line = PublicLine();
            NewFile(Keys, Encoding.ASCII.GetBytes(line));
            var access = new FileSecurity();
            access.SetAccessRuleProtection(true,false);
            access.SetOwner(Administrators);
            foreach (string owner in new [] {Admin,SystemSid})
                access.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(owner),FileSystemRights.FullControl,AccessControlType.Allow));
            access.AddAccessRule(new FileSystemAccessRule(sid,FileSystemRights.Read,AccessControlType.Allow));
            File.SetAccessControl(Keys,access);
            CheckACL(Keys,false);
            var file = Path.Combine(Work,"approved.conf");
            NewFile(file,Candidate(Config));
            Compare(Config,file);
            phase = "backup";
            Require(!File.Exists(Backup) && Digest(Config) == LabTransferPins.Original);
            NewFile(Backup,File.ReadAllBytes(Config));
            CheckACL(Backup,true);
            Require(Digest(Backup) == LabTransferPins.Original && Digest(Config) == LabTransferPins.Original);
            File.Replace(file,Config,null);
            Compare(Backup,Config);
            Reload();
            Compare(Backup,Config);
            phase = "enable";
            CheckACL(Keys,false);
            Require(File.ReadAllText(Keys) == line);
            using (var user = UserPrincipal.FindByIdentity(ctx, IdentityType.SamAccountName, Name)) {
                CheckUser(user,sid,false);
                user.Enabled = true;
                user.Save();
            }
            using (var user = UserPrincipal.FindByIdentity(ctx, IdentityType.SamAccountName, Name))
                CheckUser(user,sid,true);
            Console.WriteLine("168 SFTP READY - BUSINESS NOT ENABLED");
        } catch {
            var failed = phase;
            StopAccount(ctx);
            Restore();
            Console.WriteLine("ACCOUNT DISABLED - ORIGINAL SSH CONFIG VERIFIED");
            phase = failed;
            throw;
        }
    }

    public static int Main(string[] args) {
        try {
            bool probe = args.Length == 1 && args[0] == "--check";
            Require(probe || args.Length == 0);
            LocalAdmin(!probe);
            if (probe) {
                Probe(true);
                Console.WriteLine("ROLLBACK COPY VERIFIED");
                Console.WriteLine("PRECHECK OK - NO CHANGE");
                return 0;
            }
            Console.WriteLine("168 SFTP ONLY / 192.168.0.163 / nm-lab-transfer");
            Console.WriteLine("Program SHA256 " + Digest(Work + @"\NM348Transfer.exe"));
            Console.WriteLine("Public file SHA256 " + LabTransferPins.Public);
            Console.WriteLine("SSH original SHA256 " + LabTransferPins.Original);
            Console.WriteLine("One SSH service restart. No firewall, scheduler or product changes.");
            Console.Write("Type TRANSFER 168 to install or STOP 168 to disable and restore: ");
            string command = Console.ReadLine();
            if (command != "TRANSFER 168" && command != "STOP 168") return 2;
            LocalAdmin(true);
            using (var mutex = new FileStream(Work + @"\maintenance.lock",FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None)) {
                using (var ctx = new PrincipalContext(ContextType.Machine)) {
                    if (command == "STOP 168") {
                        StopAccount(ctx);
                        Restore();
                        Console.WriteLine("168 STOPPED - SSH ORIGINAL VERIFIED - KEEP ACCOUNT DISABLED");
                    } else {
                        Activate(ctx);
                    }
                }
            }
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine("168 BLOCKED " + phase + " " + e.GetType().Name + " " + e.HResult.ToString("X"));
            return 1;
        }
    }
}
