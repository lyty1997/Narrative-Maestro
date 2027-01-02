# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：用 Windows PowerShell 5.1 在实际安装包上检查 DPI 往返布局，不改变显示设置。
param([Parameter(Mandatory=$true)][string]$DesktopExe)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$type = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $DesktopExe).Path).GetType('Desktop', $true)
$flags = [Reflection.BindingFlags]'Instance,NonPublic'
$ctor = $type.GetConstructors($flags)[0]
$form = $ctor.Invoke(@($true, $null))
try {
    # 不显示、不读写登记，阻止 Inspect 发起实际进程通信。
    $type.GetField('busy',$flags).SetValue($form,$true)
    $null = $type.GetMethod('SetupPage',$flags).Invoke($form,$null).GetAwaiter().GetResult()
    $page = $type.GetField('page',$flags).GetValue($form)
    $path = $type.GetField('path',$flags).GetValue($form)
    $check = $type.GetField('skills',$flags).GetValue($form)[0]
    $options = @($page.Controls | Where-Object { $_ -is [System.Windows.Forms.CheckBox] })
    if ($options.Count -ne 4 -or $options.Text -match 'MCP') { throw 'Unexpected host selection' }
    $path.Text = 'C:\DPI-348'
    $check.Checked = $true
    $fit = $type.GetMethod('FitWindow',$flags)
    $seen = @{}
    foreach ($dpi in 96,120,144,168,192,192,144,120,96) {
        if ($fit) { $fit.Invoke($form,@($dpi,$form.Bounds,$false)) }
        $px = $check.Font.Size
        if ($check.Font.Unit -eq 'Point') { $px = $px * 96 / 72 }
        if ($page.Width -ne [math]::Floor((614*$dpi+48)/96)-[math]::Floor((26*$dpi+48)/96) -or
            $path.Text -ne 'C:\DPI-348' -or !$check.Checked -or
            [math]::Abs($px - 10*$dpi/72) -gt 0.01) { throw "DPI $dpi scale/state width=$($page.Width) font=$px" }
        $bounds = foreach ($control in $page.Controls) {
            if (!$page.ClientRectangle.Contains($control.Bounds)) { throw "DPI $dpi clipped $($control.Text)" }
            foreach ($other in $page.Controls) {
                if ($other -ne $control -and $control.Bounds.IntersectsWith($other.Bounds)) {
                    throw "DPI $dpi overlap $($control.Text) / $($other.Text)"
                }
            }
            $control.Bounds.ToString()
        }
        $snapshot = $bounds -join '|'
        if ($seen.ContainsKey($dpi) -and $seen[$dpi] -ne $snapshot) { throw "DPI $dpi drift" }
        $seen[$dpi] = $snapshot
        "DPI $dpi controls=$($bounds.Count) OK"
    }
} finally {
    $form.Dispose()
}
