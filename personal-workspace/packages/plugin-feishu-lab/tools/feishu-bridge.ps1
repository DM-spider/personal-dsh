<#
  飞书桥：用 Windows UI 自动化读取/操作本机飞书客户端。
  只做三件事：扫描账号、点选账号、把窗口带到前台。
  输出统一为 base64(UTF-8 JSON)，避免 PowerShell 5.1 的 GBK 控制台把中文弄乱。

  结构（飞书 8.x）：
    TenantButtonMore        "更多账号"
    TenantBubbleView        账号弹层容器
    TenantButtonMenuItem    弹层里的每个账号（点击即切换）
    TenantMenuItemAddAccount "登录更多账号"
    TenantButtonBar         左栏底部的当前账号
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('scan', 'activate', 'focus', 'state')][string]$Action,
  [string]$Name = ''
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class FWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
  public struct POINT { public int X; public int Y; }
}
'@

# 本机是 200% 缩放；不声明 DPI 感知，SetCursorPos 的坐标会被系统再放大一次。
[void][FWin]::SetProcessDPIAware()

$MAX_POPUP_WAIT_MS = 1200

function Out-Json($obj) {
  $json = ''
  try { $json = ConvertTo-Json -InputObject $obj -Compress -Depth 6 } catch { $json = '' }
  if ([string]::IsNullOrEmpty($json)) {
    $kind = 'null'
    if ($null -ne $obj) { $kind = $obj.GetType().FullName }
    $json = '{"ok":false,"error":"serialize-empty","objType":"' + $kind + '"}'
  }
  $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
  Write-Output ('B64:' + $b64)
}

function Get-FeishuWindow {
  $procs = @(Get-Process Feishu -ErrorAction SilentlyContinue)
  if ($procs.Count -eq 0) { return $null }
  $pids = @($procs | ForEach-Object { $_.Id })
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $best = $null
  $bestArea = 0
  foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
    if ($pids -notcontains $w.Current.ProcessId) { continue }
    if ($w.Current.ClassName -ne 'Chrome_WidgetWin_1') { continue }
    $r = $w.Current.BoundingRectangle
    $area = $r.Width * $r.Height
    if ($area -gt $bestArea) { $bestArea = $area; $best = $w }
  }
  if (-not $best) { return $null }
  return $best
}

function Get-ByClass($winElement, [string]$className) {
  $all = $winElement.FindAll(
    [System.Windows.Automation.TreeScope]::Descendants,
    [System.Windows.Automation.Condition]::TrueCondition
  )
  return @($all | Where-Object { $_.Current.ClassName -eq $className })
}

function Get-AccountItems($winElement) {
  $raw = Get-ByClass $winElement 'TenantButtonMenuItem'
  $rows = @()
  foreach ($el in $raw) {
    $r = $el.Current.BoundingRectangle
    if ($r.Width -le 0) { continue }
    $rows += [pscustomobject]@{
      name = $el.Current.Name
      x = [int]$r.X
      y = [int]$r.Y
      w = [int]$r.Width
      h = [int]$r.Height
      element = $el
    }
  }
  return @($rows | Sort-Object y)
}

$script:SavedCursor = $null

function Save-Cursor {
  if ($null -ne $script:SavedCursor) { return }
  $p = New-Object FWin+POINT
  [FWin]::GetCursorPos([ref]$p) | Out-Null
  $script:SavedCursor = $p
}

function Restore-Cursor {
  if ($null -eq $script:SavedCursor) { return }
  [FWin]::SetCursorPos($script:SavedCursor.X, $script:SavedCursor.Y) | Out-Null
  $script:SavedCursor = $null
}

