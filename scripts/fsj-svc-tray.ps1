param(
  [string]$ApiUrl = "http://127.0.0.1:8799",
  [string]$ThemePath = "D:\Item\fsj-cli\config\svc-ui-theme.json",
  [string]$PrefsPath = "C:\temp\fsj-logs\svc\hud-prefs.json",
  [string]$FontSize = "",
  [string]$CaptureCollapsed = "",
  [string]$CaptureExpanded = "",
  [string]$CaptureAlertLog = "",
  [string]$CaptureServiceLog = "",
  [string]$CaptureEvoMain = "",
  [string]$CaptureEvoSchema = "",
  [string]$CaptureEvoCausal = "",
  [string]$CaptureEvoReminder = "",
  [string]$DefaultEvoAgent = ""
)

$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Xaml, System.Net.Http

Add-Type -ReferencedAssemblies PresentationFramework, PresentationCore, WindowsBase, System.Xaml -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;

public static class FsjSmoothDrag {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")]
  private static extern bool GetCursorPos(out POINT lpPoint);

  public static volatile bool IsDragging = false;

  private static Point GetCursorDip(Window win) {
    POINT pt;
    GetCursorPos(out pt);
    var src = PresentationSource.FromVisual(win);
    if (src != null && src.CompositionTarget != null) {
      return src.CompositionTarget.TransformFromDevice.Transform(new Point(pt.X, pt.Y));
    }
    return new Point(pt.X, pt.Y);
  }

  private static bool IsInsideButton(DependencyObject obj) {
    var cur = obj;
    while (cur != null) {
      if (cur is ButtonBase) return true;
      cur = VisualTreeHelper.GetParent(cur);
    }
    return false;
  }

  public static void ClearPosAnim(Window win) {
    double l = win.Left, t = win.Top;
    win.BeginAnimation(Window.LeftProperty, null);
    win.BeginAnimation(Window.TopProperty, null);
    win.Left = l;
    win.Top = t;
  }

  public static void SnapToEdge(Window win, int edgeGap, bool magneticEdge, bool animate) {
    win.UpdateLayout();
    var wa = SystemParameters.WorkArea;
    double pad = 14 - edgeGap;
    double minL = wa.Left - pad;
    double maxL = Math.Max(minL, wa.Right - win.ActualWidth + pad);
    double minT = wa.Top - pad;
    double maxT = Math.Max(minT, wa.Bottom - win.ActualHeight + pad);

    double tL = Math.Min(maxL, Math.Max(minL, win.Left));
    double tT = Math.Min(maxT, Math.Max(minT, win.Top));
    if (magneticEdge) {
      if ((tL - minL) <= 72) tL = minL;
      else if ((maxL - tL) <= 72) tL = maxL;
    }
    ClearPosAnim(win);
    if (!animate || (Math.Abs(win.Left - tL) < 1 && Math.Abs(win.Top - tT) < 1)) {
      win.Left = tL;
      win.Top = tT;
      return;
    }
    var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
    var dur = new Duration(TimeSpan.FromMilliseconds(180));
    var aL = new DoubleAnimation(win.Left, tL, dur) { EasingFunction = ease, FillBehavior = FillBehavior.Stop };
    var aT = new DoubleAnimation(win.Top, tT, dur) { EasingFunction = ease, FillBehavior = FillBehavior.Stop };
    win.Left = tL;
    win.Top = tT;
    win.BeginAnimation(Window.LeftProperty, aL);
    win.BeginAnimation(Window.TopProperty, aT);
  }

  public static void Attach(Window win, UIElement el, int edgeGap, Action onClick) {
    bool active = false;
    bool moved = false;
    Point startCur = new Point();
    double startL = 0, startT = 0;

    el.MouseLeftButtonDown += (s, e) => {
      if (IsInsideButton(e.OriginalSource as DependencyObject)) return;
      ClearPosAnim(win);
      active = true;
      IsDragging = true;
      moved = false;
      startCur = GetCursorDip(win);
      startL = win.Left;
      startT = win.Top;
      el.CaptureMouse();
      e.Handled = true;
    };

    el.MouseMove += (s, e) => {
      if (!active) return;
      if (e.LeftButton != MouseButtonState.Pressed) {
        active = false;
        IsDragging = false;
        if (el.IsMouseCaptured) el.ReleaseMouseCapture();
        if (moved) SnapToEdge(win, edgeGap, true, true);
        return;
      }
      var cur = GetCursorDip(win);
      double dx = cur.X - startCur.X;
      double dy = cur.Y - startCur.Y;
      if (!moved && (Math.Abs(dx) > 4 || Math.Abs(dy) > 4)) moved = true;
      if (moved) {
        win.Left = startL + dx;
        win.Top = startT + dy;
      }
    };

    Action finish = () => {
      if (!active) return;
      bool wasMoved = moved;
      active = false;
      IsDragging = false;
      if (el.IsMouseCaptured) el.ReleaseMouseCapture();
      if (!wasMoved && onClick != null) onClick();
      else if (wasMoved) SnapToEdge(win, edgeGap, true, true);
    };

    el.MouseLeftButtonUp += (s, e) => {
      if (!active) return;
      finish();
      e.Handled = true;
    };

    el.LostMouseCapture += (s, e) => {
      if (active) finish();
    };
  }
}
"@ -ErrorAction Stop

$isCapture = ($CaptureCollapsed -ne "" -or $CaptureExpanded -ne "" -or $CaptureAlertLog -ne "" -or $CaptureServiceLog -ne "" -or $CaptureEvoMain -ne "" -or $CaptureEvoSchema -ne "" -or $CaptureEvoCausal -ne "" -or $CaptureEvoReminder -ne "")
$mutex = $null
if (-not $isCapture) {
  $createdNew = $false
  $mutex = New-Object System.Threading.Mutex($true, "Global\FSJ_SVC_FLOATING_HUD_V1", [ref]$createdNew)
  if (-not $createdNew) { exit 0 }
}

# 061 令狐霜 v3.1「高对比锐利版（96 DPI 实机纠偏）」守护 + 进化观测双模令牌
$theme = @{
  colors = @{
    capsuleBg           = "#FA11151E"
    capsuleHoverBg      = "#FC19202E"
    capsuleBorder       = "#38F8F5EE"
    capsuleHoverBorder  = "#9EEAC49B"
    panelBg             = "#FC11151E"
    panelBorder         = "#38F8F5EE"
    headerBg            = "#FF161C28"
    divider             = "#24F8F5EE"
    rowBg               = "#FF1B212E"
    rowBorder           = "#2BF8F5EE"
    rowWarnBg           = "#FF25221B"
    rowWarnBorder       = "#7AF4BE62"
    rowErrBg            = "#FF271B1E"
    rowErrBorder        = "#80F28073"
    logBg               = "#FF0B0E14"
    textPrimary         = "#FFF8F5EE"
    textSecondary       = "#FFD8D3C8"
    textMuted           = "#FFABA69C"
    textErrSoft         = "#FFFFA59A"
    accentGold          = "#FFEAC49B"
    btnBg               = "#FF232A3A"
    btnHover            = "#FF2E374B"
    btnGoldBg           = "#40EAC49B"
    btnGoldBorder       = "#B8EAC49B"
    btnDangerBg         = "#47F28073"
    btnDangerHover      = "#6BF28073"
    lightGreen          = "#FF52D4B0"
    lightGreenGlow      = "#4752D4B0"
    lightYellow         = "#FFF4BE62"
    lightYellowGlow     = "#4DF4BE62"
    lightRed            = "#FFF28073"
    lightRedGlow        = "#52F28073"
    lightGray           = "#FF8C877E"
    evoDot              = "#FFEAC49B"
    evoDotGlow          = "#52EAC49B"
    tabTrackBg          = "#FF0B0E14"
    tabTrackBorder      = "#29F8F5EE"
    tabActiveBg         = "#3DEAC49B"
    tabActiveBorder     = "#A6EAC49B"
    pillSelectedBg      = "#FF2B2622"
    pillSelectedBorder  = "#D9EAC49B"
    scoreCardBorder     = "#73EAC49B"
    tierL1Bar           = "#FF52D4B0"
    tierL2Bar           = "#FFEAC49B"
    tierL3Bar           = "#FFF4BE62"
    confHighBar         = "#FF52D4B0"
    confMidBar          = "#FFF4BE62"
    confLowBar          = "#FFF28073"
    badgeRefutedBg      = "#38F28073"
    badgeRefutedBorder  = "#B8F28073"
    badgeVerifiedBg     = "#3352D4B0"
    badgeVerifiedBorder = "#B352D4B0"
    capTagBg            = "#FF262E3F"
    capTagBorder        = "#42F8F5EE"
    capTagText          = "#FFF8F5EE"
    avatarRingSelected  = "#FFEAC49B"
    avatarRingGlow      = "#3DEAC49B"
    avatarRingIdle      = "#57F8F5EE"
    boundaryBar         = "#B8EAC49B"
    avatarDiscIn        = "#FF4B5570"
    avatarDiscOut       = "#FF1E2432"
  }
  metrics = @{
    capsuleWidth       = 214
    capsuleHeight      = 40
    capsuleRadius      = 20
    dotSize            = 8
    evoDotSize         = 5
    panelWidth         = 460
    panelRadius        = 14
    cardHeight         = 68
    cardRadius         = 10
    drawerHeight       = 272
    drawerBottomRadius = 13
    edgeGap            = 12
    fontFamily         = "Microsoft YaHei UI, Segoe UI, Noto Sans SC"
    serifFamily        = "SimSun, Microsoft YaHei UI"
    monoFamily         = "Consolas, Cascadia Mono, Courier New"
  }
}

# 四档字号配置（v3.1 061 正身：默认 M 档，优先从 svc-ui-theme.json 热读）
$script:fontOrder = @("S", "M", "L", "XL")
$script:fontPresets = @{
  "S"  = @{ key = "S";  label = "紧凑 S";  short = "字S";  scale = 1.05; panelW = 424; capW = 198; capH = 36; cardH = 60; kpiH = 70; drawerH = 240; btnH = 26; tabH = 24; avatarSm = 20; avatarLg = 62; schemaC0 = 184; schemaC1 = 78; footH = 40 }
  "M"  = @{ key = "M";  label = "标准 M";  short = "字M";  scale = 1.22; panelW = 460; capW = 214; capH = 40; cardH = 68; kpiH = 78; drawerH = 272; btnH = 28; tabH = 26; avatarSm = 22; avatarLg = 68; schemaC0 = 206; schemaC1 = 84; footH = 42 }
  "L"  = @{ key = "L";  label = "大号 L";  short = "字L";  scale = 1.38; panelW = 500; capW = 236; capH = 44; cardH = 76; kpiH = 86; drawerH = 304; btnH = 31; tabH = 29; avatarSm = 24; avatarLg = 76; schemaC0 = 228; schemaC1 = 92; footH = 46 }
  "XL" = @{ key = "XL"; label = "特大 XL"; short = "字XL"; scale = 1.54; panelW = 540; capW = 258; capH = 48; cardH = 84; kpiH = 94; drawerH = 336; btnH = 34; tabH = 32; avatarSm = 26; avatarLg = 84; schemaC0 = 250; schemaC1 = 100; footH = 50 }
}
$script:targetPx = @{
  "name"      = @{ S = 14.0; M = 16.0; L = 18.0; XL = 20.0 }
  "body"      = @{ S = 12.0; M = 13.5; L = 15.0; XL = 16.5 }
  "secondary" = @{ S = 11.5; M = 12.5; L = 13.5; XL = 15.0 }
  "badge"     = @{ S = 10.5; M = 11.5; L = 12.5; XL = 13.5 }
  "kpiValue"  = @{ S = 17.0; M = 19.0; L = 22.0; XL = 25.0 }
  "score"     = @{ S = 23.0; M = 26.0; L = 30.0; XL = 34.0 }
  "log"       = @{ S = 11.0; M = 12.5; L = 14.0; XL = 15.5 }
}

if (Test-Path $ThemePath) {
  try {
    $rawTheme = Get-Content -Path $ThemePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($rawTheme.colors) {
      foreach ($p in $rawTheme.colors.PSObject.Properties) { $theme.colors[$p.Name] = [string]$p.Value }
    }
    if ($rawTheme.metrics) {
      foreach ($p in $rawTheme.metrics.PSObject.Properties) { $theme.metrics[$p.Name] = $p.Value }
    }
    if ($rawTheme.fontScale -and $rawTheme.fontScale.presets) {
      foreach ($fk in $script:fontOrder) {
        $srcP = $rawTheme.fontScale.presets.$fk
        if ($srcP) {
          $h = @{ key = $fk }
          foreach ($pr in $srcP.PSObject.Properties) { $h[$pr.Name] = $pr.Value }
          $script:fontPresets[$fk] = $h
        }
      }
    }
    if ($rawTheme.fontScale -and $rawTheme.fontScale.targetPx) {
      foreach ($slotProp in $rawTheme.fontScale.targetPx.PSObject.Properties) {
        $m = @{}
        foreach ($fk in $script:fontOrder) {
          $v = $slotProp.Value.$fk
          if ($null -ne $v) { $m[$fk] = [double]$v }
        }
        if ($m.Count -gt 0) { $script:targetPx[$slotProp.Name] = $m }
      }
    }
  } catch {}
}

function Load-HudPrefs {
  $res = @{ fontSize = "M"; activeMode = "guard"; selectedEvoAgent = "061" }
  if ($PrefsPath -and (Test-Path $PrefsPath)) {
    try {
      $j = Get-Content -Path $PrefsPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($j.fontSize -and $script:fontPresets.ContainsKey([string]$j.fontSize)) { $res.fontSize = [string]$j.fontSize }
      if ($j.activeMode -in @("guard", "evo")) { $res.activeMode = [string]$j.activeMode }
      if ($j.selectedEvoAgent) { $res.selectedEvoAgent = [string]$j.selectedEvoAgent }
    } catch {}
  }
  return $res
}

$script:prefs = Load-HudPrefs
$script:fontSizeKey = if ($FontSize -and $script:fontPresets.ContainsKey($FontSize.ToUpper())) { $FontSize.ToUpper() } else { [string]$script:prefs.fontSize }
$script:activeMode  = [string]$script:prefs.activeMode
$script:selectedEvoAgent = if ($DefaultEvoAgent -ne "") { $DefaultEvoAgent } else { [string]$script:prefs.selectedEvoAgent }

function Save-HudPrefs {
  if ($isCapture -or -not $PrefsPath) { return }
  try {
    $dir = Split-Path -Parent $PrefsPath
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $obj = [ordered]@{
      fontSize         = $script:fontSizeKey
      activeMode       = $script:activeMode
      selectedEvoAgent = $script:selectedEvoAgent
      updatedAt        = (Get-Date).ToString("yyyy-MM-ddTHH:mm:sszzz")
    }
    $json = ($obj | ConvertTo-Json -Depth 3)
    [System.IO.File]::WriteAllText($PrefsPath, $json, (New-Object System.Text.UTF8Encoding($false)))
  } catch {}
}

function Get-CurPreset { return $script:fontPresets[$script:fontSizeKey] }
function Fs([double]$base) {
  $p = Get-CurPreset
  return [Math]::Round($base * [double]$p.scale, 1)
}
function Tp([string]$slot, [double]$fallbackBase = 12.0) {
  if ($script:targetPx.ContainsKey($slot) -and $script:targetPx[$slot].ContainsKey($script:fontSizeKey)) {
    return [double]$script:targetPx[$slot][$script:fontSizeKey]
  }
  return Fs $fallbackBase
}

$bc = New-Object System.Windows.Media.BrushConverter
function Brush([string]$hex) { return $bc.ConvertFromString($hex) }
function LightCoreBrush([string]$light) {
  switch ($light) {
    "green"  { return Brush $theme.colors.lightGreen }
    "yellow" { return Brush $theme.colors.lightYellow }
    "red"    { return Brush $theme.colors.lightRed }
    default  { return Brush $theme.colors.lightGray }
  }
}
function LightGlowBrush([string]$light) {
  switch ($light) {
    "green"  { return Brush $theme.colors.lightGreenGlow }
    "yellow" { return Brush $theme.colors.lightYellowGlow }
    "red"    { return Brush $theme.colors.lightRedGlow }
    default  { return Brush "#246E6A63" }
  }
}
function ShortDisplayName($svc) {
  switch ([string]$svc.id) {
    "a2a-bridge"        { return "A2A 事件桥" }
    "dac-web"           { return "社区网页" }
    "dac-api"           { return "社区接口" }
    "chrome-cdp"        { return "ChatGPT" }
    "ego-browser"       { return "Ego 浏览器" }
    "world-tree-editor" { return "世界树编辑器" }
    default             { return [string]$svc.label }
  }
}

