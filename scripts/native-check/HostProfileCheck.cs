/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在一次离线对照中比较当前进程的 AppContainer 配置，不识别助手，不参与授权。
 */

using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

internal static class HostProfileCheck {
    const int TokenIsAppContainer = 29;
    const int TokenAppContainerSid = 31;
    const int AccessDenied = 5;
    const int InsufficientBuffer = 122;
    const int TrialBytes = 32;

    [DllImport("advapi32.dll", ExactSpelling = true, SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, int size, out int used);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    static extern bool IsValidSid(IntPtr sid);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    static extern int GetLengthSid(IntPtr sid);

    static int Main(string[] args) {
        if (args.Length != 0) return 2;
        try {
            // 同一轮的所有进程使用同一份程序。缺少随机值时不能退化为固定标签。
            using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("TrialSalt")) {
                if (stream == null || stream.Length != TrialBytes) return Fail();
                using (var reader = new BinaryReader(stream)) {
                    byte[] trial = reader.ReadBytes(TrialBytes);
                    if (trial.Length != TrialBytes) return Fail();
                    using (var self = WindowsIdentity.GetCurrent(TokenAccessLevels.Query)) {
                        return Compare(self.Token, trial);
                    }
                }
            }
        } catch (UnauthorizedAccessException) {
            return Fail(AccessDenied);
        } catch (Exception) {
            return Fail();
        }
    }

    static int Compare(IntPtr token, byte[] trial) {
        int size;
        IntPtr flag = Marshal.AllocHGlobal(sizeof(int));
        try {
            if (!GetTokenInformation(token, TokenIsAppContainer, flag, sizeof(int), out size))
                return Fail(Marshal.GetLastWin32Error());
            if (size != sizeof(int)) return Fail();
            if (Marshal.ReadInt32(flag) == 0) {
                Console.WriteLine("profile_check=no_app_container");
                return 0;
            }
        } finally {
            Marshal.FreeHGlobal(flag);
        }

        if (GetTokenInformation(token, TokenAppContainerSid, IntPtr.Zero, 0, out size)) return Fail();
        int error = Marshal.GetLastWin32Error();
        if (error != InsufficientBuffer || size < IntPtr.Size + 8 || size > 4096) return Fail(error);

        byte[] buffer = new byte[size];
        GCHandle pin = GCHandle.Alloc(buffer, GCHandleType.Pinned);
        try {
            IntPtr start = pin.AddrOfPinnedObject();
            int used;
            if (!GetTokenInformation(token, TokenAppContainerSid, start, size, out used))
                return Fail(Marshal.GetLastWin32Error());
            if (used < IntPtr.Size + 8 || used > size) return Fail();

            // TOKEN_APPCONTAINER_INFORMATION 首字段是指针。先核对 SID 头和变长部分都在返回区内。
            IntPtr sid = Marshal.ReadIntPtr(start);
            long offset = checked(sid.ToInt64() - start.ToInt64());
            if (offset < IntPtr.Size || offset > used - 8) return Fail();
            int length = 8 + 4 * buffer[(int)offset + 1];
            if (offset + length > used || !IsValidSid(sid) || GetLengthSid(sid) != length) return Fail();

            using (var hash = SHA256.Create()) {
                hash.TransformBlock(trial, 0, trial.Length, null, 0);
                hash.TransformBlock(buffer, (int)offset, length, null, 0);
                hash.TransformFinalBlock(new byte[0], 0, 0);
                Console.WriteLine("profile_check=ok tag={0}", BitConverter.ToString(hash.Hash, 0, 16).Replace("-", ""));
                return 0;
            }
        } finally {
            Array.Clear(buffer, 0, buffer.Length);
            pin.Free();
        }
    }

    static int Fail(int error = 0) {
        Console.WriteLine(error == AccessDenied ? "profile_check=denied" : "profile_check=unknown");
        return 1;
    }
}