function Invoke-Click([int]$x, [int]$y, [switch]$KeepCursor) {
  Save-Cursor
  [FWin]::SetCursorPos($x, $y) | Out-Null
  Start-Sleep -Milliseconds 90
  [FWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 45
  [FWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 150
  # 飞书的账号浮层在指针离开按钮时会关闭，需要读列表时必须把指针留在原位。
  if (-not $KeepCursor) { Restore-Cursor }
}

function Click-Element($el, [switch]$KeepCursor) {
  $r = $el.Current.BoundingRectangle
  Invoke-Click ([int]($r.X + $r.Width / 2)) ([int]($r.Y + $r.Height / 2)) -KeepCursor:$KeepCursor
}

function Send-Escape {
  [FWin]::keybd_event(0x1B, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
  [FWin]::keybd_event(0x1B, 0, 2, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 160
}

function Open-AccountMenu($winElement) {
  # 弹层已开就直接用
  $items = Get-AccountItems $winElement
  if ($items.Count -gt 0) { return $items }
  $more = @(Get-ByClass $winElement 'TenantButtonMore')
  if ($more.Count -eq 0) { return @() }
  # 最多试两次：第一次点击可能只是激活窗口，或把已经开着的浮层关掉。
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    Click-Element $more[0] -KeepCursor
    $waited = 0
    while ($waited -lt $MAX_POPUP_WAIT_MS) {
      Start-Sleep -Milliseconds 200
      $waited += 200
      $items = Get-AccountItems $winElement
      if ($items.Count -gt 0) { return $items }
    }
    Start-Sleep -Milliseconds 250
  }
  Restore-Cursor
  return @()
}

function Get-LockState {
  try {
    $desktop = [FWin]::OpenInputDesktop(0, $false, 0x0100)
    if ($desktop -eq [IntPtr]::Zero) { return $true }
    [FWin]::CloseDesktop($desktop) | Out-Null
    return $false
  } catch {
    return $true
  }
}

$procs = @(Get-Process Feishu -ErrorAction SilentlyContinue)
$locked = Get-LockState

if ($Action -eq 'state') {
  $stateWindow = Get-FeishuWindow
  $activeName = ''
  if ($null -ne $stateWindow) {
    $bar = @(Get-ByClass $stateWindow 'TenantButtonBar')
    if ($bar.Count -gt 0) { $activeName = $bar[0].Current.Name }
  }
  Out-Json @{
    ok = $true
    action = 'state'
    running = ($procs.Count -gt 0)
    locked = $locked
    windowFound = ($null -ne $stateWindow)
    active = $activeName
    checkedAt = (Get-Date).ToString('o')
  }
  exit 0
}

$winElement = Get-FeishuWindow
if (-not $winElement -and $procs.Count -gt 0 -and ($Action -eq 'scan' -or $Action -eq 'activate')) {
  # 用户主动点了切换/扫描：把缩到托盘里的飞书唤回来再继续（state 轮询不唤醒，避免窗口自己弹出）。
  $exe = ''
  foreach ($p in $procs) {
    try {
      if ($p.Path -and $p.Path -like '*Feishu.exe') {
        # 优先用安装目录下的启动器（它能从托盘还原窗口），拿不到再用进程自身的 exe。
        $root = Split-Path (Split-Path $p.Path -Parent) -Parent
        $launcher = Join-Path $root 'Feishu.exe'
        if (Test-Path $launcher) { $exe = $launcher } else { $exe = $p.Path }
        break
      }
    } catch { }
  }
  if (-not $exe) { $exe = 'D:\FeiShu\Feishu.exe' }
  Start-Process -FilePath $exe -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 16; $i++) {
    Start-Sleep -Milliseconds 400
    $winElement = Get-FeishuWindow
    if ($winElement) { break }
  }
}
if (-not $winElement) {
  $notFound = 'feishu-window-not-found'
  if ($procs.Count -eq 0) { $notFound = 'feishu-not-running' }
  Out-Json @{ ok = $false; error = $notFound; locked = $locked; action = $Action }
  exit 0
}

$handle = [IntPtr]$winElement.Current.NativeWindowHandle
$winRect = $winElement.Current.BoundingRectangle

function Raise-Window {
  if ([FWin]::IsIconic($handle)) { [FWin]::ShowWindow($handle, 9) | Out-Null }
  # 只抬 HWND_TOP 在这台机器上压不过前台窗口；TOPMOST→NOTOPMOST 能抬到同层最上。
  [FWin]::SetWindowPos($handle, [IntPtr](-1), 0, 0, 0, 0, 0x0003) | Out-Null
  Start-Sleep -Milliseconds 160
  [FWin]::SetWindowPos($handle, [IntPtr](-2), 0, 0, 0, 0, 0x0003) | Out-Null
  Start-Sleep -Milliseconds 160
}

try {
switch ($Action) {
  'scan' {
    $step = 'start'
    $bar = @(Get-ByClass $winElement 'TenantButtonBar')
    $activeName = if ($bar.Count -gt 0) { $bar[0].Current.Name } else { '' }

    # 不先抬窗，点击会落在遮挡窗口上，浮层打不开。
    $step = 'raise'
    Raise-Window
    $step = 'open-menu'
    $items = Open-AccountMenu $winElement
    $step = 'names'
    $names = @()
    foreach ($it in $items) {
      $n = [string]$it.name
      if ($n) { $names += $n }
    }
    $step = 'escape'
    Send-Escape
    Restore-Cursor

    # 弹层只列"可以切过去的"账号，当前账号在底部栏上；合并成一个完整列表。
    $step = 'build-list'
    $list = @()
    if ($activeName -ne '') { $list += @{ name = $activeName; active = $true } }
    $step = 'build-list-loop'
    foreach ($item in $items) {
      if ($item.name -eq $activeName) { continue }
      $list += @{ name = $item.name; active = $false; x = $item.x; y = $item.y; w = $item.w; h = $item.h }
    }
    $step = 'emit'

    Out-Json @{
      ok = $true
      action = 'scan'
      active = $activeName
      locked = $locked
      switchable = $names.Count
      accountCount = $list.Count
      accounts = $list
      window = @{ handle = [int64]$handle; x = [int]$winRect.X; y = [int]$winRect.Y; w = [int]$winRect.Width; h = [int]$winRect.Height }
    }
  }
  'focus' {
    Raise-Window
    Out-Json @{ ok = $true; action = 'focus'; handle = [int64]$handle; foreground = [int64]([FWin]::GetForegroundWindow()) }
  }
  'activate' {
    Raise-Window
    $bar = @(Get-ByClass $winElement 'TenantButtonBar')
    $activeName = if ($bar.Count -gt 0) { $bar[0].Current.Name } else { '' }

    if ($Name -ne '' -and $activeName -eq $Name) {
      Out-Json @{ ok = $true; action = 'activate'; name = $Name; alreadyActive = $true; foreground = [int64]([FWin]::GetForegroundWindow()) }
      exit 0
    }

    $items = Open-AccountMenu $winElement
    $target = $null
    if ($Name -ne '') {
      $target = $items | Where-Object { $_.name -eq $Name } | Select-Object -First 1
      if (-not $target) { $target = $items | Where-Object { $_.name -like "*$Name*" } | Select-Object -First 1 }
    }
    if (-not $target -and $items.Count -eq 1) { $target = $items[0] }

    if (-not $target) {
      Send-Escape
      Out-Json @{
        ok = $false
        error = 'account-not-found'
        action = 'activate'
        requested = $Name
        active = $activeName
        available = @($items | ForEach-Object { $_.name })
      }
      exit 0
    }

    Click-Element $target.element
    Start-Sleep -Milliseconds 400
    Out-Json @{
      ok = $true
      action = 'activate'
      name = $target.name
      active = $activeName
      locked = $locked
      accountCount = $items.Count
      foreground = [int64]([FWin]::GetForegroundWindow())
      window = [int64]$handle
    }
  }
}
} catch {
  Out-Json @{
    ok = $false
    action = $Action
    error = 'exception'
    message = $_.Exception.Message
    line = $_.InvocationInfo.ScriptLineNumber
    step = $step
    stack = $_.ScriptStackTrace
  }
}