$script:avatarBitmapCache = @{}
function Get-AvatarBitmap([string]$filePath) {
  if (-not $filePath -or -not (Test-Path $filePath)) { return $null }
  try {
    $fi = Get-Item -LiteralPath $filePath -ErrorAction Stop
    $cacheKey = "$($filePath)|$($fi.LastWriteTimeUtc.Ticks)|$($fi.Length)"
    if ($script:avatarBitmapCache.ContainsKey($cacheKey)) {
      return $script:avatarBitmapCache[$cacheKey]
    }
    $bmp = New-Object System.Windows.Media.Imaging.BitmapImage
    $bmp.BeginInit()
    $bmp.CacheOption = [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
    $bmp.CreateOptions = [System.Windows.Media.Imaging.BitmapCreateOptions]::IgnoreImageCache
    $bmp.UriSource = New-Object System.Uri($filePath, [System.UriKind]::Absolute)
    $bmp.EndInit()
    $bmp.Freeze()
    $script:avatarBitmapCache[$cacheKey] = $bmp
    return $bmp
  } catch { return $null }
}

function Get-AgentGlyph([string]$agentId, [string]$label) {
  if ($label) {
    $parts = ($label.Trim() -split '\s+')
    if ($parts.Count -ge 2 -and $parts[1].Length -ge 1) { return $parts[1].Substring(0, 1) }
    if ($label.Length -ge 1) { return $label.Substring(0, 1) }
  }
  return $(if ($agentId) { $agentId } else { "?" })
}

# 严格遵循人物圆窗铁律 + 061 v3.1 金环/外晕令牌（128 母版 HighQuality 渲染，零文件锁）
function New-CircularAvatar([string]$avatarPath, [string]$agentId, [string]$label, [double]$size, [bool]$highlighted, [bool]$isLarge = $false) {
  $outerSize = if ($isLarge -and $highlighted) { $size + 4 } else { $size }
  $grid = New-Object System.Windows.Controls.Grid
  $grid.Width = $outerSize
  $grid.Height = $outerSize
  $grid.VerticalAlignment = "Center"
  $grid.HorizontalAlignment = "Center"

  if ($isLarge -and $highlighted) {
    $glow = New-Object System.Windows.Shapes.Ellipse
    $glow.Width = $outerSize; $glow.Height = $outerSize
    $glow.Fill = Brush $theme.colors.avatarRingGlow
    [void]$grid.Children.Add($glow)
  }

  $bmp = Get-AvatarBitmap $avatarPath
  if ($null -ne $bmp) {
    $circle = New-Object System.Windows.Shapes.Ellipse
    $circle.Width = $size
    $circle.Height = $size
    $ib = New-Object System.Windows.Media.ImageBrush($bmp)
    $ib.Stretch = [System.Windows.Media.Stretch]::UniformToFill
    $ib.AlignmentX = [System.Windows.Media.AlignmentX]::Center
    $ib.AlignmentY = [System.Windows.Media.AlignmentY]::Center
    [System.Windows.Media.RenderOptions]::SetBitmapScalingMode($circle, [System.Windows.Media.BitmapScalingMode]::HighQuality)
    $circle.Fill = $ib
    $circle.Stroke = if ($highlighted) { Brush $theme.colors.avatarRingSelected } else { Brush $theme.colors.avatarRingIdle }
    $circle.StrokeThickness = if ($isLarge -and $highlighted) { 1.8 } elseif ($highlighted) { 1.5 } else { 1.0 }
    if (-not $highlighted -and -not $isLarge) { $circle.Opacity = 0.88 }
    [void]$grid.Children.Add($circle)
  } else {
    $bg = New-Object System.Windows.Shapes.Ellipse
    $bg.Width = $size
    $bg.Height = $size
    $bg.Fill = if ($highlighted) { Brush $theme.colors.avatarDiscIn } else { Brush $theme.colors.avatarDiscOut }
    $bg.Stroke = if ($highlighted) { Brush $theme.colors.avatarRingSelected } else { Brush $theme.colors.avatarRingIdle }
    $bg.StrokeThickness = if ($isLarge -and $highlighted) { 1.8 } else { 1.0 }
    [void]$grid.Children.Add($bg)

    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = Get-AgentGlyph $agentId $label
    $tb.Foreground = if ($highlighted) { Brush $theme.colors.accentGold } else { Brush $theme.colors.textSecondary }
    $tb.FontFamily = $theme.metrics.serifFamily
    $tb.FontSize = [Math]::Max(10.0, [Math]::Round($size * 0.44, 1))
    $tb.FontWeight = "SemiBold"
    $tb.HorizontalAlignment = "Center"
    $tb.VerticalAlignment = "Center"
    [void]$grid.Children.Add($tb)
  }
  return $grid
}

function Start-HaloAnimation([System.Windows.Shapes.Ellipse]$halo, [string]$light) {
  $halo.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null)
  if ($light -eq "yellow") {
    $anim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $anim.From = 0.45; $anim.To = 1.0
    $anim.Duration = [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(1600))
    $anim.AutoReverse = $true
    $anim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $halo.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $anim)
  } elseif ($light -eq "red") {
    $anim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $anim.From = 0.35; $anim.To = 1.0
    $anim.Duration = [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(900))
    $anim.AutoReverse = $true
    $anim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $halo.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $anim)
  } elseif ($light -eq "evo") {
    $anim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $anim.From = 0.38; $anim.To = 1.0
    $anim.Duration = [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(1800))
    $anim.AutoReverse = $true
    $anim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $halo.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $anim)
  } else {
    $halo.Opacity = 1.0
  }
}

