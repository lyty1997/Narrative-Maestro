// 作者：lyty1997（Vincent-lu）
// GitHub：https://github.com/lyty1997
// 文件摘要：仅在隔离临时目录核验独占控制帧，禁止测试触及真实传送目录。
using System;
using System.IO;
using System.Linq;
using System.Security.Principal;
using System.Runtime.InteropServices;

internal static class LabControlCheck {
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
    private static extern bool CreateHardLinkW(string file,string prior,IntPtr reserved);
    private static void Reject(Action act) {
        try { act(); }
        catch (IOException) { return; }
        catch (InvalidDataException) { return; }
        throw new Exception("EXPECTED_BLOCK");
    }
    public static void Main() {
        string run = new string('a',24);
        string root = Directory.GetCurrentDirectory();
        if (!new DirectoryInfo(root).Name.StartsWith("nm-frame-") ||
            Directory.GetFileSystemEntries(root).Length != 1) throw new Exception("TEMP_ONLY");
        string ctrl = Directory.CreateDirectory("control").FullName;
        string stage = Directory.CreateDirectory("private").FullName;
        string inbox = Directory.CreateDirectory("inbox").FullName;
        string output = Directory.CreateDirectory("outbox").FullName;
        File.WriteAllText(Path.Combine(inbox,"package"),"package");
        var path = Path.Combine(ctrl,LabControl.Name(run,"check",0));
        var bytes = new byte[65536];
        File.WriteAllBytes(path,bytes);
        var owner = (SecurityIdentifier)File.GetAccessControl(path).GetOwner(typeof(SecurityIdentifier));
        int checkedFrames = 0;
        Func<byte[],bool> accept = frame=>{ checkedFrames++; return frame.SequenceEqual(bytes); };
        Action take = ()=>LabControl.Take(ctrl,owner,run,"check",0,accept);
        using (var file = File.Open(path,FileMode.Open,FileAccess.Write,FileShare.ReadWrite))
            Reject(take);
        Reject(()=>LabControl.Take(ctrl,owner,run,"check",1,accept));
        Reject(()=>LabControl.Take(ctrl,new SecurityIdentifier("S-1-5-7"),run,"check",0,accept));
        Reject(()=>LabControl.Name(run,"../start",0));
        Reject(()=>LabControl.Name(run+"\n","check",0));
        var extra = Path.Combine(ctrl,"second");
        File.WriteAllBytes(extra,bytes);
        Reject(take);
        File.Delete(extra);
        string link = Path.Combine(stage,"hard");
        if (!CreateHardLinkW(link,path,IntPtr.Zero)) throw new Exception("LINK");
        Reject(take);
        File.Delete(link);
        File.WriteAllBytes(path,new byte[65537]);
        Reject(take);
        File.WriteAllBytes(path,new byte[0]);
        Reject(take);
        File.WriteAllBytes(path,bytes);
        Reject(()=>LabControl.Take(ctrl,owner,run,"check",0,f=>false));
        if (checkedFrames != 0 || !File.Exists(path)) throw new Exception("UNVERIFIED");
        take();
        Reject(take);
        if (checkedFrames != 1 || File.Exists(path) || !File.Exists(Path.Combine(inbox,"package")))
            throw new Exception("CONSUMPTION");
        LabControl.Publish(stage,output,run,0,bytes,owner);
        Reject(()=>LabControl.Publish(stage,output,run,0,bytes,owner));
        if (!File.ReadAllBytes(Directory.GetFiles(output).Single()).SequenceEqual(bytes)) throw new Exception("RESULT");
        Console.WriteLine("FRAME_OK");
    }
}
