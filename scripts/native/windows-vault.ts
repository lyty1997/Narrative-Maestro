/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅操作本程序当前用户、本机不漫游的通用凭据，固定脚本不含请求数据。
 */

// Windows PowerShell 会探测系统安装和模块目录。限制到系统目录，不从 PATH、
// 当前目录或用户模块寻找管理命令，也不把登录信息和应用配置传给子进程。
export function vaultEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const system = "C:\\Windows\\System32";
  return {
    NODE_ENV: "production",
    SystemRoot: "C:\\Windows",
    WINDIR: "C:\\Windows",
    SystemDrive: "C:",
    OS: "Windows_NT",
    PROCESSOR_ARCHITECTURE: "AMD64",
    PATHEXT: ".EXE",
    ProgramData: "C:\\ProgramData",
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    ProgramW6432: "C:\\Program Files",
    ComSpec: system + "\\cmd.exe",
    PATH: system,
    PSModulePath: system + "\\WindowsPowerShell\\v1.0\\Modules",
    TEMP: env["TEMP"],
    TMP: env["TMP"],
    USERPROFILE: env["USERPROFILE"],
    LOCALAPPDATA: env["LOCALAPPDATA"],
    APPDATA: env["APPDATA"]
  };
}

export function vaultStage(status: number | null): string {
  switch (status) {
    case 21:
      return "系统存储接口加载失败";
    case 22:
      return "系统存储输入无效";
    case 23:
      return "系统存储读取失败";
    case 24:
      return "系统存储写入失败";
    case 25:
      return "系统存储清理失败";
    case 26:
      return "系统存储核对失败";
    case 27:
      return "当前登录不支持系统存储";
    case null:
      return "系统存储进程中断";
    default:
      return "系统存储进程失败";
  }
}

// PowerShell 只装载固定系统接口。输入和返回值通过原生层的匿名管道传递，
// 不把凭据放进脚本、命令行、编译器输入或错误流。
export const loadVault = String.raw`
$ErrorActionPreference = 'Stop'
try {
Microsoft.PowerShell.Utility\Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

public static class MaestroVault {
    const uint Generic = 1, LocalMachine = 2;
    const int NotFound = 1168;
    public static int Stage = 22;
    static IOException Failure(int error) {
        if (error == 1312) Stage = 27;
        return new IOException();
    }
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
'@
} catch { exit 21 }
`;
export const windowsVault =
  loadVault +
  `
try { [MaestroVault]::Run() } catch { exit ([MaestroVault]::Stage) }
`;