$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="FSJ 守护"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ShowActivated="False"
        ResizeMode="NoResize"
        SizeToContent="WidthAndHeight"
        UseLayoutRounding="True"
        SnapsToDevicePixels="True"
        TextOptions.TextFormattingMode="Display"
        TextOptions.TextRenderingMode="ClearType">
  <Window.Resources>
    <Style x:Key="HudBtn" TargetType="Button">
      <Setter Property="Background" Value="$($theme.colors.btnBg)"/>
      <Setter Property="Foreground" Value="$($theme.colors.textSecondary)"/>
      <Setter Property="BorderBrush" Value="$($theme.colors.rowBorder)"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Height" Value="28"/>
      <Setter Property="Padding" Value="10,0"/>
      <Setter Property="FontSize" Value="12.5"/>
      <Setter Property="FontFamily" Value="$($theme.metrics.fontFamily)"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="$($theme.colors.btnHover)"/>
                <Setter Property="Foreground" Value="$($theme.colors.textPrimary)"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter TargetName="bd" Property="Opacity" Value="0.5"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="GoldBtn" TargetType="Button" BasedOn="{StaticResource HudBtn}">
      <Setter Property="Background" Value="$($theme.colors.btnGoldBg)"/>
      <Setter Property="BorderBrush" Value="$($theme.colors.btnGoldBorder)"/>
      <Setter Property="Foreground" Value="$($theme.colors.textPrimary)"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#4DC49776"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="DangerBtn" TargetType="Button" BasedOn="{StaticResource HudBtn}">
      <Setter Property="Background" Value="$($theme.colors.btnDangerBg)"/>
      <Setter Property="BorderBrush" Value="#80CF5B4E"/>
      <Setter Property="Foreground" Value="$($theme.colors.textPrimary)"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="$($theme.colors.btnDangerHover)"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="StopBtn" TargetType="Button" BasedOn="{StaticResource HudBtn}">
      <Setter Property="Padding" Value="8,0"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="$($theme.colors.btnDangerBg)"/>
                <Setter TargetName="bd" Property="BorderBrush" Value="#80CF5B4E"/>
                <Setter Property="Foreground" Value="$($theme.colors.textErrSoft)"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter TargetName="bd" Property="Opacity" Value="0.5"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="StartBtn" TargetType="Button" BasedOn="{StaticResource HudBtn}">
      <Setter Property="Background" Value="#213FA88E"/>
      <Setter Property="BorderBrush" Value="#593FA88E"/>
      <Setter Property="Foreground" Value="$($theme.colors.lightGreen)"/>
      <Setter Property="Padding" Value="8,0"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#383FA88E"/>
                <Setter Property="Foreground" Value="$($theme.colors.textPrimary)"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter TargetName="bd" Property="Opacity" Value="0.5"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="LogActiveBtn" TargetType="Button" BasedOn="{StaticResource HudBtn}">
      <Setter Property="Background" Value="#33C49776"/>
      <Setter Property="BorderBrush" Value="#99C49776"/>
      <Setter Property="Foreground" Value="$($theme.colors.accentGold)"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#47C49776"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="ModeTabBtn" TargetType="Button">
      <Setter Property="Background" Value="Transparent"/>
      <Setter Property="Foreground" Value="$($theme.colors.textSecondary)"/>
      <Setter Property="BorderBrush" Value="Transparent"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Height" Value="25"/>
      <Setter Property="Padding" Value="10,0"/>
      <Setter Property="FontSize" Value="12.5"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="FontFamily" Value="$($theme.metrics.fontFamily)"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="6" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="DrawerTabBtn" TargetType="Button">
      <Setter Property="Background" Value="Transparent"/>
      <Setter Property="Foreground" Value="$($theme.colors.textSecondary)"/>
      <Setter Property="BorderBrush" Value="Transparent"/>
      <Setter Property="BorderThickness" Value="0,0,0,2"/>
      <Setter Property="Padding" Value="2,2,2,5"/>
      <Setter Property="FontSize" Value="12.5"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="FontFamily" Value="$($theme.metrics.fontFamily)"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border Background="Transparent" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style TargetType="ScrollBar">
      <Setter Property="Width" Value="5"/>
      <Setter Property="MinWidth" Value="5"/>
      <Setter Property="Background" Value="Transparent"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="ScrollBar">
            <Grid Background="Transparent">
              <Track x:Name="PART_Track" IsDirectionReversed="True">
                <Track.Thumb>
                  <Thumb>
                    <Thumb.Template>
                      <ControlTemplate TargetType="Thumb">
                        <Border Background="#38F4EFE4" CornerRadius="2.5" Margin="0,2"/>
                      </ControlTemplate>
                    </Thumb.Template>
                  </Thumb>
                </Track.Thumb>
              </Track>
            </Grid>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="GhostLinkBtn" TargetType="Button">
      <Setter Property="Background" Value="Transparent"/>
      <Setter Property="Foreground" Value="$($theme.colors.textMuted)"/>
      <Setter Property="BorderThickness" Value="0"/>
      <Setter Property="Padding" Value="5,1"/>
      <Setter Property="FontSize" Value="12"/>
      <Setter Property="FontFamily" Value="$($theme.metrics.fontFamily)"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border Background="Transparent" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter Property="Foreground" Value="$($theme.colors.textPrimary)"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Grid Margin="14">
    <!-- 01. 收起态桌面贴边小胶囊（移除 BitmapCache 保 ClearType 锐利） -->
    <Border x:Name="CapsuleBorder"
            Width="214"
            Height="40"
            Background="$($theme.colors.capsuleBg)"
            BorderBrush="$($theme.colors.capsuleBorder)"
            BorderThickness="1"
            CornerRadius="20"
            Padding="11,0,10,0"
            Cursor="Hand">
      <Border.Effect>
        <DropShadowEffect BlurRadius="22" ShadowDepth="6" Opacity="0.44" Color="#05080F"/>
      </Border.Effect>
      <DockPanel LastChildFill="True" VerticalAlignment="Center">
        <StackPanel Orientation="Horizontal" VerticalAlignment="Center" DockPanel.Dock="Left">
          <StackPanel x:Name="CapsuleDotsHost" Orientation="Horizontal" VerticalAlignment="Center" Margin="0,0,7,0"/>
          <Border Width="1" Height="15" Background="$($theme.colors.divider)" Margin="0,0,7,0"/>
        </StackPanel>
        <StackPanel Orientation="Horizontal" VerticalAlignment="Center" HorizontalAlignment="Right">
          <TextBlock x:Name="CapsuleA2ALabel" Text="A2A " Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="12" VerticalAlignment="Center"/>
          <TextBlock x:Name="CapsuleQuota" Text="0/30" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.monoFamily)" FontSize="12.5" FontWeight="SemiBold" VerticalAlignment="Center"/>
          <Grid x:Name="EvoDotBox" Width="11" Height="11" Margin="4,0,0,0" VerticalAlignment="Center" Visibility="Collapsed" ToolTip="有自进化记忆观测数据">
            <Ellipse x:Name="EvoHalo" Width="11" Height="11" Fill="$($theme.colors.evoDotGlow)"/>
            <Ellipse x:Name="EvoCore" Width="5" Height="5" Fill="$($theme.colors.evoDot)"/>
          </Grid>
          <TextBlock x:Name="CapsuleCaret" Text=" ▾" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" VerticalAlignment="Center" Margin="1,0,0,0"/>
        </StackPanel>
      </DockPanel>
    </Border>

    <!-- 02/03. 展开态双模悬浮面板（v3.1：99% 近实色暗黛墨 + 移除 BitmapCache 彻底去糊） -->
    <Border x:Name="PanelBorder"
            Visibility="Collapsed"
            Width="460"
            Background="$($theme.colors.panelBg)"
            BorderBrush="$($theme.colors.panelBorder)"
            BorderThickness="1"
            CornerRadius="$($theme.metrics.panelRadius)"
            ClipToBounds="True">
      <Border.Effect>
        <DropShadowEffect BlurRadius="32" ShadowDepth="10" Opacity="0.54" Color="#05080F"/>
      </Border.Effect>
      <StackPanel>
        <!-- 顶栏（可拖拽：守印 + 守护|进化双段切换 + 状态徽章 + 字号切换 + 收起/关闭） -->
        <Border x:Name="PanelHeader" Background="$($theme.colors.headerBg)" BorderBrush="$($theme.colors.divider)" BorderThickness="0,0,0,1" Padding="14,10" Cursor="SizeAll">
          <DockPanel LastChildFill="False">
            <StackPanel Orientation="Horizontal" DockPanel.Dock="Left" VerticalAlignment="Center">
              <Border x:Name="BrandSeal" Width="24" Height="24" CornerRadius="6" Background="#1AC49776" BorderBrush="#66C49776" BorderThickness="1" Margin="0,0,8,0">
                <TextBlock x:Name="BrandSealText" Text="守" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.serifFamily)" FontSize="13" FontWeight="SemiBold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
              </Border>
              <Border Background="$($theme.colors.tabTrackBg)" BorderBrush="$($theme.colors.tabTrackBorder)" BorderThickness="1" CornerRadius="8" Padding="2">
                <StackPanel Orientation="Horizontal">
                  <Button x:Name="TabGuard" Content="守护" Style="{StaticResource ModeTabBtn}"/>
                  <Button x:Name="TabEvo"   Content="进化" Style="{StaticResource ModeTabBtn}"/>
                </StackPanel>
              </Border>
            </StackPanel>
            <StackPanel Orientation="Horizontal" DockPanel.Dock="Right" VerticalAlignment="Center">
              <Border x:Name="HeaderBadge" Background="#213FA88E" BorderBrush="#4D3FA88E" BorderThickness="1" CornerRadius="10" Padding="8,2" Margin="0,0,6,0" VerticalAlignment="Center">
                <TextBlock x:Name="HeaderBadgeText" Text="• 5/5 在线" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5" FontWeight="SemiBold"/>
              </Border>
              <Button x:Name="BtnFontSize" Content="字M" Style="{StaticResource HudBtn}" Height="26" Padding="7,0" FontSize="11.5" Margin="0,0,5,0" ToolTip="点击循环切换字号（紧凑 S / 标准 M / 大 L / 超大 XL，自动保存）"/>
              <Button x:Name="BtnCollapse" Content="—" Style="{StaticResource HudBtn}" Width="26" Height="26" Padding="0" FontSize="12" Margin="0,0,5,0" ToolTip="收起为桌面胶囊"/>
              <Button x:Name="BtnCloseWin" Content="×" Style="{StaticResource StopBtn}" Width="26" Height="26" Padding="0" FontSize="13" ToolTip="关闭悬浮小条（不影响后台服务）"/>
            </StackPanel>
          </DockPanel>
        </Border>

        <!-- ============ 模式 A：服务守护视图 ============ -->
        <StackPanel x:Name="GuardView" Visibility="Visible">
          <ScrollViewer x:Name="RowsScroll" VerticalScrollBarVisibility="Auto" MaxHeight="520">
            <StackPanel x:Name="RowsHost" Margin="14,12,14,4"/>
          </ScrollViewer>

          <Border x:Name="FooterBar" BorderBrush="$($theme.colors.divider)" BorderThickness="0,1,0,0" Height="44" Padding="14,0">
            <DockPanel LastChildFill="False" VerticalAlignment="Center">
              <TextBlock x:Name="GuardFooterHint" Text="▸ 点击服务「日志」展开最近 20 行" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="12" VerticalAlignment="Center" DockPanel.Dock="Left"/>
              <TextBlock x:Name="FooterTime" Text="--:-- 巡检" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="12" VerticalAlignment="Center" DockPanel.Dock="Right"/>
            </DockPanel>
          </Border>

          <Border x:Name="LogDrawer" Visibility="Collapsed" Background="$($theme.colors.logBg)" BorderBrush="$($theme.colors.divider)" BorderThickness="0,1,0,0" CornerRadius="0,0,13,13" Height="272" Padding="14,10,14,10">
            <DockPanel LastChildFill="True">
              <DockPanel DockPanel.Dock="Top" LastChildFill="False" Margin="0,0,0,8">
                <TextBlock x:Name="LogTitle" Text="▾ 最近 20 行日志" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.fontFamily)" FontSize="12.5" FontWeight="SemiBold" DockPanel.Dock="Left" VerticalAlignment="Center"/>
                <StackPanel Orientation="Horizontal" DockPanel.Dock="Right" VerticalAlignment="Center">
                  <Button x:Name="BtnCopyLog" Content="复制" Style="{StaticResource GhostLinkBtn}" Margin="0,0,4,0"/>
                  <Button x:Name="BtnCloseLog" Content="收起" Style="{StaticResource GhostLinkBtn}"/>
                </StackPanel>
              </DockPanel>
              <ScrollViewer VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Auto">
                <TextBlock x:Name="LogText" FontFamily="$($theme.metrics.monoFamily)" FontSize="11.5" LineHeight="19" TextWrapping="NoWrap"/>
              </ScrollViewer>
            </DockPanel>
          </Border>
        </StackPanel>

        <!-- ============ 模式 B：自进化 SQLite 观测视图（v3.1：四席圆头像 + 高对比能力边界卡 + 防爆屏滚动 + 下钻抽屉） ============ -->
        <StackPanel x:Name="EvoView" Visibility="Collapsed">
          <ScrollViewer x:Name="EvoBodyScroll" VerticalScrollBarVisibility="Auto">
          <StackPanel Margin="14,10,14,10">
            <!-- 四席圆形头像切换药丸行 -->
            <WrapPanel x:Name="EvoAgentsHost" Margin="0,0,0,8"/>

            <!-- 角色名片＋能力边界＋控熵总分融合主卡 -->
            <Border Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.scoreCardBorder)" BorderThickness="1" CornerRadius="10" Padding="12,10" Margin="0,0,0,8">
              <StackPanel>
                <!-- 上段：左侧圆头像＋名/岗，右侧控熵总分与等级徽章 -->
                <DockPanel LastChildFill="True">
                  <StackPanel DockPanel.Dock="Right" HorizontalAlignment="Right" VerticalAlignment="Center" Margin="8,0,0,0">
                    <StackPanel Orientation="Horizontal" HorizontalAlignment="Right" VerticalAlignment="Bottom">
                      <TextBlock x:Name="EvoScoreVal" Text="--" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.monoFamily)" FontSize="26" FontWeight="Bold" VerticalAlignment="Bottom"/>
                      <TextBlock x:Name="EvoScoreUnit" Text=" /100" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="12.5" VerticalAlignment="Bottom" Margin="2,0,0,4"/>
                    </StackPanel>
                    <Border x:Name="EvoScoreBadge" Background="#3352D4B0" BorderBrush="#B352D4B0" BorderThickness="1" CornerRadius="9" Padding="7,1" HorizontalAlignment="Right" Margin="0,3,0,0" ToolTip="真实实战分：仅按真实任务提醒有用率与帮避开返工累计，建表与测试搜索不加分（实效·优 ≥80 ｜ 实效·良 50–79 ｜ 起步积累 1–49 ｜ 待实战验证 0）">
                      <TextBlock x:Name="EvoScoreBadgeText" Text="加载中" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5" FontWeight="SemiBold"/>
                    </Border>
                  </StackPanel>
                  <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                    <Grid x:Name="EvoProfileAvatarHost" Width="72" Height="72" Margin="0,0,12,0" VerticalAlignment="Center"/>
                    <StackPanel VerticalAlignment="Center">
                      <TextBlock x:Name="EvoProfileName" Text="--" Foreground="$($theme.colors.textPrimary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="16" FontWeight="SemiBold"/>
                      <TextBlock x:Name="EvoProfileRole" Text="--" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.fontFamily)" FontSize="12.5" Margin="0,2,0,0"/>
                      <TextBlock x:Name="EvoScoreSub" Text="只读聚合 · 0 Token" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5" Margin="0,2,0,0"/>
                    </StackPanel>
                  </StackPanel>
                </DockPanel>

                <!-- 分割线 + 角色能力短标签（中性蓝灰去金化） + 2px 暖金竖线边界说明 -->
                <Border Height="1" Background="$($theme.colors.divider)" Margin="0,8,0,8"/>
                <WrapPanel x:Name="EvoCapsHost" Margin="0,0,0,6"/>
                <Border BorderThickness="2,0,0,0" BorderBrush="$($theme.colors.boundaryBar)" Padding="9,2,0,2">
                  <TextBlock x:Name="EvoProfileBoundary" Text="加载中…" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="12.5" TextWrapping="Wrap" LineHeight="19"/>
                </Border>
              </StackPanel>
            </Border>

            <!-- 真实提醒战绩三列主条（唯一计分来源：真实提醒 / 确认有用 / 帮避开返工） -->
            <Border x:Name="KpiCardReminder" Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.scoreCardBorder)" BorderThickness="1" CornerRadius="10" Padding="11,8" Margin="0,0,0,8" Cursor="Hand" ToolTip="点击展开真实提醒战绩与反馈记录（测试提醒不计分）">
              <StackPanel>
                <DockPanel LastChildFill="False" Margin="0,0,0,5">
                  <TextBlock x:Name="RemBarTitle" Text="真实提醒战绩（仅此计分）" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5" FontWeight="SemiBold" DockPanel.Dock="Left"/>
                  <TextBlock x:Name="RemBarSub" Text="待实战验证" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" DockPanel.Dock="Right"/>
                </DockPanel>
                <Grid>
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width="*"/>
                    <ColumnDefinition Width="8"/>
                    <ColumnDefinition Width="*"/>
                    <ColumnDefinition Width="8"/>
                    <ColumnDefinition Width="*"/>
                  </Grid.ColumnDefinitions>
                  <StackPanel Grid.Column="0">
                    <TextBlock x:Name="RemDeliveredLbl" Text="真实提醒次数" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5"/>
                    <TextBlock x:Name="RemDeliveredVal" Text="0" Foreground="$($theme.colors.textPrimary)" FontFamily="$($theme.metrics.monoFamily)" FontSize="18" FontWeight="Bold"/>
                  </StackPanel>
                  <StackPanel Grid.Column="2">
                    <TextBlock x:Name="RemUsefulLbl" Text="确认有用次数" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5"/>
                    <TextBlock x:Name="RemUsefulVal" Text="0" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.monoFamily)" FontSize="18" FontWeight="Bold"/>
                  </StackPanel>
                  <StackPanel Grid.Column="4">
                    <TextBlock x:Name="RemReworkLbl" Text="帮避开返工次数" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5"/>
                    <TextBlock x:Name="RemReworkVal" Text="0" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.monoFamily)" FontSize="18" FontWeight="Bold"/>
                  </StackPanel>
                </Grid>
              </StackPanel>
            </Border>

            <!-- 2×2 紧凑指标卡 -->
            <Grid Margin="0,0,0,8">
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="8"/>
                <ColumnDefinition Width="*"/>
              </Grid.ColumnDefinitions>
              <Grid.RowDefinitions>
                <RowDefinition x:Name="KpiRow0" Height="80"/>
                <RowDefinition Height="8"/>
                <RowDefinition x:Name="KpiRow2" Height="80"/>
              </Grid.RowDefinitions>

              <!-- 卡 1：Schema 规范度 -->
              <Border x:Name="KpiCardSchema" Grid.Row="0" Grid.Column="0" Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,6" Cursor="Hand" ToolTip="点击展开 Schema 字段与置信度抽屉">
                <StackPanel VerticalAlignment="Center">
                  <TextBlock x:Name="KpiSchemaLbl" Text="Schema 规范度" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5"/>
                  <TextBlock x:Name="KpiSchemaVal" Text="--%" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.monoFamily)" FontSize="18" FontWeight="Bold" Margin="0,1,0,1"/>
                  <TextBlock x:Name="KpiSchemaSub" Text="-- 字段 · -- 废弃" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" TextTrimming="CharacterEllipsis"/>
                </StackPanel>
              </Border>

              <!-- 卡 2：搜索策略多样性 -->
              <Border Grid.Row="0" Grid.Column="2" Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,6">
                <StackPanel VerticalAlignment="Center">
                  <TextBlock x:Name="KpiStratLbl" Text="搜索策略多样性" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5"/>
                  <TextBlock x:Name="KpiStratVal" Text="-- bit" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.monoFamily)" FontSize="18" FontWeight="Bold" Margin="0,1,0,1"/>
                  <TextBlock x:Name="KpiStratSub" Text="FTS / 短词 / SQL / Dify" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" TextTrimming="CharacterEllipsis"/>
                </StackPanel>
              </Border>

              <!-- 卡 3：因果链 · 证伪比 -->
              <Border x:Name="KpiCardCausal" Grid.Row="2" Grid.Column="0" Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,6" Cursor="Hand" ToolTip="点击展开因果链（证伪/验证）抽屉">
                <StackPanel VerticalAlignment="Center">
                  <TextBlock x:Name="KpiCausalLbl" Text="因果链 · 证伪比" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5"/>
                  <StackPanel Orientation="Horizontal" Margin="0,1,0,1">
                    <TextBlock x:Name="KpiCausalRej" Text="0" Foreground="$($theme.colors.lightYellow)" FontFamily="$($theme.metrics.monoFamily)" FontSize="18" FontWeight="Bold"/>
                    <TextBlock x:Name="KpiCausalTot" Text=" / 0" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="15" VerticalAlignment="Bottom" Margin="1,0,0,1"/>
                  </StackPanel>
                  <TextBlock x:Name="KpiCausalSub" Text="-- 证伪" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" TextTrimming="CharacterEllipsis"/>
                </StackPanel>
              </Border>

              <!-- 卡 4：活档对账状态 -->
              <Border Grid.Row="2" Grid.Column="2" Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,6">
                <StackPanel VerticalAlignment="Center">
                  <TextBlock x:Name="KpiDocsLbl" Text="活档对账状态" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5"/>
                  <TextBlock x:Name="KpiDocsVal" Text="-- / --" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.monoFamily)" FontSize="18" FontWeight="Bold" Margin="0,1,0,1"/>
                  <TextBlock x:Name="KpiDocsSub" Text="等待对账" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" TextTrimming="CharacterEllipsis"/>
                </StackPanel>
              </Border>
            </Grid>

            <!-- Schema 层级占比细条卡 -->
            <Border Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,8">
              <StackPanel>
                <DockPanel LastChildFill="False" Margin="0,0,0,6">
                  <TextBlock x:Name="TierTitle" Text="Schema 层级占比（共 -- 字段）" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5" DockPanel.Dock="Left"/>
                  <TextBlock x:Name="TierRight" Text="映射 -- 条" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" DockPanel.Dock="Right"/>
                </DockPanel>
                <Border CornerRadius="2.5" ClipToBounds="True" Height="5" Background="#14F4EFE4" Margin="0,0,0,6">
                  <Grid x:Name="TierBarGrid">
                    <Grid.ColumnDefinitions>
                      <ColumnDefinition x:Name="TierCol1" Width="67*"/>
                      <ColumnDefinition x:Name="TierCol2" Width="30*"/>
                      <ColumnDefinition x:Name="TierCol3" Width="3*"/>
                    </Grid.ColumnDefinitions>
                    <Border Grid.Column="0" Background="$($theme.colors.tierL1Bar)"/>
                    <Border Grid.Column="1" Background="$($theme.colors.tierL2Bar)" Margin="1,0,0,0"/>
                    <Border Grid.Column="2" Background="$($theme.colors.tierL3Bar)" Margin="1,0,0,0"/>
                  </Grid>
                </Border>
                <StackPanel Orientation="Horizontal">
                  <Ellipse Width="6" Height="6" Fill="$($theme.colors.tierL1Bar)" Margin="0,0,5,0" VerticalAlignment="Center"/>
                  <TextBlock x:Name="LegL1" Text="L1 锁死 --" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" Margin="0,0,14,0"/>
                  <Ellipse Width="6" Height="6" Fill="$($theme.colors.tierL2Bar)" Margin="0,0,5,0" VerticalAlignment="Center"/>
                  <TextBlock x:Name="LegL2" Text="L2 自治 --" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" Margin="0,0,14,0"/>
                  <Ellipse Width="6" Height="6" Fill="$($theme.colors.tierL3Bar)" Margin="0,0,5,0" VerticalAlignment="Center"/>
                  <TextBlock x:Name="LegL3" Text="L3 实验 --" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11"/>
                </StackPanel>
              </StackPanel>
            </Border>
          </StackPanel>
          </ScrollViewer>

          <!-- 进化视图常态底栏（整条为无框 Button，支持点击与 UIA InvokePattern 展开下钻抽屉） -->
          <Border x:Name="EvoFooterBar" BorderBrush="$($theme.colors.divider)" BorderThickness="0,1,0,0" Height="44" Background="Transparent">
            <Button x:Name="BtnOpenEvoDrawer" Cursor="Hand" Background="Transparent" BorderThickness="0" Padding="14,0" HorizontalContentAlignment="Stretch" VerticalContentAlignment="Center" ToolTip="展开下钻抽屉（Schema 置信度 / 因果链）">
              <Button.Template>
                <ControlTemplate TargetType="Button">
                  <Border x:Name="bd" Background="Transparent" Padding="{TemplateBinding Padding}">
                    <ContentPresenter HorizontalAlignment="Stretch" VerticalAlignment="Center"/>
                  </Border>
                  <ControlTemplate.Triggers>
                    <Trigger Property="IsMouseOver" Value="True">
                      <Setter TargetName="bd" Property="Background" Value="#0AF8F5EE"/>
                    </Trigger>
                  </ControlTemplate.Triggers>
                </ControlTemplate>
              </Button.Template>
              <DockPanel LastChildFill="False" VerticalAlignment="Center">
                <TextBlock x:Name="EvoFooterHint" Text="▸ 展开下钻抽屉：提醒战绩 / Schema 字段 / 因果链" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="12" VerticalAlignment="Center" DockPanel.Dock="Left"/>
                <TextBlock x:Name="EvoFooterTime" Text="--:-- 同步" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="12" VerticalAlignment="Center" DockPanel.Dock="Right"/>
              </DockPanel>
            </Button>
          </Border>

          <!-- 进化视图深墨下钻抽屉 -->
          <Border x:Name="EvoDrawer" Visibility="Collapsed" Background="$($theme.colors.logBg)" BorderBrush="$($theme.colors.divider)" BorderThickness="0,1,0,0" CornerRadius="0,0,13,13" Height="272" Padding="14,10,14,10">
            <DockPanel LastChildFill="True">
              <DockPanel DockPanel.Dock="Top" LastChildFill="False" Margin="0,0,0,8">
                <StackPanel Orientation="Horizontal" DockPanel.Dock="Left">
                  <Button x:Name="EvoTabReminder" Content="提醒战绩" Style="{StaticResource DrawerTabBtn}" Margin="0,0,12,0"/>
                  <Button x:Name="EvoTabSchema" Content="Schema 字段" Style="{StaticResource DrawerTabBtn}" Margin="0,0,12,0"/>
                  <Button x:Name="EvoTabCausal" Content="因果链" Style="{StaticResource DrawerTabBtn}"/>
                </StackPanel>
                <Button x:Name="BtnCloseEvoDrawer" Content="收起" Style="{StaticResource GhostLinkBtn}" DockPanel.Dock="Right" VerticalAlignment="Top"/>
              </DockPanel>

              <ScrollViewer x:Name="EvoReminderPane" Visibility="Collapsed" VerticalScrollBarVisibility="Auto">
                <StackPanel x:Name="EvoReminderList" Margin="0,0,8,0"/>
              </ScrollViewer>

              <DockPanel x:Name="EvoSchemaPane" Visibility="Visible" LastChildFill="True">
                <Grid DockPanel.Dock="Top" Margin="0,0,10,5">
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition x:Name="SchemaHdrCol0" Width="204"/>
                    <ColumnDefinition x:Name="SchemaHdrCol1" Width="88"/>
                    <ColumnDefinition Width="*"/>
                  </Grid.ColumnDefinitions>
                  <TextBlock x:Name="SchemaHdrName" Grid.Column="0" Text="字段名" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11"/>
                  <TextBlock x:Name="SchemaHdrTier" Grid.Column="1" Text="层级 · 来源" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11"/>
                  <TextBlock x:Name="SchemaHdrConf" Grid.Column="2" Text="置信度" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" HorizontalAlignment="Right"/>
                </Grid>
                <TextBlock x:Name="SchemaLegend" DockPanel.Dock="Bottom" Text="高 ≥80% 玉绿 · 中 50–79% 琥珀 · 低 &lt;50% 朱砂（公式实算）" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5" Margin="0,2,0,0"/>
                <ScrollViewer VerticalScrollBarVisibility="Auto" Margin="0,0,0,6">
                  <StackPanel x:Name="EvoSchemaList" Margin="0,0,8,0"/>
                </ScrollViewer>
              </DockPanel>

              <ScrollViewer x:Name="EvoCausalPane" Visibility="Collapsed" VerticalScrollBarVisibility="Auto">
                <StackPanel x:Name="EvoCausalList" Margin="0,0,8,0"/>
              </ScrollViewer>
            </DockPanel>
          </Border>
        </StackPanel>
      </StackPanel>
    </Border>
  </Grid>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader ([xml]$xaml)
$win = [Windows.Markup.XamlReader]::Load($reader)

# 顶层与守护视图控件
$CapsuleBorder   = $win.FindName("CapsuleBorder")
$CapsuleDotsHost = $win.FindName("CapsuleDotsHost")
$CapsuleA2ALabel = $win.FindName("CapsuleA2ALabel")
$CapsuleQuota    = $win.FindName("CapsuleQuota")
$CapsuleCaret    = $win.FindName("CapsuleCaret")
$EvoDotBox       = $win.FindName("EvoDotBox")
$EvoHalo         = $win.FindName("EvoHalo")
$PanelBorder     = $win.FindName("PanelBorder")
$PanelHeader     = $win.FindName("PanelHeader")
$BrandSeal       = $win.FindName("BrandSeal")
$BrandSealText   = $win.FindName("BrandSealText")
$HeaderBadge     = $win.FindName("HeaderBadge")
$HeaderBadgeText = $win.FindName("HeaderBadgeText")
$TabGuard        = $win.FindName("TabGuard")
$TabEvo          = $win.FindName("TabEvo")
$BtnFontSize     = $win.FindName("BtnFontSize")
$BtnCollapse     = $win.FindName("BtnCollapse")
$BtnCloseWin     = $win.FindName("BtnCloseWin")
$GuardView       = $win.FindName("GuardView")
$EvoView         = $win.FindName("EvoView")
$RowsScroll      = $win.FindName("RowsScroll")
$RowsHost        = $win.FindName("RowsHost")
$FooterBar       = $win.FindName("FooterBar")
$GuardFooterHint = $win.FindName("GuardFooterHint")
$FooterTime      = $win.FindName("FooterTime")
$LogDrawer       = $win.FindName("LogDrawer")
$LogTitle        = $win.FindName("LogTitle")
$LogText         = $win.FindName("LogText")
$BtnCopyLog      = $win.FindName("BtnCopyLog")
$BtnCloseLog     = $win.FindName("BtnCloseLog")

