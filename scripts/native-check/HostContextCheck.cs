/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅观察 Windows 测试进程自身的隔离条件，不识别助手，不参与授权。
 */

using System;
using System.Runtime.InteropServices;
using System.Security.Principal;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

internal static class HostContextCheck {
    const int TokenIsAppContainer = 29;
    const int InsufficientBuffer = 122;
    const int NoPackage = 15700;

    [DllImport("advapi32.dll", ExactSpelling = true)]
    static extern bool GetTokenInformation(IntPtr token, int kind, out uint value, uint size, out uint used);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    static extern int GetCurrentPackageFamilyName(ref uint length, IntPtr name);

    static int Main(string[] args) {
        if (args.Length != 0) return 2;
        try {
            uint container, used, length = 0;
            using (var self = WindowsIdentity.GetCurrent(TokenAccessLevels.Query)) {
                if (!GetTokenInformation(self.Token, TokenIsAppContainer, out container, sizeof(uint), out used)
                    || used != sizeof(uint)) return Unknown();
            }
            // 仅检查是否有包身份，不取包名、账户、SID、环境或父进程。
            int result = GetCurrentPackageFamilyName(ref length, IntPtr.Zero);
            if (result != NoPackage && (result != InsufficientBuffer || length == 0)) return Unknown();
            Console.WriteLine("app_container={0} package_identity={1}",
                container == 0 ? "no" : "yes", result == NoPackage ? "no" : "yes");
            return 0;
        } catch (Exception) {
            return Unknown();
        }
    }

    static int Unknown() {
        Console.Error.WriteLine("host_context=unknown");
        return 1;
    }
}
