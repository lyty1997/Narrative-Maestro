/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅操作本程序当前用户、本机不漫游的通用凭据，固定脚本不含请求数据。
 */

// PowerShell 只装载固定系统接口。输入和返回值通过原生层的匿名管道传递，
// 不把凭据放进脚本、命令行、编译器输入或错误流。
export const windowsVault = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

public static class MaestroVault {
    const uint Generic = 1, LocalMachine = 2;
    const int NotFound = 1168;
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Entry {
        internal uint flags, type;
        internal string target, comment;
        internal System.Runtime.InteropServices.ComTypes.FILETIME modified;
        internal uint size;
        internal IntPtr blob;
        internal uint persist, count;
        internal IntPtr attributes, alias;
        internal string user;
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
        IntPtr raw;
        if (!CredReadW(name, Generic, 0, out raw)) {
            if (Marshal.GetLastWin32Error() == NotFound) return "";
            throw new IOException();
        }
        try {
            Entry row = (Entry)Marshal.PtrToStructure(raw, typeof(Entry));
            if (row.type != Generic || row.persist != LocalMachine ||
                row.size != 43 || row.target != name || row.user != "Narrative Maestro")
                throw new IOException();
            return Marshal.PtrToStringAnsi(row.blob, 43);
        } finally { CredFree(raw); }
    }

    public static void Run() {
        string action = Console.ReadLine(), slot = Console.ReadLine();
        if (!Regex.IsMatch(slot, "^[a-f0-9]{64}$")) throw new IOException();
        string name = "NarrativeMaestro/v2/" + slot;
        if (action == "put") {
            string proof = Console.ReadLine();
            if (!Regex.IsMatch(proof, "^[a-zA-Z0-9_-]{43}$") || Get(name) != "") throw new IOException();
            Entry row = new Entry {
                type = Generic, target = name, size = 43, persist = LocalMachine,
                blob = Marshal.StringToHGlobalAnsi(proof), user = "Narrative Maestro"
            };
            try {
                if (!CredWriteW(ref row, 0)) throw new IOException();
            } finally { Marshal.ZeroFreeGlobalAllocAnsi(row.blob); }
            if (Get(name) != proof) throw new IOException();
        } else if (action == "get") {
            Console.Write(Get(name));
            return;
        } else if (action == "drop") {
            if (!CredDeleteW(name, Generic, 0) && Marshal.GetLastWin32Error() != NotFound)
                throw new IOException();
            if (Get(name) != "") throw new IOException();
        } else throw new IOException();
        Console.Write("ok");
    }
}
'@
[MaestroVault]::Run()
`;
