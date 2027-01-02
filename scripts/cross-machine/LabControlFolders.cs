// 作者：lyty1997（Vincent-lu）
// GitHub：https://github.com/lyty1997
// 文件摘要：已核准本机维护程序的目录切换与回退。只接受原安装器的目录权限。
using System;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;

internal static class LabControlFolders {
    private static readonly SecurityIdentifier Admin = new SecurityIdentifier("S-1-5-32-544");
    private const AccessControlSections Parts = AccessControlSections.Owner | AccessControlSections.Access;
    private static void Check(bool test) { if (!test) throw new InvalidDataException("CONTROL_ACL"); }
    private static DirectorySecurity Rules(string name, SecurityIdentifier user, SecurityIdentifier service) {
        bool input = name == "control" || name == "inbox";
        var acl = new DirectorySecurity();
        acl.SetOwner(Admin);
        acl.SetAccessRuleProtection(true,false);
        var both = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        foreach (var sid in new [] {Admin,new SecurityIdentifier("S-1-5-18")})
            acl.AddAccessRule(new FileSystemAccessRule(sid,FileSystemRights.FullControl,both,
                PropagationFlags.None,AccessControlType.Allow));
        if (input) {
            acl.AddAccessRule(new FileSystemAccessRule(user,FileSystemRights.CreateFiles |
                FileSystemRights.ReadAndExecute,AccessControlType.Allow));
            acl.AddAccessRule(new FileSystemAccessRule(user,FileSystemRights.Write | FileSystemRights.ReadAttributes,
                InheritanceFlags.ObjectInherit,PropagationFlags.InheritOnly,AccessControlType.Allow));
        } else {
            acl.AddAccessRule(new FileSystemAccessRule(user,FileSystemRights.ReadAndExecute,both,
                PropagationFlags.None,AccessControlType.Allow));
        }
        if (service != null) {
            var folder = FileSystemRights.ReadAndExecute;
            if (name == "outbox") folder |= FileSystemRights.CreateFiles;
            acl.AddAccessRule(new FileSystemAccessRule(service,folder,AccessControlType.Allow));
            if (name != "") acl.AddAccessRule(new FileSystemAccessRule(service,FileSystemRights.Read |
                FileSystemRights.Delete,InheritanceFlags.ObjectInherit,PropagationFlags.InheritOnly,AccessControlType.Allow));
        }
        return acl;
    }
    private static string Snapshot(string dir) {
        Check((File.GetAttributes(dir) & FileAttributes.ReparsePoint) == 0);
        return Directory.GetAccessControl(dir,Parts).GetSecurityDescriptorSddlForm(Parts);
    }
    private static string[] Verify(string root, SecurityIdentifier user, SecurityIdentifier service) {
        string[] names = service == null ? new [] {"","inbox","outbox"} : new [] {"","inbox","outbox","control"};
        Check(Directory.GetFileSystemEntries(root).Length == names.Length-1);
        return names.Select(name=>{
            var path = Path.Combine(root,name);
            var original = Snapshot(path);
            Check(original == Rules(name,user,service).GetSecurityDescriptorSddlForm(Parts));
            if (name != "") Check(Directory.GetFileSystemEntries(path).Length == 0);
            return original;
        }).ToArray();
    }
    // 本机维护组件持有排他锁，先停收件和调度，再将三份原始描述符写入受管存储。
    internal static void Switch(string root, SecurityIdentifier user, SecurityIdentifier service, bool rollback,
        Func<bool> stoppedAndIdle, Func<string[],bool> saveOrMatch) {
        Check(stoppedAndIdle() && service != null && !user.Equals(service));
        var actual = Verify(root,user,rollback ? service : null);
        var names = new [] {"","inbox","outbox"};
        var original = names.Select(n=>Rules(n,user,null).GetSecurityDescriptorSddlForm(Parts)).ToArray();
        Check(saveOrMatch((string[])original.Clone()) && stoppedAndIdle());
        Check(Verify(root,user,rollback ? service : null).SequenceEqual(actual));
        var control = Path.Combine(root,"control");
        if (rollback) Directory.Delete(control,false);
        foreach (string name in names) {
            Check(stoppedAndIdle());
            Directory.SetAccessControl(Path.Combine(root,name),Rules(name,user,rollback ? null : service));
        }
        if (!rollback) Directory.CreateDirectory(control,Rules("control",user,service));
        var result = Verify(root,user,rollback ? null : service);
        Check(stoppedAndIdle() && (!rollback || result.SequenceEqual(original)));
    }
}