# 进化视图控件
$EvoBodyScroll        = $win.FindName("EvoBodyScroll")
$EvoAgentsHost        = $win.FindName("EvoAgentsHost")
$EvoProfileAvatarHost = $win.FindName("EvoProfileAvatarHost")
$EvoProfileName       = $win.FindName("EvoProfileName")
$EvoProfileRole       = $win.FindName("EvoProfileRole")
$EvoCapsHost          = $win.FindName("EvoCapsHost")
$EvoProfileBoundary   = $win.FindName("EvoProfileBoundary")
$EvoScoreVal          = $win.FindName("EvoScoreVal")
$EvoScoreUnit         = $win.FindName("EvoScoreUnit")
$EvoScoreBadge        = $win.FindName("EvoScoreBadge")
$EvoScoreBadgeText    = $win.FindName("EvoScoreBadgeText")
$EvoScoreSub          = $win.FindName("EvoScoreSub")
$KpiCardReminder      = $win.FindName("KpiCardReminder")
$RemBarTitle          = $win.FindName("RemBarTitle")
$RemBarSub            = $win.FindName("RemBarSub")
$RemDeliveredLbl      = $win.FindName("RemDeliveredLbl")
$RemDeliveredVal      = $win.FindName("RemDeliveredVal")
$RemUsefulLbl         = $win.FindName("RemUsefulLbl")
$RemUsefulVal         = $win.FindName("RemUsefulVal")
$RemReworkLbl         = $win.FindName("RemReworkLbl")
$RemReworkVal         = $win.FindName("RemReworkVal")
$KpiRow0              = $win.FindName("KpiRow0")
$KpiRow2              = $win.FindName("KpiRow2")
$KpiCardSchema        = $win.FindName("KpiCardSchema")
$KpiCardCausal        = $win.FindName("KpiCardCausal")
$KpiSchemaLbl         = $win.FindName("KpiSchemaLbl")
$KpiSchemaVal         = $win.FindName("KpiSchemaVal")
$KpiSchemaSub         = $win.FindName("KpiSchemaSub")
$KpiStratLbl          = $win.FindName("KpiStratLbl")
$KpiStratVal          = $win.FindName("KpiStratVal")
$KpiStratSub          = $win.FindName("KpiStratSub")
$KpiCausalLbl         = $win.FindName("KpiCausalLbl")
$KpiCausalRej         = $win.FindName("KpiCausalRej")
$KpiCausalTot         = $win.FindName("KpiCausalTot")
$KpiCausalSub         = $win.FindName("KpiCausalSub")
$KpiDocsLbl           = $win.FindName("KpiDocsLbl")
$KpiDocsVal           = $win.FindName("KpiDocsVal")
$KpiDocsSub           = $win.FindName("KpiDocsSub")
$TierTitle            = $win.FindName("TierTitle")
$TierRight            = $win.FindName("TierRight")
$TierCol1             = $win.FindName("TierCol1")
$TierCol2             = $win.FindName("TierCol2")
$TierCol3             = $win.FindName("TierCol3")
$LegL1                = $win.FindName("LegL1")
$LegL2                = $win.FindName("LegL2")
$LegL3                = $win.FindName("LegL3")
$EvoFooterBar         = $win.FindName("EvoFooterBar")
$BtnOpenEvoDrawer     = $win.FindName("BtnOpenEvoDrawer")
$EvoFooterHint        = $win.FindName("EvoFooterHint")
$EvoFooterTime        = $win.FindName("EvoFooterTime")
$EvoDrawer            = $win.FindName("EvoDrawer")
$EvoTabReminder       = $win.FindName("EvoTabReminder")
$EvoTabSchema         = $win.FindName("EvoTabSchema")
$EvoTabCausal         = $win.FindName("EvoTabCausal")
$BtnCloseEvoDrawer    = $win.FindName("BtnCloseEvoDrawer")
$EvoReminderPane      = $win.FindName("EvoReminderPane")
$EvoReminderList      = $win.FindName("EvoReminderList")
$EvoSchemaPane        = $win.FindName("EvoSchemaPane")
$SchemaHdrCol0        = $win.FindName("SchemaHdrCol0")
$SchemaHdrCol1        = $win.FindName("SchemaHdrCol1")
$SchemaHdrName        = $win.FindName("SchemaHdrName")
$SchemaHdrTier        = $win.FindName("SchemaHdrTier")
$SchemaHdrConf        = $win.FindName("SchemaHdrConf")
$SchemaLegend         = $win.FindName("SchemaLegend")
$EvoSchemaList        = $win.FindName("EvoSchemaList")
$EvoCausalPane        = $win.FindName("EvoCausalPane")
$EvoCausalList        = $win.FindName("EvoCausalList")

# Shift-left UI Automation 标识绑定（契约见 docs/svc-ui-automation-ids.md）
function Set-Aid($el, [string]$aid) {
  if ($null -ne $el -and $aid) {
    [System.Windows.Automation.AutomationProperties]::SetAutomationId($el, $aid)
  }
}
Set-Aid $win                "FsjHud.Window"
Set-Aid $CapsuleQuota       "FsjHud.Capsule.Quota"
Set-Aid $TabGuard           "FsjHud.Header.TabGuard"
Set-Aid $TabEvo             "FsjHud.Header.TabEvo"
Set-Aid $HeaderBadgeText    "FsjHud.Header.Badge"
Set-Aid $BtnFontSize        "FsjHud.Header.BtnFontSize"
Set-Aid $BtnCollapse        "FsjHud.Header.BtnCollapse"
Set-Aid $BtnCloseWin        "FsjHud.Header.BtnClose"
Set-Aid $FooterTime         "FsjHud.Guard.FooterTime"
Set-Aid $LogTitle           "FsjHud.Guard.LogTitle"
Set-Aid $LogText            "FsjHud.Guard.LogText"
Set-Aid $BtnCopyLog         "FsjHud.Guard.BtnCopyLog"
Set-Aid $BtnCloseLog        "FsjHud.Guard.BtnCloseLog"
Set-Aid $EvoProfileName     "FsjHud.Evo.Profile.Name"
Set-Aid $EvoProfileRole     "FsjHud.Evo.Profile.Role"
Set-Aid $EvoProfileBoundary "FsjHud.Evo.Profile.Boundary"
Set-Aid $EvoScoreVal        "FsjHud.Evo.ScoreVal"
Set-Aid $EvoScoreBadgeText  "FsjHud.Evo.ScoreBadge"
Set-Aid $EvoScoreSub        "FsjHud.Evo.ScoreSub"
Set-Aid $RemDeliveredVal    "FsjHud.Evo.Reminder.Delivered"
Set-Aid $RemUsefulVal       "FsjHud.Evo.Reminder.Useful"
Set-Aid $RemReworkVal       "FsjHud.Evo.Reminder.ReworkAvoided"
Set-Aid $RemBarSub          "FsjHud.Evo.Reminder.Sub"
Set-Aid $KpiSchemaVal       "FsjHud.Evo.Kpi.SchemaVal"
Set-Aid $KpiSchemaSub       "FsjHud.Evo.Kpi.SchemaSub"
Set-Aid $KpiStratVal        "FsjHud.Evo.Kpi.StrategyVal"
Set-Aid $KpiStratSub        "FsjHud.Evo.Kpi.StrategySub"
Set-Aid $KpiCausalRej       "FsjHud.Evo.Kpi.CausalRej"
Set-Aid $KpiCausalTot       "FsjHud.Evo.Kpi.CausalTot"
Set-Aid $KpiCausalSub       "FsjHud.Evo.Kpi.CausalSub"
Set-Aid $KpiDocsVal         "FsjHud.Evo.Kpi.DocsVal"
Set-Aid $KpiDocsSub         "FsjHud.Evo.Kpi.DocsSub"
Set-Aid $TierTitle          "FsjHud.Evo.TierTitle"
Set-Aid $TierRight          "FsjHud.Evo.TierRight"
Set-Aid $EvoFooterTime      "FsjHud.Evo.FooterTime"
Set-Aid $BtnOpenEvoDrawer   "FsjHud.Evo.BtnOpenDrawer"
Set-Aid $EvoTabReminder     "FsjHud.Evo.Drawer.TabReminder"
Set-Aid $EvoTabSchema       "FsjHud.Evo.Drawer.TabSchema"
Set-Aid $EvoTabCausal       "FsjHud.Evo.Drawer.TabCausal"
Set-Aid $BtnCloseEvoDrawer  "FsjHud.Evo.Drawer.BtnClose"

# 右键菜单（含四档字号直选）
$ctx = New-Object System.Windows.Controls.ContextMenu
$miExpand   = New-Object System.Windows.Controls.MenuItem; $miExpand.Header   = "展开 / 收起面板"
$miSwitch   = New-Object System.Windows.Controls.MenuItem; $miSwitch.Header   = "切换 守护 / 进化 视图"
$miFontMenu = New-Object System.Windows.Controls.MenuItem; $miFontMenu.Header = "字号大小"
$script:fontMenuItems = @{}
foreach ($fk in $script:fontOrder) {
  $fp = $script:fontPresets[$fk]
  $m = New-Object System.Windows.Controls.MenuItem
  $m.Header = if ($fk -eq "M") { "$($fp.label)（默认）" } else { $fp.label }
  $m.IsCheckable = $true
  $m.Tag = $fk
  $m.Add_Click({ param($s, $e); Apply-FontScale ([string]$s.Tag) $true })
  $script:fontMenuItems[$fk] = $m
  [void]$miFontMenu.Items.Add($m)
}
$miRefresh  = New-Object System.Windows.Controls.MenuItem; $miRefresh.Header  = "立即巡检刷新"
$miExit     = New-Object System.Windows.Controls.MenuItem; $miExit.Header     = "退出 FSJ 守护悬浮条"
[void]$ctx.Items.Add($miExpand)
[void]$ctx.Items.Add($miSwitch)
[void]$ctx.Items.Add($miFontMenu)
[void]$ctx.Items.Add($miRefresh)
[void]$ctx.Items.Add($miExit)
$CapsuleBorder.ContextMenu = $ctx
$PanelHeader.ContextMenu = $ctx

$CapsuleBorder.Add_MouseEnter({
  $CapsuleBorder.Background = Brush $theme.colors.capsuleHoverBg
  $CapsuleBorder.BorderBrush = Brush $theme.colors.capsuleHoverBorder
})
$CapsuleBorder.Add_MouseLeave({
  $CapsuleBorder.Background = Brush $theme.colors.capsuleBg
  $CapsuleBorder.BorderBrush = Brush $theme.colors.capsuleBorder
})

$edgeGap = [int]$theme.metrics.edgeGap
$wa = [System.Windows.SystemParameters]::WorkArea
$win.Left = $wa.Right - ($script:fontPresets[$script:fontSizeKey].capW + 28 + $edgeGap)
$win.Top  = $wa.Top + $edgeGap

$http = New-Object System.Net.Http.HttpClient
$http.Timeout = [TimeSpan]::FromSeconds(4)

function Invoke-ApiJsonSync([string]$method, [string]$path, $bodyObj = $null) {
  try {
    if ($method -eq "GET") {
      $resp = $http.GetStringAsync("$ApiUrl$path").GetAwaiter().GetResult()
      return ($resp | ConvertFrom-Json)
    } else {
      $json = ($bodyObj | ConvertTo-Json -Compress)
      $content = New-Object System.Net.Http.StringContent($json, [System.Text.Encoding]::UTF8, "application/json")
      $resp = $http.PostAsync("$ApiUrl$path", $content).GetAwaiter().GetResult()
      $txt = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      return ($txt | ConvertFrom-Json)
    }
  } catch { return $null }
}

$script:asyncJobs = New-Object System.Collections.ArrayList
$script:statusInFlight = $false
$script:evoInFlight = $false

function Start-AsyncGet([string]$path, [scriptblock]$onDone, $state = $null) {
  try {
    $task = $http.GetStringAsync("$ApiUrl$path")
    [void]$script:asyncJobs.Add(@{ Kind = "GET"; Task = $task; OnDone = $onDone; State = $state })
  } catch { if ($onDone) { & $onDone $null $state } }
}
function Start-AsyncPost([string]$path, $bodyObj, [scriptblock]$onDone) {
  try {
    $json = ($bodyObj | ConvertTo-Json -Compress)
    $content = New-Object System.Net.Http.StringContent($json, [System.Text.Encoding]::UTF8, "application/json")
    $task = $http.PostAsync("$ApiUrl$path", $content)
    [void]$script:asyncJobs.Add(@{ Kind = "POST"; Task = $task; OnDone = $onDone })
  } catch { if ($onDone) { & $onDone $null } }
}

$script:lastData = $null
$script:lastRenderKey = ""
$script:capsuleDotsKey = ""
$script:openLogId = $null
$script:rawLogCache = ""
$script:evoAgents = @()
$script:evoAgentsKey = ""
$script:lastEvoData = $null
$script:evoDrawerTab = "schema"   # "schema" | "causal"

function Snap-ToEdge([bool]$magneticEdge = $false, [bool]$animate = $true) {
  [FsjSmoothDrag]::SnapToEdge($win, $edgeGap, $magneticEdge, ($animate -and -not $isCapture))
}

function Update-ScrollBounds {
  $p = Get-CurPreset
  $headerEst = 52
  $footerEst = [double]$p.footH
  $evoDrawerOpen = ($EvoDrawer.Visibility -eq "Visible")
  $logDrawerOpen = ($LogDrawer.Visibility -eq "Visible")
  $evoReserve = 36 + $headerEst + $(if ($evoDrawerOpen) { [double]$p.drawerH } else { $footerEst })
  $guardReserve = 36 + $headerEst + $(if ($logDrawerOpen) { [double]$p.drawerH } else { $footerEst })
  $EvoBodyScroll.MaxHeight = [Math]::Max(240, [Math]::Floor($wa.Height - $evoReserve))
  $RowsScroll.MaxHeight    = [Math]::Max(220, [Math]::Floor($wa.Height - $guardReserve))
}

function Apply-FontScale([string]$sizeKey, [bool]$persist = $false) {
  if (-not $script:fontPresets.ContainsKey($sizeKey)) { $sizeKey = "M" }
  $script:fontSizeKey = $sizeKey
  $p = $script:fontPresets[$sizeKey]

  # 胶囊与主面板尺寸联动（严格对齐 061 v3.1 targetPx）
  $CapsuleBorder.Width = [double]$p.capW
  $CapsuleBorder.Height = [double]$p.capH
  $CapsuleBorder.CornerRadius = New-Object System.Windows.CornerRadius([double]$p.capH / 2.0)
  $CapsuleA2ALabel.FontSize = Tp "badge" 10.5
  $CapsuleQuota.FontSize = Tp "secondary" 11.5
  $CapsuleCaret.FontSize = Tp "badge" 10.0

  $PanelBorder.Width = [double]$p.panelW
  $BrandSeal.Width = [Math]::Round(22 * [double]$p.scale)
  $BrandSeal.Height = [Math]::Round(22 * [double]$p.scale)
  $BrandSealText.FontSize = Tp "body" 12.0

  $TabGuard.Height = [double]$p.tabH; $TabGuard.FontSize = Tp "body" 12.0
  $TabEvo.Height   = [double]$p.tabH; $TabEvo.FontSize   = Tp "body" 12.0
  $HeaderBadgeText.FontSize = Tp "badge" 10.5

  $BtnFontSize.Content = [string]$p.short
  $BtnFontSize.Height = [double]$p.btnH - 2
  $BtnFontSize.FontSize = Tp "badge" 10.5
  $BtnCollapse.Width = [double]$p.btnH - 2; $BtnCollapse.Height = [double]$p.btnH - 2; $BtnCollapse.FontSize = Tp "body" 11.5
  $BtnCloseWin.Width = [double]$p.btnH - 2; $BtnCloseWin.Height = [double]$p.btnH - 2; $BtnCloseWin.FontSize = Tp "body" 12.5

  # 守护页底栏与日志抽屉
  $FooterBar.Height = [double]$p.footH
  $GuardFooterHint.FontSize = Tp "secondary" 11.5
  $FooterTime.FontSize = Tp "secondary" 11.5
  $LogDrawer.Height = [double]$p.drawerH
  $LogTitle.FontSize = Tp "secondary" 11.5
  $BtnCopyLog.FontSize = Tp "badge" 10.5
  $BtnCloseLog.FontSize = Tp "badge" 10.5
  $logSz = Tp "log" 11.0
  $LogText.FontSize = $logSz
  $LogText.LineHeight = [Math]::Round($logSz * 1.6, 1)

  # 进化页角色头卡与指标卡
  $EvoProfileAvatarHost.Width = [double]$p.avatarLg + 4
  $EvoProfileAvatarHost.Height = [double]$p.avatarLg + 4
  $EvoProfileName.FontSize = Tp "name" 14.0
  $EvoProfileRole.FontSize = Tp "secondary" 11.5
  $EvoScoreSub.FontSize = Tp "badge" 10.5
  $secSz = Tp "secondary" 11.5
  $EvoProfileBoundary.FontSize = $secSz
  $EvoProfileBoundary.LineHeight = [Math]::Round($secSz * 1.52, 1)
  $EvoScoreVal.FontSize = Tp "score" 23.0
  $EvoScoreUnit.FontSize = Tp "secondary" 11.5
  $EvoScoreBadgeText.FontSize = Tp "badge" 10.5

  $RemBarTitle.FontSize = Tp "secondary" 11.5
  $RemBarSub.FontSize = Tp "badge" 10.5
  foreach ($rl in @($RemDeliveredLbl, $RemUsefulLbl, $RemReworkLbl)) { $rl.FontSize = Tp "badge" 10.5 }
  foreach ($rv in @($RemDeliveredVal, $RemUsefulVal, $RemReworkVal)) { $rv.FontSize = Tp "kpiValue" 17.0 }

  $KpiRow0.Height = New-Object System.Windows.GridLength([double]$p.kpiH)
  $KpiRow2.Height = New-Object System.Windows.GridLength([double]$p.kpiH)
  foreach ($lbl in @($KpiSchemaLbl, $KpiStratLbl, $KpiCausalLbl, $KpiDocsLbl)) { $lbl.FontSize = Tp "secondary" 11.5 }
  foreach ($val in @($KpiSchemaVal, $KpiStratVal, $KpiCausalRej, $KpiDocsVal)) { $val.FontSize = Tp "kpiValue" 17.0 }
  $KpiCausalTot.FontSize = [Math]::Round((Tp "kpiValue" 17.0) * 0.82, 1)
  foreach ($sub in @($KpiSchemaSub, $KpiStratSub, $KpiCausalSub, $KpiDocsSub)) { $sub.FontSize = Tp "badge" 10.5 }

  $TierTitle.FontSize = Tp "secondary" 11.5
  $TierRight.FontSize = Tp "badge" 10.5
  foreach ($lg in @($LegL1, $LegL2, $LegL3)) { $lg.FontSize = Tp "badge" 10.5 }

  $EvoFooterBar.Height = [double]$p.footH
  $EvoFooterHint.FontSize = Tp "secondary" 11.5
  $EvoFooterTime.FontSize = Tp "secondary" 11.5
  $EvoDrawer.Height = [double]$p.drawerH
  $EvoTabReminder.FontSize = Tp "body" 12.0
  $EvoTabSchema.FontSize = Tp "body" 12.0
  $EvoTabCausal.FontSize = Tp "body" 12.0
  $BtnCloseEvoDrawer.FontSize = Tp "badge" 10.5
  $SchemaHdrCol0.Width = New-Object System.Windows.GridLength([double]$p.schemaC0)
  $SchemaHdrCol1.Width = New-Object System.Windows.GridLength([double]$p.schemaC1)
  $SchemaHdrName.FontSize = Tp "badge" 10.5
  $SchemaHdrTier.FontSize = Tp "badge" 10.5
  $SchemaHdrConf.FontSize = Tp "badge" 10.5
  $SchemaLegend.FontSize = Tp "badge" 10.0

  Update-ScrollBounds

  foreach ($fk in $script:fontOrder) {
    if ($script:fontMenuItems.ContainsKey($fk)) {
      $script:fontMenuItems[$fk].IsChecked = ($fk -eq $sizeKey)
    }
  }

  if ($persist) { Save-HudPrefs }
  # 刷新动态内容区使其立即可见新字号与行高
  if ($script:lastData) { $script:lastRenderKey = ""; Render-Rows $script:lastData }
  if ($script:evoAgents -and $script:evoAgents.Count -gt 0) { Render-EvoAgents }
  if ($script:lastEvoData) { Render-EvoOverview $script:lastEvoData }
  Snap-ToEdge $false $false
}

