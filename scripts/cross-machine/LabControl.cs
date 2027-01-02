// 作者：lyty1997（Vincent-lu）
// GitHub：https://github.com/lyty1997
// 文件摘要：桌面服务在同一独占句柄上核对、封存并移除单个控制帧。无独立命令入口。
using System;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

internal static class LabControl {
    internal const string Root = @"C:\ProgramData\NarrativeMaestroLab\transfer";
    internal const string Owner = "S-1-5-21-2676549432-1928465842-3074821527-1005";
    private const int Limit = 65536;
    [StructLayout(LayoutKind.Sequential)]
    private struct Info {
        public uint Attributes, CreatedLo, CreatedHi, AccessLo, AccessHi, WriteLo, WriteHi;
        public uint Volume, SizeHi, SizeLo, Links, IndexHi, IndexLo;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern SafeFileHandle CreateFileW(string file, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref byte data, uint length);

    private static void Check(bool ok) {
        if (!ok) throw new InvalidDataException("CONTROL_BLOCKED");
    }
    private static Info Inspect(FileStream input, SecurityIdentifier owner) {
        Info info;
        Check(GetFileInformationByHandle(input.SafeFileHandle, out info));
        Check((info.Attributes & 0x410) == 0 && info.Links == 1 && info.SizeHi == 0 &&
            info.SizeLo > 0 && info.SizeLo <= Limit && input.Length == info.SizeLo);
        Check(owner.Equals(input.GetAccessControl().GetOwner(typeof(SecurityIdentifier))));
        return info;
    }
    internal static string Name(string run, string purpose, int seq) {
        Check(Regex.IsMatch(run, @"\A[0-9a-f]{24}\z") && seq >= 0);
        Check(Regex.IsMatch(purpose, @"\A(check|stage|start|collect|query|stop|answer)\z"));
        return run + "." + purpose + "." + seq.ToString(System.Globalization.CultureInfo.InvariantCulture);
    }
    private static void Only(string dir, string path) {
        Check((File.GetAttributes(dir) & FileAttributes.ReparsePoint) == 0);
        Check(Directory.GetFileSystemEntries(dir).SequenceEqual(new [] { path }));
    }
    // dir、owner 和预期序号由本机受管组件给定，不从帧或文件名推断。回调只封存核签，不派发。
    internal static byte[] Take(string dir, SecurityIdentifier owner, string run, string purpose, int seq,
        Func<byte[],bool> sealAndVerify) {
        string path = Path.Combine(dir, Name(run,purpose,seq));
        Only(dir,path);
        byte[] frame;
        // GENERIC_READ | DELETE, share=None, OPEN_EXISTING, OPEN_REPARSE_POINT
        using (var handle = CreateFileW(path,0x80010000,0,IntPtr.Zero,3,0x00200000,IntPtr.Zero)) {
            Check(!handle.IsInvalid);
            using (var input = new FileStream(handle,FileAccess.Read)) {
                Info prior = Inspect(input,owner);
                using (var reader = new BinaryReader(input,System.Text.Encoding.UTF8,true))
                    frame = reader.ReadBytes((int)prior.SizeLo);
                Check(frame.Length == prior.SizeLo && input.ReadByte() == -1);
                Check(sealAndVerify((byte[])frame.Clone()));
                Only(dir,path);
                Info current = Inspect(input,owner);
                Check(prior.Volume == current.Volume && prior.IndexHi == current.IndexHi &&
                    prior.IndexLo == current.IndexLo && current.SizeLo == prior.SizeLo);
                input.Position = 0;
                using (var reader = new BinaryReader(input,System.Text.Encoding.UTF8,true))
                    Check(reader.ReadBytes(frame.Length).SequenceEqual(frame) && input.ReadByte() == -1);
                byte delete = 1;
                Check(SetFileInformationByHandle(handle,4,ref delete,1));
            }
        }
        Check(Directory.GetFileSystemEntries(dir).Length == 0);
        return frame;
    }
    // 只发布服务核定的答复，临时文件与结果目录同卷；不覆盖丢失确认的回件。
    internal static void Publish(string staging, string outbox, string run, int seq, byte[] reply,
        SecurityIdentifier reader) {
        string name = Name(run,"answer",seq);
        Check(reply.Length > 0 && reply.Length <= Limit && Directory.GetFileSystemEntries(outbox).Length == 0);
        Check((File.GetAttributes(staging) & FileAttributes.ReparsePoint) == 0 &&
            (File.GetAttributes(outbox) & FileAttributes.ReparsePoint) == 0 &&
            Path.GetPathRoot(staging) == Path.GetPathRoot(outbox));
        string tmp = Path.Combine(staging,name);
        using (var stream = new FileStream(tmp, FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
            stream.Write(reply,0,reply.Length);
            stream.Flush(true);
        }
        var acl = File.GetAccessControl(tmp);
        acl.AddAccessRule(new FileSystemAccessRule(reader,FileSystemRights.Read,AccessControlType.Allow));
        File.SetAccessControl(tmp,acl);
        File.Move(tmp,Path.Combine(outbox,name));
    }
}
