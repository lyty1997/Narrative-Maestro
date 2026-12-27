/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：随受信 Windows 包编译的当前用户存储适配器，只接受固定槽位及标准管道，异常仅返回阶段。
 */

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

internal static class MaestroVault {
    const uint Generic = 1, LocalMachine = 2;
    const int NotFound = 1168;
    static int Stage = 22;
    static IOException Failure(int error) {
        if (error == 1312) Stage = 27;
        return new IOException();
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Entry {
        public uint flags, type;
        public string target, comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME modified;
        public uint size;
        public IntPtr blob;
        public uint persist, count;
        public IntPtr attributes, alias;
        public string user;
    }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern bool CredWriteW(ref Entry entry, uint flags);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern bool CredReadW(string target, uint type, uint flags, out IntPtr entry);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern bool CredDeleteW(string target, uint type, uint flags);
    [DllImport("advapi32.dll")]
    static extern void CredFree(IntPtr entry);

    static string Get(string name) {
        Stage = 23;
        IntPtr raw;
        if (!CredReadW(name, Generic, 0, out raw)) {
            int error = Marshal.GetLastWin32Error();
            if (error == NotFound) return "";
            throw Failure(error);
        }
        try {
            Stage = 26;
            Entry row = (Entry)Marshal.PtrToStructure(raw, typeof(Entry));
            if (row.type != Generic || row.persist != LocalMachine ||
                row.size != 43 || !String.Equals(row.target, name, StringComparison.OrdinalIgnoreCase) || row.user != "Narrative Maestro")
                throw new IOException();
            return Marshal.PtrToStringAnsi(row.blob, 43);
        } finally { CredFree(raw); }
    }

    // 入口没有可选路径或参数。管道以外的启动在访问系统存储前即停止。
    public static int Main(string[] args) {
        try {
            if (args.Length != 0 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 22;
            Run();
            return 0;
        } catch {
            return Stage;
        }
    }

    static void Run() {
        var input = new StreamReader(Console.OpenStandardInput(), Encoding.ASCII, false);
        string action = input.ReadLine(), slot = input.ReadLine();
        if (!Regex.IsMatch(slot, "^[a-f0-9]{64}$")) throw new IOException();
        string name = "NarrativeMaestro/v2/" + slot;
        if (action == "put") {
            string proof = input.ReadLine();
            if (!Regex.IsMatch(proof, "^[a-zA-Z0-9_-]{43}$") || Get(name) != "") throw new IOException();
            Entry row = new Entry {
                type = Generic, target = name, size = 43, persist = LocalMachine,
                blob = Marshal.StringToHGlobalAnsi(proof), user = "Narrative Maestro"
            };
            try {
                Stage = 24;
                if (!CredWriteW(ref row, 0)) throw Failure(Marshal.GetLastWin32Error());
            } finally { Marshal.ZeroFreeGlobalAllocAnsi(row.blob); }
            if (Get(name) != proof) throw new IOException();
        } else if (action == "get") {
            Console.Write(Get(name));
            return;
        } else if (action == "drop") {
            Stage = 25;
            if (!CredDeleteW(name, Generic, 0)) {
                int error = Marshal.GetLastWin32Error();
                if (error != NotFound) throw Failure(error);
            }
            if (Get(name) != "") throw new IOException();
        } else throw new IOException();
        Console.Write("ok");
    }
}