function Update-HeaderBadge {
  if ($script:activeMode -eq "evo") {
    $HeaderBadge.Background = Brush "#213FA88E"
    $HeaderBadge.BorderBrush = Brush "#4D3FA88E"
    $HeaderBadgeText.Foreground = Brush $theme.colors.lightGreen
    $cnt = if ($script:evoAgents) { $script:evoAgents.Count } else { 0 }
    $HeaderBadgeText.Text = if ($cnt -gt 0) { "• $cnt 席观测" } else { "• M2 运行中" }
    return
  }
  $data = $script:lastData
  if (-not $data) { return }
  $reqTotal = if ($null -ne $data.summary.required_total) { [int]$data.summary.required_total } else { [int]$data.summary.total }
  $reqOk    = if ($null -ne $data.summary.required_healthy) { [int]$data.summary.required_healthy } else { [int]$data.summary.healthy }
  if ($data.summary.down -eq 0 -and $data.summary.warning -eq 0) {
    $HeaderBadge.Background = Brush "#213FA88E"
    $HeaderBadge.BorderBrush = Brush "#4D3FA88E"
    $HeaderBadgeText.Foreground = Brush $theme.colors.lightGreen
    $HeaderBadgeText.Text = "• $reqOk/$reqTotal 在线"
  } else {
    $parts = @()
    if ($data.summary.warning -gt 0) { $parts += "$($data.summary.warning) 熔断" }
    if ($data.summary.down -gt 0)    { $parts += "$($data.summary.down) 离线" }
    $isRed = ($data.summary.down -gt 0)
    $HeaderBadge.Background = if ($isRed) { Brush "#29CF5B4E" } else { Brush "#26D99B43" }
    $HeaderBadge.BorderBrush = if ($isRed) { Brush "#66CF5B4E" } else { Brush "#66D99B43" }
    $HeaderBadgeText.Foreground = if ($isRed) { Brush $theme.colors.textErrSoft } else { Brush $theme.colors.lightYellow }
    $HeaderBadgeText.Text = "• " + ($parts -join " · ")
  }
}

function Set-ActiveMode([string]$mode, [bool]$persist = $false) {
  $script:activeMode = $mode
  if ($mode -eq "guard") {
    $TabGuard.Background = Brush $theme.colors.tabActiveBg
    $TabGuard.BorderBrush = Brush $theme.colors.tabActiveBorder
    $TabGuard.Foreground = Brush $theme.colors.textPrimary
    $TabEvo.Background = [System.Windows.Media.Brushes]::Transparent
    $TabEvo.BorderBrush = [System.Windows.Media.Brushes]::Transparent
    $TabEvo.Foreground = Brush $theme.colors.textSecondary
    $GuardView.Visibility = "Visible"
    $EvoView.Visibility = "Collapsed"
    if ($script:lastData) { $script:lastRenderKey = ""; Render-Rows $script:lastData }
  } else {
    $TabEvo.Background = Brush $theme.colors.tabActiveBg
    $TabEvo.BorderBrush = Brush $theme.colors.tabActiveBorder
    $TabEvo.Foreground = Brush $theme.colors.textPrimary
    $TabGuard.Background = [System.Windows.Media.Brushes]::Transparent
    $TabGuard.BorderBrush = [System.Windows.Media.Brushes]::Transparent
    $TabGuard.Foreground = Brush $theme.colors.textSecondary
    $GuardView.Visibility = "Collapsed"
    $EvoView.Visibility = "Visible"
    Refresh-EvoData $false
  }
  if ($persist) { Save-HudPrefs }
  Update-HeaderBadge
  Snap-ToEdge $false $false
}

function Set-EvoDrawerTab([string]$tab) {
  $script:evoDrawerTab = $tab
  foreach ($tb in @($EvoTabReminder, $EvoTabSchema, $EvoTabCausal)) {
    $tb.Foreground = Brush $theme.colors.textSecondary
    $tb.BorderBrush = [System.Windows.Media.Brushes]::Transparent
  }
  $EvoReminderPane.Visibility = "Collapsed"
  $EvoSchemaPane.Visibility = "Collapsed"
  $EvoCausalPane.Visibility = "Collapsed"
  if ($tab -eq "reminder") {
    $EvoTabReminder.Foreground = Brush $theme.colors.accentGold
    $EvoTabReminder.BorderBrush = Brush $theme.colors.accentGold
    $EvoReminderPane.Visibility = "Visible"
  } elseif ($tab -eq "causal") {
    $EvoTabCausal.Foreground = Brush $theme.colors.accentGold
    $EvoTabCausal.BorderBrush = Brush $theme.colors.accentGold
    $EvoCausalPane.Visibility = "Visible"
  } else {
    $EvoTabSchema.Foreground = Brush $theme.colors.accentGold
    $EvoTabSchema.BorderBrush = Brush $theme.colors.accentGold
    $EvoSchemaPane.Visibility = "Visible"
  }
}

function Open-EvoDrawer([string]$tab = "schema") {
  Set-EvoDrawerTab $tab
  $EvoFooterBar.Visibility = "Collapsed"
  $EvoDrawer.Visibility = "Visible"
  Update-ScrollBounds
  Snap-ToEdge $false $true
}

function Render-EvoAgents {
  $EvoAgentsHost.Children.Clear()
  $p = Get-CurPreset
  $list = if ($script:evoAgents -and $script:evoAgents.Count -gt 0) { $script:evoAgents } else { @([PSCustomObject]@{ id = "061"; label = "061 令狐霜"; exists = $true; avatar_path = "" }) }
  foreach ($ag in $list) {
    $sel = ([string]$ag.id -eq $script:selectedEvoAgent)
    $btn = New-Object System.Windows.Controls.Button
    Set-Aid $btn "FsjHud.Evo.AgentPill.$($ag.id)"
    $btn.Cursor = "Hand"
    $btn.Margin = New-Object System.Windows.Thickness(0, 0, 5, 5)
    $btn.Tag = [string]$ag.id
    $btn.Background = if ($sel) { Brush $theme.colors.pillSelectedBg } else { Brush $theme.colors.btnBg }
    $btn.BorderBrush = if ($sel) { Brush $theme.colors.pillSelectedBorder } else { Brush $theme.colors.rowBorder }
    $btn.BorderThickness = New-Object System.Windows.Thickness(1)
    if ($ag.role) { $btn.ToolTip = "$($ag.label) · $($ag.role)" }

    $sp = New-Object System.Windows.Controls.StackPanel
    $sp.Orientation = "Horizontal"
    $sp.VerticalAlignment = "Center"

    # 圆形小头像（061 v3.1 规范：未选不透明度 0.88，选中暖金细边）
    $av = New-CircularAvatar ([string]$ag.avatar_path) ([string]$ag.id) ([string]$ag.label) ([double]$p.avatarSm) $sel $false
    $av.Margin = New-Object System.Windows.Thickness(0, 0, 5, 0)
    [void]$sp.Children.Add($av)

    $t = New-Object System.Windows.Controls.TextBlock
    $t.Text = [string]$ag.label
    $t.Foreground = if ($sel) { Brush $theme.colors.textPrimary } else { Brush $theme.colors.textSecondary }
    $t.FontFamily = $theme.metrics.fontFamily
    $t.FontSize = Tp "badge" 11.0
    $t.FontWeight = if ($sel) { "SemiBold" } else { "Normal" }
    $t.VerticalAlignment = "Center"
    [void]$sp.Children.Add($t)

    $tpl = New-Object System.Windows.Controls.ControlTemplate([System.Windows.Controls.Button])
    $bdFactory = New-Object System.Windows.FrameworkElementFactory([System.Windows.Controls.Border])
    $bdFactory.SetValue([System.Windows.Controls.Border]::CornerRadiusProperty, (New-Object System.Windows.CornerRadius([Math]::Round(([double]$p.avatarSm + 8) / 2.0))))
    $bdFactory.SetValue([System.Windows.Controls.Border]::PaddingProperty, (New-Object System.Windows.Thickness(3, 3, 7, 3)))
    $bdFactory.SetValue([System.Windows.Controls.Border]::BackgroundProperty, (New-Object System.Windows.TemplateBindingExtension([System.Windows.Controls.Control]::BackgroundProperty)))
    $bdFactory.SetValue([System.Windows.Controls.Border]::BorderBrushProperty, (New-Object System.Windows.TemplateBindingExtension([System.Windows.Controls.Control]::BorderBrushProperty)))
    $bdFactory.SetValue([System.Windows.Controls.Border]::BorderThicknessProperty, (New-Object System.Windows.TemplateBindingExtension([System.Windows.Controls.Control]::BorderThicknessProperty)))
    $cpFactory = New-Object System.Windows.FrameworkElementFactory([System.Windows.Controls.ContentPresenter])
    $bdFactory.AppendChild($cpFactory)
    $tpl.VisualTree = $bdFactory
    $btn.Template = $tpl
    $btn.Content = $sp

    $btn.Add_Click({
      param($sender, $e)
      $script:selectedEvoAgent = [string]$sender.Tag
      Save-HudPrefs
      Render-EvoAgents
      Refresh-EvoData $true
    })
    [void]$EvoAgentsHost.Children.Add($btn)
  }
}

# 库里存的 ISO 时间串（如 2026-12-13T11:26:46.332+08:00）转北京墙钟「MM-dd HH:mm:ss」；不是今年则带年份
function Format-StoredTime([string]$iso) {
  if (-not $iso) { return "" }
  $s = $iso.Trim()
  if ($s -notmatch '^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$') { return $s }
  $t = @{ y = $Matches[1]; mo = $Matches[2]; d = $Matches[3]; h = $Matches[4]; mi = $Matches[5]; se = $Matches[6] }
  if ($Matches[7] -and $Matches[7] -ne "+08:00") {
    $dto = [datetimeoffset]::MinValue
    if (-not [datetimeoffset]::TryParse($s, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::None, [ref]$dto)) { return $s }
    $bj = $dto.ToOffset([TimeSpan]::FromHours(8))
    $t = @{ y = $bj.ToString("yyyy"); mo = $bj.ToString("MM"); d = $bj.ToString("dd"); h = $bj.ToString("HH"); mi = $bj.ToString("mm"); se = $bj.ToString("ss") }
  }
  if (-not $t.se) { $t.se = "00" }
  $yearPrefix = if ($t.y -eq (Get-Date).ToString("yyyy")) { "" } else { "$($t.y)-" }
  return ("{0}{1}-{2} {3}:{4}:{5}" -f $yearPrefix, $t.mo, $t.d, $t.h, $t.mi, $t.se)
}

# 因果链条目的时间行：创建时间必显；判定时间与创建时间不同时再补「判定」
function Get-CausalTimeLine($c) {
  $created = Format-StoredTime ([string]$c.created_at)
  if (-not $created) { return "" }
  $updated = Format-StoredTime ([string]$c.updated_at)
  if ($updated -and $updated -ne $created) { return "创建 $created · 判定 $updated" }
  return "创建 $created"
}

function Render-EvoOverview($ov) {
  $p = Get-CurPreset
  if (-not $ov -or -not $ov.ok) {
    $EvoScoreVal.Text = "--"
    $EvoScoreBadgeText.Text = "暂无库"
    $EvoScoreSub.Text = if ($ov -and $ov.error) { [string]$ov.error } else { "接口未就绪" }
    return
  }
  $script:lastEvoData = $ov

  # 收起胶囊右侧 5px 暖麦金进化呼吸点
  if ($ov.causal.total -gt 0 -or $ov.tiers.l3 -gt 0) {
    $EvoDotBox.Visibility = "Visible"
    if (-not $isCapture) { Start-HaloAnimation $EvoHalo "evo" }
  } else {
    $EvoDotBox.Visibility = "Collapsed"
  }

  # 角色大圆头像（1.8px 暖金环 + 柔外晕）+ 名称 + 岗位 + 中性能力胶囊 + 暖金竖线边界
  $EvoProfileAvatarHost.Children.Clear()
  $bigAv = New-CircularAvatar ([string]$ov.avatar_path) ([string]$ov.agent_key) ([string]$ov.label) ([double]$p.avatarLg) $true $true
  [void]$EvoProfileAvatarHost.Children.Add($bigAv)

  $EvoProfileName.Text = [string]$ov.label
  $EvoProfileRole.Text = if ($ov.role) { [string]$ov.role } else { "自进化观测专员" }

  $EvoCapsHost.Children.Clear()
  $caps = if ($ov.capabilities) { @($ov.capabilities) } else { @() }
  $capIdx = 0
  foreach ($cap in $caps) {
    $capIdx += 1
    $tagBd = New-Object System.Windows.Controls.Border
    $tagBd.Background = Brush $theme.colors.capTagBg
    $tagBd.BorderBrush = Brush $theme.colors.capTagBorder
    $tagBd.BorderThickness = New-Object System.Windows.Thickness(1)
    $tagBd.CornerRadius = New-Object System.Windows.CornerRadius(6)
    $tagBd.Padding = New-Object System.Windows.Thickness(8, 2, 8, 2)
    $tagBd.Margin = New-Object System.Windows.Thickness(0, 0, 6, 4)

    $tagTxt = New-Object System.Windows.Controls.TextBlock
    Set-Aid $tagTxt "FsjHud.Evo.Profile.Cap.$capIdx"
    $tagTxt.Text = [string]$cap
    $tagTxt.Foreground = Brush $theme.colors.capTagText
    $tagTxt.FontFamily = $theme.metrics.fontFamily
    $tagTxt.FontSize = Tp "badge" 11.0
    $tagTxt.FontWeight = "Medium"
    $tagBd.Child = $tagTxt
    [void]$EvoCapsHost.Children.Add($tagBd)
  }

  $bnd = if ($ov.boundary) { [string]$ov.boundary } else { "暂无能力边界说明" }
  $EvoProfileBoundary.Text = $bnd

  # 真实实战总分与等级徽章（彻底废除建表/手填因果/测试搜索白送分）
  $sc = [int]$ov.entropy_score
  $EvoScoreVal.Text = "$sc"
  if ($sc -ge 80) {
    $EvoScoreVal.Foreground = Brush $theme.colors.lightGreen
    $EvoScoreBadge.Background = Brush "#213FA88E"; $EvoScoreBadge.BorderBrush = Brush "#4D3FA88E"
    $EvoScoreBadgeText.Foreground = Brush $theme.colors.lightGreen; $EvoScoreBadgeText.Text = "实效 · 优"
  } elseif ($sc -ge 50) {
    $EvoScoreVal.Foreground = Brush $theme.colors.accentGold
    $EvoScoreBadge.Background = Brush "#24C49776"; $EvoScoreBadge.BorderBrush = Brush "#66C49776"
    $EvoScoreBadgeText.Foreground = Brush $theme.colors.accentGold; $EvoScoreBadgeText.Text = "实效 · 良"
  } elseif ($sc -gt 0) {
    $EvoScoreVal.Foreground = Brush $theme.colors.lightYellow
    $EvoScoreBadge.Background = Brush "#26D99B43"; $EvoScoreBadge.BorderBrush = Brush "#66D99B43"
    $EvoScoreBadgeText.Foreground = Brush $theme.colors.lightYellow; $EvoScoreBadgeText.Text = "起步积累"
  } else {
    $EvoScoreVal.Foreground = Brush $theme.colors.textMuted
    $EvoScoreBadge.Background = Brush "#1AF4EFE4"; $EvoScoreBadge.BorderBrush = Brush "#33F4EFE4"
    $EvoScoreBadgeText.Foreground = Brush $theme.colors.textSecondary; $EvoScoreBadgeText.Text = "待实战验证"
  }
  $diffTxt = if ($null -eq $ov.docs.reconcile_diff) { "只读模式" } elseif ($ov.docs.reconcile_diff -eq 0) { "0 差集对齐" } else { "$($ov.docs.reconcile_diff) 差集待修" }
  $EvoScoreSub.Text = "SQLite · $diffTxt · v$($ov.schema_version)"

  # 真实提醒战绩三列主条
  $rm = $ov.reminders
  $rmDelivered = if ($rm -and $null -ne $rm.delivered) { [int]$rm.delivered } else { 0 }
  $rmUseful    = if ($rm -and $null -ne $rm.useful) { [int]$rm.useful } else { 0 }
  $rmRework    = if ($rm -and $null -ne $rm.rework_avoided) { [int]$rm.rework_avoided } else { 0 }
  $rmPending   = if ($rm -and $null -ne $rm.pending) { [int]$rm.pending } else { 0 }
  $RemDeliveredVal.Text = "$rmDelivered"
  $RemUsefulVal.Text    = "$rmUseful"
  $RemReworkVal.Text    = "$rmRework"
  if ($rmDelivered -eq 0) {
    $RemBarSub.Text = "尚未在真活中递过提醒"
  } elseif ($null -ne $rm.useful_rate) {
    $uPct = [int][Math]::Round([double]$rm.useful_rate * 100)
    $RemBarSub.Text = "有用率 $uPct%" + $(if ($rmPending -gt 0) { " · $rmPending 待反馈" } else { "" })
  } else {
    $RemBarSub.Text = "$rmPending 条待反馈"
  }

  # 2x2 指标卡
  $KpiSchemaVal.Text = "$($ov.schema_norm_pct)%"
  $KpiSchemaSub.Text = "$($ov.tiers.total) 字段 · $($ov.tiers.deprecated) 废弃 · 均置 $([Math]::Round($ov.avg_confidence * 100))%"

  $KpiStratVal.Text = ("{0:0.00} bit" -f [double]$ov.search_strategies.shannon_entropy)
  $KpiStratSub.Text = "FTS $($ov.search_strategies.fts5) / 短 $($ov.search_strategies.short_like) / SQL $($ov.search_strategies.l2_sql) / Dify $($ov.search_strategies.dify)"

  $KpiCausalRej.Text = "$($ov.causal.rejected)"
  $KpiCausalTot.Text = " / $($ov.causal.total)"
  $rejPct = if ($null -ne $ov.causal.falsification_rate) { [Math]::Round([double]$ov.causal.falsification_rate * 100) } else { 0 }
  $m2Ok = if ($ov.causal.rejected -ge 3) { " · M2 达标" } else { "" }
  $KpiCausalSub.Text = "$rejPct% 证伪$m2Ok"

  $diskN = if ($null -ne $ov.docs.disk_count) { $ov.docs.disk_count } else { $ov.docs.total }
  $KpiDocsVal.Text = "$($ov.docs.total) / $diskN"
  $KpiDocsSub.Text = if ($ov.docs.reconcile_diff -eq 0) { "0 差集 · 全部对齐" } elseif ($null -eq $ov.docs.reconcile_diff) { "已索引 $($ov.docs.verified) 篇" } else { "发现 $($ov.docs.reconcile_diff) 处差异" }

  # Schema 层级占比细条
  $TierTitle.Text = "Schema 层级占比（共 $($ov.tiers.total) 字段）"
  $TierRight.Text = "同义映射 $($ov.aliases.total) 条"
  $TierCol1.Width = New-Object System.Windows.GridLength([Math]::Max(0.1, [double]$ov.tiers.l1), [System.Windows.GridUnitType]::Star)
  $TierCol2.Width = New-Object System.Windows.GridLength([Math]::Max(0.1, [double]$ov.tiers.l2), [System.Windows.GridUnitType]::Star)
  $TierCol3.Width = New-Object System.Windows.GridLength([Math]::Max(0.1, [double]$ov.tiers.l3), [System.Windows.GridUnitType]::Star)
  $LegL1.Text = "L1 锁死 $($ov.tiers.l1)"
  $LegL2.Text = "L2 自治 $($ov.tiers.l2)"
  $LegL3.Text = "L3 实验 $($ov.tiers.l3)"

  $hm = if ($ov.ts -and $ov.ts.Length -ge 16) { $ov.ts.Substring(11, 5) } else { (Get-Date -Format "HH:mm") }
  $EvoFooterTime.Text = "$hm 同步"

  # 抽屉切页 0：真实提醒战绩与反馈
  $EvoReminderList.Children.Clear()
  $remItems = if ($ov.reminders -and $ov.reminders.items) { @($ov.reminders.items) } else { @() }
  if ($remItems.Count -eq 0) {
    $emptyR = New-Object System.Windows.Controls.TextBlock
    $emptyR.Text = "（暂无真实任务提醒记录；开新活命中历史踩坑后在此留痕）"
    $emptyR.Foreground = Brush $theme.colors.textMuted
    $emptyR.FontFamily = $theme.metrics.fontFamily
    $emptyR.FontSize = Tp "secondary" 11.5
    $emptyR.TextWrapping = "Wrap"
    [void]$EvoReminderList.Children.Add($emptyR)
  } else {
    $rIdx = 0
    foreach ($ri in $remItems) {
      $rIdx += 1
      $rc = New-Object System.Windows.Controls.Border
      $rc.Background = Brush $theme.colors.rowBg
      $rc.BorderBrush = Brush $theme.colors.rowBorder
      $rc.BorderThickness = New-Object System.Windows.Thickness(1)
      $rc.CornerRadius = New-Object System.Windows.CornerRadius(8)
      $rc.Padding = New-Object System.Windows.Thickness(9, 7, 9, 7)
      $rc.Margin = New-Object System.Windows.Thickness(0, 0, 0, 6)

      $rdp = New-Object System.Windows.Controls.DockPanel; $rdp.LastChildFill = $true
      $rBadge = New-Object System.Windows.Controls.Border
      $rBadge.CornerRadius = New-Object System.Windows.CornerRadius(5)
      $rBadge.Padding = New-Object System.Windows.Thickness(6, 2, 6, 2)
      $rBadge.Margin = New-Object System.Windows.Thickness(0, 0, 8, 0)
      $rBadge.VerticalAlignment = "Top"
      $rBadge.BorderThickness = New-Object System.Windows.Thickness(1)
      [System.Windows.Controls.DockPanel]::SetDock($rBadge, "Left")

      $rbt = New-Object System.Windows.Controls.TextBlock
      $rbt.FontFamily = $theme.metrics.fontFamily
      $rbt.FontSize = Tp "badge" 10.5
      $rbt.FontWeight = "SemiBold"
      if ($ri.feedback -eq "rework_avoided") {
        $rBadge.Background = Brush "#24C49776"; $rBadge.BorderBrush = Brush "#66C49776"
        $rbt.Foreground = Brush $theme.colors.accentGold; $rbt.Text = "避返工"
      } elseif ($ri.feedback -eq "useful") {
        $rBadge.Background = Brush $theme.colors.badgeVerifiedBg; $rBadge.BorderBrush = Brush $theme.colors.badgeVerifiedBorder
        $rbt.Foreground = Brush $theme.colors.lightGreen; $rbt.Text = "有用"
      } elseif ($ri.feedback -eq "irrelevant") {
        $rBadge.Background = Brush $theme.colors.badgeRefutedBg; $rBadge.BorderBrush = Brush $theme.colors.badgeRefutedBorder
        $rbt.Foreground = Brush $theme.colors.textErrSoft; $rbt.Text = "无关"
      } else {
        $rBadge.Background = Brush "#1AF4EFE4"; $rBadge.BorderBrush = Brush "#33F4EFE4"
        $rbt.Foreground = Brush $theme.colors.textSecondary; $rbt.Text = "待反馈"
      }
      $rBadge.Child = $rbt
      [void]$rdp.Children.Add($rBadge)

      $rCol = New-Object System.Windows.Controls.StackPanel
      $rTitle = New-Object System.Windows.Controls.TextBlock
      Set-Aid $rTitle "FsjHud.Evo.ReminderText.$rIdx"
      $rTitle.Text = "$($ri.title)：$($ri.summary)"
      $rTitle.Foreground = Brush $theme.colors.textPrimary
      $rTitle.FontFamily = $theme.metrics.fontFamily
      $rTitle.FontSize = Tp "secondary" 11.5
      $rTitle.TextWrapping = "Wrap"
      [void]$rCol.Children.Add($rTitle)

      $delTs = ([string]$ri.delivered_at).Trim()
      $delShort = if ($delTs.Length -ge 16) { $delTs.Substring(5, 11) -replace "T", " " } else { $delTs }
      $rMeta = New-Object System.Windows.Controls.TextBlock
      $rMeta.Text = "递送 $delShort" + $(if ($ri.feedback_note) { " · $($ri.feedback_note)" } else { "" })
      $rMeta.Foreground = Brush $theme.colors.textSecondary
      $rMeta.FontFamily = $theme.metrics.monoFamily
      $rMeta.FontSize = [Math]::Round((Tp "secondary" 11.5) - 0.5, 1)
      $rMeta.Margin = New-Object System.Windows.Thickness(0, 2, 0, 0)
      [void]$rCol.Children.Add($rMeta)

      [void]$rdp.Children.Add($rCol)
      $rc.Child = $rdp
      [void]$EvoReminderList.Children.Add($rc)
    }
  }

  # 抽屉切页 A：Schema 字段与置信度（按表分组展示全量字段，不再截断前 24 条）
  $EvoSchemaList.Children.Clear()
  $groupedTables = @($ov.fields | Group-Object -Property table_name | Sort-Object @{ Expression = {
    $hasNonL1 = ($_.Group | Where-Object { $_.tier -ne "L1_locked" }).Count -gt 0
    if ($hasNonL1) { 0 } else { 1 }
  } }, Name)
  foreach ($grp in $groupedTables) {
    $hdr = New-Object System.Windows.Controls.Border
    $hdr.Background = Brush "#12F4EFE4"
    $hdr.CornerRadius = New-Object System.Windows.CornerRadius(4)
    $hdr.Padding = New-Object System.Windows.Thickness(6, 3, 6, 3)
    $hdr.Margin = New-Object System.Windows.Thickness(0, 6, 0, 2)
    $hdrTxt = New-Object System.Windows.Controls.TextBlock
    $hdrTxt.Text = "$($grp.Name)（$($grp.Count) 字段）"
    $hdrTxt.Foreground = Brush $theme.colors.accentGold
    $hdrTxt.FontFamily = $theme.metrics.monoFamily
    $hdrTxt.FontSize = Tp "badge" 10.5
    $hdrTxt.FontWeight = "SemiBold"
    $hdr.Child = $hdrTxt
    [void]$EvoSchemaList.Children.Add($hdr)

    $orderedFields = @($grp.Group | Sort-Object @{ Expression = { switch ($_.tier) { "L3_exp" { 0 } "L2_biz" { 1 } default { 2 } } } }, @{ Expression = { -$_.confidence } })
    foreach ($f in $orderedFields) {
    $row = New-Object System.Windows.Controls.Border
    $row.BorderBrush = Brush $theme.colors.divider
    $row.BorderThickness = New-Object System.Windows.Thickness(0, 0, 0, 1)
    $row.Padding = New-Object System.Windows.Thickness(0, 5, 0, 5)

    $grid = New-Object System.Windows.Controls.Grid
    $c0 = New-Object System.Windows.Controls.ColumnDefinition; $c0.Width = New-Object System.Windows.GridLength([double]$p.schemaC0)
    $c1 = New-Object System.Windows.Controls.ColumnDefinition; $c1.Width = New-Object System.Windows.GridLength([double]$p.schemaC1)
    $c2 = New-Object System.Windows.Controls.ColumnDefinition; $c2.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
    [void]$grid.ColumnDefinitions.Add($c0); [void]$grid.ColumnDefinitions.Add($c1); [void]$grid.ColumnDefinitions.Add($c2)

    $nameTxt = New-Object System.Windows.Controls.TextBlock
    $aliasTag = if ($f.canonical_key) { " →$($f.canonical_key)" } else { "" }
    $nameTxt.Text = "$($f.table_name).$($f.column_name)$aliasTag"
    $nameTxt.ToolTip = "$($f.table_name).$($f.column_name) [$($f.tier) / $($f.origin)]$aliasTag"
    $nameTxt.Foreground = Brush $theme.colors.textPrimary
    $nameTxt.FontFamily = $theme.metrics.monoFamily
    $nameTxt.FontSize = Tp "log" 11.0
    $nameTxt.Margin = New-Object System.Windows.Thickness(0, 0, 6, 0)
    $nameTxt.TextTrimming = "CharacterEllipsis"
    $nameTxt.VerticalAlignment = "Center"
    [System.Windows.Controls.Grid]::SetColumn($nameTxt, 0)
    [void]$grid.Children.Add($nameTxt)

    $pill = New-Object System.Windows.Controls.Border
    $pill.CornerRadius = New-Object System.Windows.CornerRadius(6)
    $pill.Padding = New-Object System.Windows.Thickness(5, 1, 5, 1)
    $pill.HorizontalAlignment = "Left"
    $pill.VerticalAlignment = "Center"
    $pill.BorderThickness = New-Object System.Windows.Thickness(1)
    $tierShort = switch ($f.tier) { "L1_locked" { "L1" } "L2_biz" { "L2" } default { "L3" } }
    $origShort = switch ($f.origin) { "hap_auto" { "hap" } "org_std" { "org" } default { "agent" } }
    if ($f.tier -eq "L1_locked") {
      $pill.Background = Brush "#213FA88E"; $pill.BorderBrush = Brush "#553FA88E"; $pillFg = Brush $theme.colors.lightGreen
    } elseif ($f.tier -eq "L2_biz") {
      $pill.Background = Brush "#24C49776"; $pill.BorderBrush = Brush "#66C49776"; $pillFg = Brush $theme.colors.accentGold
    } else {
      $pill.Background = Brush "#26D99B43"; $pill.BorderBrush = Brush "#66D99B43"; $pillFg = Brush $theme.colors.lightYellow
    }
    $pillTxt = New-Object System.Windows.Controls.TextBlock
    $pillTxt.Text = "$tierShort·$origShort"
    $pillTxt.Foreground = $pillFg
    $pillTxt.FontFamily = $theme.metrics.monoFamily
    $pillTxt.FontSize = [Math]::Max(9.5, (Tp "badge" 10.5) - 1.0)
    $pill.Child = $pillTxt
    [System.Windows.Controls.Grid]::SetColumn($pill, 1)
    [void]$grid.Children.Add($pill)

    $confPct = [int][Math]::Round([double]$f.confidence * 100)
    $barColor = if ($confPct -ge 80) { Brush $theme.colors.confHighBar } elseif ($confPct -ge 50) { Brush $theme.colors.confMidBar } else { Brush $theme.colors.confLowBar }
    $cRight = New-Object System.Windows.Controls.StackPanel
    $cRight.Orientation = "Horizontal"
    $cRight.HorizontalAlignment = "Right"
    $cRight.VerticalAlignment = "Center"
    $barW = [Math]::Round(44.0 * [double]$p.scale)
    $barTrack = New-Object System.Windows.Controls.Border
    $barTrack.Width = $barW; $barTrack.Height = 4
    $barTrack.CornerRadius = New-Object System.Windows.CornerRadius(2)
    $barTrack.Background = Brush "#1AF4EFE4"
    $barTrack.VerticalAlignment = "Center"
    $barTrack.Margin = New-Object System.Windows.Thickness(0, 0, 6, 0)
    $barFill = New-Object System.Windows.Controls.Border
    $barFill.Width = [Math]::Max(3, [Math]::Round($barW * $confPct / 100.0))
    $barFill.Height = 4
    $barFill.CornerRadius = New-Object System.Windows.CornerRadius(2)
    $barFill.HorizontalAlignment = "Left"
    $barFill.Background = $barColor
    $barTrack.Child = $barFill
    $pctTxt = New-Object System.Windows.Controls.TextBlock
    Set-Aid $nameTxt "FsjHud.Evo.SchemaField.$($f.table_name).$($f.column_name)"
    Set-Aid $pctTxt  "FsjHud.Evo.SchemaConf.$($f.table_name).$($f.column_name)"
    $pctTxt.Text = "$confPct%"
    $pctTxt.Width = [Math]::Round(34 * [double]$p.scale)
    $pctTxt.TextAlignment = "Right"
    $pctTxt.Foreground = $barColor
    $pctTxt.FontFamily = $theme.metrics.monoFamily
    $pctTxt.FontSize = Tp "badge" 10.5
    [void]$cRight.Children.Add($barTrack); [void]$cRight.Children.Add($pctTxt)
    [System.Windows.Controls.Grid]::SetColumn($cRight, 2)
    [void]$grid.Children.Add($cRight)

    $row.Child = $grid
    [void]$EvoSchemaList.Children.Add($row)
    }
  }

  # 抽屉切页 B：因果链（证伪 / 验证）
  $EvoCausalList.Children.Clear()
  if (-not $ov.causal.items -or $ov.causal.items.Count -eq 0) {
    $empty = New-Object System.Windows.Controls.TextBlock
    $empty.Text = "（暂无因果链记录）"
    $empty.Foreground = Brush $theme.colors.textMuted
    $empty.FontFamily = $theme.metrics.fontFamily
    $empty.FontSize = Fs 11
    [void]$EvoCausalList.Children.Add($empty)
  } else {
    $cIdx = 0
    foreach ($c in $ov.causal.items) {
      $cIdx += 1
      $card = New-Object System.Windows.Controls.Border
      $card.Background = Brush $theme.colors.rowBg
      $card.BorderBrush = Brush $theme.colors.rowBorder
      $card.BorderThickness = New-Object System.Windows.Thickness(1)
      $card.CornerRadius = New-Object System.Windows.CornerRadius(8)
      $card.Padding = New-Object System.Windows.Thickness(9, 7, 9, 7)
      $card.Margin = New-Object System.Windows.Thickness(0, 0, 0, 6)

      $dp = New-Object System.Windows.Controls.DockPanel
      $dp.LastChildFill = $true

      $badge = New-Object System.Windows.Controls.Border
      $badge.CornerRadius = New-Object System.Windows.CornerRadius(5)
      $badge.Padding = New-Object System.Windows.Thickness(6, 2, 6, 2)
      $badge.Margin = New-Object System.Windows.Thickness(0, 0, 8, 0)
      $badge.VerticalAlignment = "Top"
      $badge.BorderThickness = New-Object System.Windows.Thickness(1)
      [System.Windows.Controls.DockPanel]::SetDock($badge, "Left")

      $bt = New-Object System.Windows.Controls.TextBlock
      $bt.FontFamily = $theme.metrics.fontFamily
      $bt.FontSize = Tp "badge" 10.5
      $bt.FontWeight = "SemiBold"
      if ($c.status -eq "rejected") {
        $badge.Background = Brush $theme.colors.badgeRefutedBg; $badge.BorderBrush = Brush $theme.colors.badgeRefutedBorder
        $bt.Foreground = Brush $theme.colors.textErrSoft; $bt.Text = "证伪"
      } elseif ($c.status -eq "validated" -or $c.status -eq "supported") {
        $badge.Background = Brush $theme.colors.badgeVerifiedBg; $badge.BorderBrush = Brush $theme.colors.badgeVerifiedBorder
        $bt.Foreground = Brush $theme.colors.lightGreen; $bt.Text = "验证"
      } else {
        $badge.Background = Brush "#24C49776"; $badge.BorderBrush = Brush "#66C49776"
        $bt.Foreground = Brush $theme.colors.accentGold; $bt.Text = "假设"
      }
      $badge.Child = $bt
      [void]$dp.Children.Add($badge)

      $col = New-Object System.Windows.Controls.StackPanel

      $body = New-Object System.Windows.Controls.TextBlock
      Set-Aid $bt   "FsjHud.Evo.CausalBadge.$cIdx"
      Set-Aid $body "FsjHud.Evo.CausalText.$cIdx"
      $body.Text = "$($c.source) → $($c.target)"
      $body.Foreground = Brush $theme.colors.textPrimary
      $body.FontFamily = $theme.metrics.fontFamily
      $body.FontSize = Tp "secondary" 11.5
      $body.TextWrapping = "Wrap"
      $body.LineHeight = [Math]::Round((Tp "secondary" 11.5) * 1.5, 1)
      [void]$col.Children.Add($body)

      # 创建时间行：每条记录都要露出库里真实的创建时间（绝对时刻，不用「几分钟前」）
      $timeLine = Get-CausalTimeLine $c
      if ($timeLine -ne "") {
        $timeTxt = New-Object System.Windows.Controls.TextBlock
        Set-Aid $timeTxt "FsjHud.Evo.CausalTime.$cIdx"
        $timeTxt.Text = $timeLine
        $timeTxt.ToolTip = "创建时间 " + (([string]$c.created_at).Trim() -replace "T", " " -replace "\+08:00$", "") + "（东八区）"
        $timeTxt.Foreground = Brush $theme.colors.textSecondary
        $timeTxt.FontFamily = $theme.metrics.monoFamily
        $timeTxt.FontSize = [Math]::Round((Tp "secondary" 11.5) - 0.5, 1)
        $timeTxt.Margin = New-Object System.Windows.Thickness(0, 2, 0, 0)
        [void]$col.Children.Add($timeTxt)
      }

      [void]$dp.Children.Add($col)

      $card.Child = $dp
      [void]$EvoCausalList.Children.Add($card)
    }
  }
}

function Refresh-EvoData([bool]$fresh = $false) {
  $q = "/api/mem/overview?agent=$($script:selectedEvoAgent)" + $(if ($fresh) { "&fresh=1" } else { "" })
  if ($isCapture) {
    $agRes = Invoke-ApiJsonSync "GET" "/api/mem/agents"
    if ($agRes -and $agRes.agents) {
      $script:evoAgents = @($agRes.agents)
      if (-not ($script:evoAgents | Where-Object { [string]$_.id -eq $script:selectedEvoAgent })) {
        $script:selectedEvoAgent = [string]$script:evoAgents[0].id
      }
      Render-EvoAgents
      Update-HeaderBadge
    }
    $q2 = "/api/mem/overview?agent=$($script:selectedEvoAgent)&fresh=1"
    $ov = Invoke-ApiJsonSync "GET" $q2
    Render-EvoOverview $ov
    return
  }
  if ($script:evoInFlight -and -not $fresh) { return }
  $script:evoInFlight = $true
  if ($script:evoAgents.Count -eq 0 -or $fresh) {
    Start-AsyncGet "/api/mem/agents" {
      param($agRes)
      if ($agRes -and $agRes.agents) {
        $newList = @($agRes.agents)
        $newKey = (($newList | ForEach-Object { "$($_.id):$($_.label):$($_.exists):$($_.avatar_exists):$($_.role)" }) -join "|")
        if ($newKey -ne $script:evoAgentsKey) {
          $script:evoAgents = $newList
          $script:evoAgentsKey = $newKey
          if (-not ($newList | Where-Object { [string]$_.id -eq $script:selectedEvoAgent })) {
            $script:selectedEvoAgent = [string]$newList[0].id
          }
          Render-EvoAgents
          Update-HeaderBadge
        }
      }
    }
  }
  Start-AsyncGet $q {
    param($ov)
    $script:evoInFlight = $false
    if ($ov) { Render-EvoOverview $ov }
  }
}

function Set-ColoredLogLines([string[]]$lines, [string]$emptyNote = "（暂无日志内容）") {
  $LogText.Inlines.Clear()
  if (-not $lines -or $lines.Count -eq 0) {
    $r = New-Object System.Windows.Documents.Run($emptyNote)
    $r.Foreground = Brush $theme.colors.textMuted
    [void]$LogText.Inlines.Add($r)
    $script:rawLogCache = ""
    return
  }
  $script:rawLogCache = ($lines -join "`r`n")
  for ($i = 0; $i -lt $lines.Count; $i++) {
    $ln = [string]$lines[$i]
    if ($ln -match '^(\d{2}:\d{2}:\d{2})\s+(INF|WRN|ERR)\s+(.*)$') {
      $rTs = New-Object System.Windows.Documents.Run("$($Matches[1]) "); $rTs.Foreground = Brush $theme.colors.textMuted
      $rLv = New-Object System.Windows.Documents.Run("$($Matches[2]) ")
      $rLv.Foreground = switch ($Matches[2]) { "INF" { Brush $theme.colors.lightGreen } "WRN" { Brush $theme.colors.lightYellow } "ERR" { Brush $theme.colors.lightRed } }
      $rMsg = New-Object System.Windows.Documents.Run($Matches[3])
      $rMsg.Foreground = if ($Matches[2] -eq "ERR") { Brush $theme.colors.textErrSoft } else { Brush $theme.colors.textSecondary }
      [void]$LogText.Inlines.Add($rTs); [void]$LogText.Inlines.Add($rLv); [void]$LogText.Inlines.Add($rMsg)
    } else {
      $r = New-Object System.Windows.Documents.Run($ln)
      $r.Foreground = if ($ln -match 'ERR|ERROR|FAIL|EADDR|exit|熔断') { Brush $theme.colors.textErrSoft } elseif ($ln -match 'WRN|WARN') { Brush $theme.colors.lightYellow } else { Brush $theme.colors.textSecondary }
      [void]$LogText.Inlines.Add($r)
    }
    if ($i -lt $lines.Count - 1) { [void]$LogText.Inlines.Add((New-Object System.Windows.Documents.LineBreak)) }
  }
}

function Get-EmptyLogNote($logRes) {
  # 连日志文件都没有时说清原因，不让人误以为是显示故障
  if (-not $logRes -or -not ($logRes.PSObject.Properties.Name -contains 'exists') -or $logRes.exists) { return "（暂无日志内容）" }
  if (-not $logRes.log_file) { return "（这项服务没有登记日志文件）" }
  return "（还没有日志文件：这项服务没被守护亲手拉起过，或它自己还没写日志）"
}

function Open-LogDrawer($svc) {
  $id = [string]$svc.id
  if ($script:openLogId -eq $id -and $LogDrawer.Visibility -eq "Visible") {
    $LogDrawer.Visibility = "Collapsed"; $FooterBar.Visibility = "Visible"
    $script:openLogId = $null; $script:lastRenderKey = ""
    if ($script:lastData) { Render-Rows $script:lastData }
    Snap-ToEdge $false $true
    return
  }
  $portTag = if ($svc.port) { " :$($svc.port)" } else { "" }
  $LogTitle.Text = "▾ $(ShortDisplayName $svc)$portTag · 最近 20 行日志"
  Set-ColoredLogLines @("正在加载日志…")
  $FooterBar.Visibility = "Collapsed"; $LogDrawer.Visibility = "Visible"
  Update-ScrollBounds
  $script:openLogId = $id; $script:lastRenderKey = ""
  if ($script:lastData) { Render-Rows $script:lastData }
  Snap-ToEdge $false $true

  # 不使用 .GetNewClosure()（PS 动态模块会隔离 $script: 作用域导致 $script:openLogId 恒为 $null）
  Start-AsyncGet "/api/logs?name=$id&lines=20" {
    param($logRes, $reqId)
    if ($script:openLogId -ne $reqId) { return }
    $lines = if ($logRes -and $logRes.lines) { @($logRes.lines) } else { @() }
    Set-ColoredLogLines $lines (Get-EmptyLogNote $logRes)
  } $id
}

function Render-CapsuleDots($data) {
  $coreSvcs = @($data.services | Where-Object { -not $_.optional })
  if ($coreSvcs.Count -eq 0) { $coreSvcs = @($data.services | Select-Object -First 5) }
  $key = (($coreSvcs | ForEach-Object { "$($_.id):$($_.light)" }) -join "|")
  if ($key -eq $script:capsuleDotsKey -and $CapsuleDotsHost.Children.Count -gt 0) { return }
  $script:capsuleDotsKey = $key

  $CapsuleDotsHost.Children.Clear()
  foreach ($svc in $coreSvcs) {
    $g = New-Object System.Windows.Controls.Grid
    $g.Width = 15; $g.Height = 15
    $g.Margin = New-Object System.Windows.Thickness(0, 0, 1, 0)
    $g.ToolTip = "$(ShortDisplayName $svc) · $($svc.detail)"
    $halo = New-Object System.Windows.Shapes.Ellipse
    $halo.Width = 15; $halo.Height = 15
    $halo.Fill = LightGlowBrush ([string]$svc.light)
    $core = New-Object System.Windows.Shapes.Ellipse
    $core.Width = 7; $core.Height = 7
    $core.Fill = LightCoreBrush ([string]$svc.light)
    [void]$g.Children.Add($halo)
    [void]$g.Children.Add($core)
    if (-not $isCapture) { Start-HaloAnimation $halo ([string]$svc.light) }
    [void]$CapsuleDotsHost.Children.Add($g)
  }
}

function Render-Rows($data) {
  $p = Get-CurPreset
  $RowsHost.Children.Clear()
  foreach ($svc in $data.services) {
    $light  = [string]$svc.light
    $isWarn = ($light -eq "yellow")
    $isErr  = ($light -eq "red")
    $isGray = ($light -eq "gray")
    $isA2A  = ([string]$svc.kind -eq "a2a_bridge")
    $isProc = ([string]$svc.kind -eq "process_service")

    $rowBorder = New-Object System.Windows.Controls.Border
    $rowBorder.Height = [double]$p.cardH
    $rowBorder.Background = if ($isErr) { Brush $theme.colors.rowErrBg } elseif ($isWarn) { Brush $theme.colors.rowWarnBg } else { Brush $theme.colors.rowBg }
    $rowBorder.BorderBrush = if ($isErr) { Brush $theme.colors.rowErrBorder } elseif ($isWarn) { Brush $theme.colors.rowWarnBorder } else { Brush $theme.colors.rowBorder }
    $rowBorder.BorderThickness = New-Object System.Windows.Thickness(1)
    $rowBorder.CornerRadius = New-Object System.Windows.CornerRadius([int]$theme.metrics.cardRadius)
    $rowBorder.Padding = New-Object System.Windows.Thickness(11, 0, 10, 0)
    $rowBorder.Margin = New-Object System.Windows.Thickness(0, 0, 0, 8)

    $dp = New-Object System.Windows.Controls.DockPanel
    $dp.LastChildFill = $true; $dp.VerticalAlignment = "Center"

    $btns = New-Object System.Windows.Controls.StackPanel
    $btns.Orientation = "Horizontal"; $btns.VerticalAlignment = "Center"
    [System.Windows.Controls.DockPanel]::SetDock($btns, "Right")

    $svcId = [string]$svc.id
    $btnPrimary = New-Object System.Windows.Controls.Button
    Set-Aid $btnPrimary "FsjHud.Guard.BtnPrimary.$svcId"
    if ($isA2A -and $isWarn) {
      $btnPrimary.Content = "重置熔断"; $btnPrimary.Style = $win.FindResource("GoldBtn")
      $btnPrimary.Tag = @{ id = $svcId; action = "circuit-reset" }
    } else {
      $btnPrimary.Content = "重启"; $btnPrimary.Style = $win.FindResource($(if ($isErr) { "DangerBtn" } else { "HudBtn" }))
      $btnPrimary.Tag = @{ id = $svcId; action = "restart" }
    }
    $btnPrimary.Height = [double]$p.btnH
    $btnPrimary.FontSize = Tp "secondary" 11.5
    $btnPrimary.Margin = New-Object System.Windows.Thickness(0, 0, 6, 0)
    $btnPrimary.Add_Click({
      param($sender, $e)
      $t = $sender.Tag; $orig = $sender.Content
      $sender.IsEnabled = $false; $sender.Content = if ($t.action -eq "circuit-reset") { "重置中…" } else { "重启中…" }
      $payload = if ($t.action -eq "circuit-reset") { @{ action = "circuit-reset"; all = $true } } else { @{ action = "restart"; id = $t.id } }
      Start-AsyncPost "/api/action" $payload $null
      $cool = New-Object System.Windows.Threading.DispatcherTimer
      $cool.Interval = [TimeSpan]::FromMilliseconds(1500)
      $btnRef = $sender
      $cool.Add_Tick({ param($s2, $e2); $s2.Stop(); $btnRef.Content = $orig; $btnRef.IsEnabled = $true; $script:lastRenderKey = ""; Refresh-Status $true })
      $cool.Start()
    })

    $btnToggle = New-Object System.Windows.Controls.Button
    Set-Aid $btnToggle "FsjHud.Guard.BtnToggle.$svcId"
    $btnToggle.Content = if ($svc.running) { "停" } else { "启" }
    $btnToggle.Style = $win.FindResource($(if ($svc.running) { "StopBtn" } else { "StartBtn" }))
    $btnToggle.Height = [double]$p.btnH
    $btnToggle.FontSize = Tp "secondary" 11.5
    $btnToggle.ToolTip = if ($svc.running) { "手动停止（守护不强拉）" } else { "启动此服务" }
    $btnToggle.Margin = New-Object System.Windows.Thickness(0, 0, 6, 0)
    $btnToggle.Tag = @{ id = $svcId; action = $(if ($svc.running) { "stop" } else { "start" }) }
    $btnToggle.Add_Click({
      param($sender, $e)
      $t = $sender.Tag; $sender.IsEnabled = $false; $sender.Content = "…"
      Start-AsyncPost "/api/action" @{ action = $t.action; id = $t.id } $null
      $cool = New-Object System.Windows.Threading.DispatcherTimer
      $cool.Interval = [TimeSpan]::FromMilliseconds(1200)
      $cool.Add_Tick({ param($s2, $e2); $s2.Stop(); $script:lastRenderKey = ""; Refresh-Status $true })
      $cool.Start()
    })

    $btnLog = New-Object System.Windows.Controls.Button
    Set-Aid $btnLog "FsjHud.Guard.BtnLog.$svcId"
    $btnLog.Content = "日志"
    $isLogActive = ($script:openLogId -eq $svcId -and $LogDrawer.Visibility -eq "Visible")
    $btnLog.Style = $win.FindResource($(if ($isLogActive) { "LogActiveBtn" } else { "HudBtn" }))
    $btnLog.Height = [double]$p.btnH
    $btnLog.FontSize = Tp "secondary" 11.5
    $btnLog.Tag = $svc
    $btnLog.Add_Click({ param($sender, $e); Open-LogDrawer $sender.Tag })

    [void]$btns.Children.Add($btnPrimary); [void]$btns.Children.Add($btnToggle); [void]$btns.Children.Add($btnLog)
    [void]$dp.Children.Add($btns)

    $left = New-Object System.Windows.Controls.StackPanel
    $left.Orientation = "Horizontal"; $left.VerticalAlignment = "Center"
    $dotBox = New-Object System.Windows.Controls.Grid
    $dotBox.Width = 16; $dotBox.Height = 16; $dotBox.Margin = New-Object System.Windows.Thickness(0, 0, 9, 0); $dotBox.VerticalAlignment = "Center"
    $halo = New-Object System.Windows.Shapes.Ellipse; $halo.Width = 16; $halo.Height = 16; $halo.Fill = LightGlowBrush $light
    $core = New-Object System.Windows.Shapes.Ellipse; $core.Width = [int]$theme.metrics.dotSize; $core.Height = [int]$theme.metrics.dotSize; $core.Fill = LightCoreBrush $light
    [void]$dotBox.Children.Add($halo); [void]$dotBox.Children.Add($core)
    if (-not $isCapture) { Start-HaloAnimation $halo $light }
    [void]$left.Children.Add($dotBox)

    $txtStack = New-Object System.Windows.Controls.StackPanel; $txtStack.VerticalAlignment = "Center"
    $titleRow = New-Object System.Windows.Controls.StackPanel; $titleRow.Orientation = "Horizontal"; $titleRow.VerticalAlignment = "Center"
    $tName = New-Object System.Windows.Controls.TextBlock
    Set-Aid $tName "FsjHud.Guard.SvcName.$svcId"
    $tName.Text = ShortDisplayName $svc
    $tName.Foreground = if ($isGray) { Brush $theme.colors.textSecondary } else { Brush $theme.colors.textPrimary }
    $tName.FontFamily = $theme.metrics.fontFamily
    $tName.FontSize = Tp "name" 14.0; $tName.FontWeight = "SemiBold"; $tName.VerticalAlignment = "Center"
    [void]$titleRow.Children.Add($tName)

    $a2aInfo = if ($svc.extra) { $svc.extra } else { $svc.a2a }
    if ($isA2A -and $a2aInfo) {
      $qBadge = New-Object System.Windows.Controls.Border
      $qBadge.CornerRadius = New-Object System.Windows.CornerRadius(8); $qBadge.Padding = New-Object System.Windows.Thickness(6, 1, 6, 1)
      $qBadge.Margin = New-Object System.Windows.Thickness(7, 0, 0, 0); $qBadge.VerticalAlignment = "Center"
      $qBadge.Background = if ($isWarn) { Brush "#26D99B43" } else { Brush "#1FC49776" }
      $qBadge.BorderBrush = if ($isWarn) { Brush "#66D99B43" } else { Brush "#59C49776" }
      $qBadge.BorderThickness = New-Object System.Windows.Thickness(1)
      $qTxt = New-Object System.Windows.Controls.TextBlock
      $qTxt.Text = "$($a2aInfo.llm_calls)/$($a2aInfo.max_daily_calls)"
      $qTxt.Foreground = if ($isWarn) { Brush $theme.colors.lightYellow } else { Brush $theme.colors.accentGold }
      $qTxt.FontFamily = $theme.metrics.monoFamily; $qTxt.FontSize = Tp "badge" 10.5; $qTxt.FontWeight = "SemiBold"
      $qBadge.Child = $qTxt; [void]$titleRow.Children.Add($qBadge)
    } elseif ($svc.optional) {
      $optBadge = New-Object System.Windows.Controls.Border
      $optBadge.CornerRadius = New-Object System.Windows.CornerRadius(6); $optBadge.Padding = New-Object System.Windows.Thickness(5, 1, 5, 1)
      $optBadge.Margin = New-Object System.Windows.Thickness(6, 0, 0, 0); $optBadge.VerticalAlignment = "Center"
      $optBadge.Background = Brush "#14F4EFE4"; $optBadge.BorderBrush = Brush "#24F4EFE4"; $optBadge.BorderThickness = New-Object System.Windows.Thickness(1)
      $optTxt = New-Object System.Windows.Controls.TextBlock
      $optTxt.Text = "按需"; $optTxt.Foreground = Brush $theme.colors.textMuted; $optTxt.FontFamily = $theme.metrics.fontFamily; $optTxt.FontSize = [Math]::Max(9.5, (Tp "badge" 10.5) - 0.5)
      $optBadge.Child = $optTxt; [void]$titleRow.Children.Add($optBadge)
    }

    $subRow = New-Object System.Windows.Controls.StackPanel
    $subRow.Orientation = "Horizontal"; $subRow.VerticalAlignment = "Center"; $subRow.Margin = New-Object System.Windows.Thickness(0, 2, 0, 0)
    $prefix = if ($svc.port) { ":$($svc.port)" } elseif ($isProc) { "proc" } else { "bridge" }
    $tPre = New-Object System.Windows.Controls.TextBlock
    $tPre.Text = "$prefix · "; $tPre.Foreground = Brush $theme.colors.textMuted; $tPre.FontFamily = $theme.metrics.monoFamily; $tPre.FontSize = Tp "badge" 10.8; $tPre.VerticalAlignment = "Center"
    [void]$subRow.Children.Add($tPre)

    $tStat = New-Object System.Windows.Controls.TextBlock; $tStat.FontSize = Tp "badge" 10.8; $tStat.VerticalAlignment = "Center"
    if ($isErr) {
      $tStat.Text = if ($svc.manual_stopped) { "已手动停止" } else { "已退出" }
      $tStat.Foreground = Brush $theme.colors.textErrSoft; $tStat.FontFamily = $theme.metrics.fontFamily
    } elseif ($isGray) {
      $tStat.Text = "未启动"
      $tStat.Foreground = Brush $theme.colors.textMuted; $tStat.FontFamily = $theme.metrics.fontFamily
    } elseif ($isA2A -and $isWarn) {
      $tStat.Text = if ($a2aInfo -and $a2aInfo.daily_exhausted) { "今日唤醒上限" } else { "触发熔断" }
      $tStat.Foreground = Brush $theme.colors.lightYellow; $tStat.FontFamily = $theme.metrics.fontFamily
    } else {
      $tStat.Text = if ($svc.pid) { "PID $($svc.pid)" } else { "在线" }
      $tStat.Foreground = Brush $theme.colors.textMuted
      $tStat.FontFamily = if ($svc.pid) { $theme.metrics.monoFamily } else { $theme.metrics.fontFamily }
    }
    [void]$subRow.Children.Add($tStat)
    [void]$txtStack.Children.Add($titleRow); [void]$txtStack.Children.Add($subRow)
    [void]$left.Children.Add($txtStack); [void]$dp.Children.Add($left)
    $rowBorder.Child = $dp; [void]$RowsHost.Children.Add($rowBorder)
  }
}

function Get-RenderKey($data) {
  $parts = @($script:openLogId, [string]$LogDrawer.Visibility, $script:fontSizeKey)
  foreach ($s in $data.services) {
    $a = if ($s.extra) { $s.extra } else { $s.a2a }
    $calls = if ($a) { "$($a.llm_calls)/$($a.max_daily_calls)/$($a.broken_count)" } else { "" }
    $parts += "$($s.id):$($s.light):$($s.pid):$($s.manual_stopped):$calls"
  }
  return ($parts -join "|")
}

function Apply-StatusData($data) {
  $script:lastData = $data
  $newKey = Get-RenderKey $data
  $changed = ($newKey -ne $script:lastRenderKey)

  Render-CapsuleDots $data
  $CapsuleQuota.Text = [string]$data.summary.a2a_wake_text
  $CapsuleQuota.Foreground = if ($data.summary.a2a_broken_count -gt 0 -or $data.summary.warning -gt 0) { Brush $theme.colors.lightYellow } else { Brush $theme.colors.accentGold }

  Update-HeaderBadge
  $hm = if ($data.ts -and $data.ts.Length -ge 16) { $data.ts.Substring(11, 5) } else { (Get-Date -Format "HH:mm") }
  $FooterTime.Text = "$hm 巡检"

  if ($PanelBorder.Visibility -eq "Visible" -and $script:activeMode -eq "guard" -and -not [FsjSmoothDrag]::IsDragging -and ($changed -or $RowsHost.Children.Count -eq 0)) {
    $script:lastRenderKey = $newKey
    Render-Rows $data
  } elseif ($changed -and ($PanelBorder.Visibility -ne "Visible" -or $script:activeMode -ne "guard")) {
    $script:lastRenderKey = ""
  }
}

function Refresh-Status([bool]$fresh = $false) {
  $q = if ($fresh) { "/api/status?fresh=1" } else { "/api/status" }
  if ($isCapture) {
    $data = Invoke-ApiJsonSync "GET" $q
    if ($data) { Apply-StatusData $data }
    return
  }
  if ($script:statusInFlight -and -not $fresh) { return }
  $script:statusInFlight = $true
  Start-AsyncGet $q {
    param($data)
    $script:statusInFlight = $false
    if (-not $data) {
      $CapsuleQuota.Text = "离线"; $CapsuleQuota.Foreground = Brush $theme.colors.lightRed
      return
    }
    Apply-StatusData $data
  }
}

function Toggle-Panel {
  [FsjSmoothDrag]::ClearPosAnim($win)
  if ($CapsuleBorder.Visibility -eq "Visible") {
    $CapsuleBorder.Visibility = "Collapsed"
    $PanelBorder.Visibility = "Visible"
    Set-ActiveMode $script:activeMode $false
  } else {
    $LogDrawer.Visibility = "Collapsed"; $FooterBar.Visibility = "Visible"; $script:openLogId = $null
    $EvoDrawer.Visibility = "Collapsed"; $EvoFooterBar.Visibility = "Visible"
    $script:lastRenderKey = ""
    $PanelBorder.Visibility = "Collapsed"
    $CapsuleBorder.Visibility = "Visible"
    Snap-ToEdge $true $false
  }
}

# 交互事件绑定
$TabGuard.Add_Click({ Set-ActiveMode "guard" $true })
$TabEvo.Add_Click({ Set-ActiveMode "evo" $true })
$BtnFontSize.Add_Click({
  $idx = [Array]::IndexOf($script:fontOrder, $script:fontSizeKey)
  $nextKey = $script:fontOrder[($idx + 1) % $script:fontOrder.Count]
  Apply-FontScale $nextKey $true
})
$EvoTabReminder.Add_Click({ Set-EvoDrawerTab "reminder" })
$EvoTabSchema.Add_Click({ Set-EvoDrawerTab "schema" })
$EvoTabCausal.Add_Click({ Set-EvoDrawerTab "causal" })
$KpiCardReminder.Add_MouseLeftButtonDown({ Open-EvoDrawer "reminder" })
$KpiCardSchema.Add_MouseLeftButtonDown({ Open-EvoDrawer "schema" })
$KpiCardCausal.Add_MouseLeftButtonDown({ Open-EvoDrawer "causal" })
$BtnOpenEvoDrawer.Add_Click({ Open-EvoDrawer $script:evoDrawerTab })
$BtnCloseEvoDrawer.Add_Click({
  $EvoDrawer.Visibility = "Collapsed"; $EvoFooterBar.Visibility = "Visible"
  Update-ScrollBounds
  Snap-ToEdge $false $true
})

$miExpand.Add_Click({ Toggle-Panel })
$miSwitch.Add_Click({
  if ($CapsuleBorder.Visibility -eq "Visible") { Toggle-Panel }
  Set-ActiveMode $(if ($script:activeMode -eq "guard") { "evo" } else { "guard" }) $true
})
$miRefresh.Add_Click({ Refresh-Status $true; Refresh-EvoData $true })
$miExit.Add_Click({ $win.Close() })

[FsjSmoothDrag]::Attach($win, $CapsuleBorder, $edgeGap, [Action]{ Toggle-Panel })
[FsjSmoothDrag]::Attach($win, $PanelHeader, $edgeGap, $null)

$BtnCollapse.Add_Click({ Toggle-Panel })
$BtnCloseWin.Add_Click({ $win.Close() })
$BtnCloseLog.Add_Click({
  $LogDrawer.Visibility = "Collapsed"; $FooterBar.Visibility = "Visible"
  $script:openLogId = $null; $script:lastRenderKey = ""
  Update-ScrollBounds
  if ($script:lastData) { Render-Rows $script:lastData }
  Snap-ToEdge $false $true
})
$BtnCopyLog.Add_Click({ if ($script:rawLogCache) { try { [System.Windows.Clipboard]::SetText($script:rawLogCache) } catch {} } })

Apply-FontScale $script:fontSizeKey $false
Set-ActiveMode $script:activeMode $false
Set-EvoDrawerTab "schema"

function Save-VisualPng([System.Windows.UIElement]$el, [string]$outPath) {
  $win.UpdateLayout()
  $w = [int][Math]::Ceiling($el.ActualWidth + 36)
  $h = [int][Math]::Ceiling($el.ActualHeight + 36)
  if ($w -lt 10 -or $h -lt 10) { return }
  $rtb = New-Object System.Windows.Media.Imaging.RenderTargetBitmap($w, $h, 96, 96, [System.Windows.Media.PixelFormats]::Pbgra32)
  $dv = New-Object System.Windows.Media.DrawingVisual
  $dc = $dv.RenderOpen()
  $dc.DrawRectangle((Brush "#FF0F131B"), $null, (New-Object System.Windows.Rect(0, 0, $w, $h)))
  $vb = New-Object System.Windows.Media.VisualBrush($el)
  $vb.Stretch = "None"
  $dc.DrawRectangle($vb, $null, (New-Object System.Windows.Rect(18, 18, $el.ActualWidth, $el.ActualHeight)))
  $dc.Close()
  $rtb.Render($dv)
  $enc = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
  $enc.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($rtb))
  $fs = [System.IO.File]::Open($outPath, [System.IO.FileMode]::Create)
  $enc.Save($fs); $fs.Close()
}

if ($isCapture) {
  $win.Left = -2400; $win.Top = -2400
  $win.Add_ContentRendered({
    Refresh-Status $true
    Refresh-EvoData $true
    if ($CaptureCollapsed -ne "") {
      $CapsuleBorder.Visibility = "Visible"; $PanelBorder.Visibility = "Collapsed"
      Save-VisualPng $CapsuleBorder $CaptureCollapsed
    }
    if ($CaptureExpanded -ne "") {
      $CapsuleBorder.Visibility = "Collapsed"; $PanelBorder.Visibility = "Visible"
      Set-ActiveMode "guard" $false
      $LogDrawer.Visibility = "Collapsed"; $FooterBar.Visibility = "Visible"
      Save-VisualPng $PanelBorder $CaptureExpanded
    }
    if ($CaptureServiceLog -ne "") {
      # 写法「服务id=输出png」：离屏打开某项服务的日志抽屉并截图
      $svcId, $outPath = $CaptureServiceLog -split '=', 2
      $svc = @($script:lastData.services | Where-Object { $_.id -eq $svcId }) | Select-Object -First 1
      if ($svc -and $outPath) {
        $CapsuleBorder.Visibility = "Collapsed"; $PanelBorder.Visibility = "Visible"
        Set-ActiveMode "guard" $false
        $portTag = if ($svc.port) { " :$($svc.port)" } else { "" }
        $LogTitle.Text = "▾ $(ShortDisplayName $svc)$portTag · 最近 20 行日志"
        $logRes = Invoke-ApiJsonSync "GET" "/api/logs?name=$svcId&lines=20"
        $lines = if ($logRes -and $logRes.lines) { @($logRes.lines) } else { @() }
        Set-ColoredLogLines $lines (Get-EmptyLogNote $logRes)
        $FooterBar.Visibility = "Collapsed"; $LogDrawer.Visibility = "Visible"
        Save-VisualPng $PanelBorder $outPath
      }
    }
    if ($CaptureEvoMain -ne "") {
      $CapsuleBorder.Visibility = "Collapsed"; $PanelBorder.Visibility = "Visible"
      Set-ActiveMode "evo" $false
      $EvoDrawer.Visibility = "Collapsed"; $EvoFooterBar.Visibility = "Visible"
      Save-VisualPng $PanelBorder $CaptureEvoMain
    }
    if ($CaptureEvoSchema -ne "") {
      $CapsuleBorder.Visibility = "Collapsed"; $PanelBorder.Visibility = "Visible"
      Set-ActiveMode "evo" $false
      Set-EvoDrawerTab "schema"
      $EvoFooterBar.Visibility = "Collapsed"; $EvoDrawer.Visibility = "Visible"
      Save-VisualPng $PanelBorder $CaptureEvoSchema
    }
    if ($CaptureEvoCausal -ne "") {
      $CapsuleBorder.Visibility = "Collapsed"; $PanelBorder.Visibility = "Visible"
      Set-ActiveMode "evo" $false
      Set-EvoDrawerTab "causal"
      $EvoFooterBar.Visibility = "Collapsed"; $EvoDrawer.Visibility = "Visible"
      Save-VisualPng $PanelBorder $CaptureEvoCausal
    }
    if ($CaptureEvoReminder -ne "") {
      $CapsuleBorder.Visibility = "Collapsed"; $PanelBorder.Visibility = "Visible"
      Set-ActiveMode "evo" $false
      Set-EvoDrawerTab "reminder"
      $EvoFooterBar.Visibility = "Collapsed"; $EvoDrawer.Visibility = "Visible"
      Save-VisualPng $PanelBorder $CaptureEvoReminder
    }
    $win.Close()
  })
  [void]$win.ShowDialog()
  exit 0
}

# 40ms 非阻塞异步 HTTP 完成泵
$pumpTimer = New-Object System.Windows.Threading.DispatcherTimer
$pumpTimer.Interval = [TimeSpan]::FromMilliseconds(40)
$pumpTimer.Add_Tick({
  if ($script:asyncJobs.Count -eq 0) { return }
  for ($i = $script:asyncJobs.Count - 1; $i -ge 0; $i--) {
    $job = $script:asyncJobs[$i]
    if (-not $job.Task.IsCompleted) { continue }
    $script:asyncJobs.RemoveAt($i)
    $parsed = $null
    if (-not $job.Task.IsFaulted -and -not $job.Task.IsCanceled) {
      try {
        if ($job.Kind -eq "GET") { $raw = $job.Task.Result; if ($raw) { $parsed = ($raw | ConvertFrom-Json) } }
        else { $parsed = @{ ok = $true } }
      } catch { $parsed = $null }
    }
    if ($job.OnDone) { try { & $job.OnDone $parsed $job.State } catch {} }
  }
})

$script:tickCount = 0
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromSeconds(3)
$timer.Add_Tick({
  if ([FsjSmoothDrag]::IsDragging) { return }
  $script:tickCount += 1
  Refresh-Status $false
  if ($script:activeMode -eq "evo" -or ($script:tickCount % 3 -eq 0)) { Refresh-EvoData $false }
})
$win.Add_Loaded({
  $pumpTimer.Start()
  Refresh-Status $false
  Refresh-EvoData $false
  $timer.Start()
})
$win.Add_Closed({
  $timer.Stop(); $pumpTimer.Stop()
  if ($mutex) { try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {} }
})

[void]$win.ShowDialog()
