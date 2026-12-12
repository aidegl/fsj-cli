param(
  [string]$ApiUrl = "http://127.0.0.1:8799",
  [string]$ThemePath = "D:\Item\fsj-cli\config\svc-ui-theme.json",
  [string]$CaptureCollapsed = "",
  [string]$CaptureExpanded = "",
  [string]$CaptureAlertLog = "",
  [string]$CaptureEvoMain = "",
  [string]$CaptureEvoSchema = "",
  [string]$CaptureEvoCausal = "",
  [string]$DefaultEvoAgent = "061"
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

$isCapture = ($CaptureCollapsed -ne "" -or $CaptureExpanded -ne "" -or $CaptureAlertLog -ne "" -or $CaptureEvoMain -ne "" -or $CaptureEvoSchema -ne "" -or $CaptureEvoCausal -ne "")
$mutex = $null
if (-not $isCapture) {
  $createdNew = $false
  $mutex = New-Object System.Threading.Mutex($true, "Global\FSJ_SVC_FLOATING_HUD_V1", [ref]$createdNew)
  if (-not $createdNew) { exit 0 }
}

# 061 令狐霜 v2「东方克制暗色微磨砂」守护 + 进化观测双模 1:1 默认令牌
$theme = @{
  colors = @{
    capsuleBg           = "#EB151922"
    capsuleHoverBg      = "#F21B212D"
    capsuleBorder       = "#24F4EFE4"
    capsuleHoverBorder  = "#6BC49776"
    panelBg             = "#F0151922"
    panelBorder         = "#21F4EFE4"
    headerBg            = "#08F4EFE4"
    divider             = "#12F4EFE4"
    rowBg               = "#0CF4EFE4"
    rowBorder           = "#14F4EFE4"
    rowWarnBg           = "#12D99B43"
    rowWarnBorder       = "#47D99B43"
    rowErrBg            = "#17CF5B4E"
    rowErrBorder        = "#52CF5B4E"
    logBg               = "#F20D1017"
    textPrimary         = "#FFF4EFE4"
    textSecondary       = "#FFA8A298"
    textMuted           = "#FF706B63"
    textErrSoft         = "#FFE38B81"
    accentGold          = "#FFC49776"
    btnBg               = "#0EF4EFE4"
    btnHover            = "#1CF4EFE4"
    btnGoldBg           = "#33C49776"
    btnGoldBorder       = "#A6C49776"
    btnDangerBg         = "#3DCF5B4E"
    btnDangerHover      = "#61CF5B4E"
    lightGreen          = "#FF3FA88E"
    lightGreenGlow      = "#3D3FA88E"
    lightYellow         = "#FFD99B43"
    lightYellowGlow     = "#42D99B43"
    lightRed            = "#FFCF5B4E"
    lightRedGlow        = "#47CF5B4E"
    lightGray           = "#FF6E6A63"
    evoDot              = "#FFC49776"
    evoDotGlow          = "#47C49776"
    tabTrackBg          = "#0AF4EFE4"
    tabTrackBorder      = "#1AF4EFE4"
    tabActiveBg         = "#2EC49776"
    tabActiveBorder     = "#7AC49776"
    pillSelectedBg      = "#24C49776"
    pillSelectedBorder  = "#99C49776"
    scoreCardBorder     = "#3DC49776"
    tierL1Bar           = "#FF3FA88E"
    tierL2Bar           = "#FFC49776"
    tierL3Bar           = "#FFD99B43"
    confHighBar         = "#FF3FA88E"
    confMidBar          = "#FFD99B43"
    confLowBar          = "#FFCF5B4E"
    badgeRefutedBg      = "#2ECF5B4E"
    badgeRefutedBorder  = "#9ECF5B4E"
    badgeVerifiedBg     = "#293FA88E"
    badgeVerifiedBorder = "#9E3FA88E"
  }
  metrics = @{
    capsuleWidth       = 188
    capsuleHeight      = 36
    capsuleRadius      = 18
    dotSize            = 8
    evoDotSize         = 5
    panelWidth         = 388
    panelRadius        = 14
    cardHeight         = 60
    cardRadius         = 10
    drawerHeight       = 235
    drawerBottomRadius = 13
    edgeGap            = 12
    fontFamily         = "Noto Sans SC, Microsoft YaHei UI"
    serifFamily        = "Noto Serif SC, SimSun"
    monoFamily         = "JetBrains Mono, Cascadia Mono, Consolas"
  }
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
  } catch {}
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
    "a2a-bridge" { return "A2A 事件桥" }
    "dac-web"    { return "社区网页" }
    "dac-api"    { return "社区接口" }
    "chrome-cdp" { return "ChatGPT" }
    default      { return [string]$svc.label }
  }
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
        TextOptions.TextFormattingMode="Display">
  <Window.Resources>
    <Style x:Key="HudBtn" TargetType="Button">
      <Setter Property="Background" Value="$($theme.colors.btnBg)"/>
      <Setter Property="Foreground" Value="$($theme.colors.textSecondary)"/>
      <Setter Property="BorderBrush" Value="$($theme.colors.rowBorder)"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Height" Value="26"/>
      <Setter Property="Padding" Value="10,0"/>
      <Setter Property="FontSize" Value="11.5"/>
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
      <Setter Property="Height" Value="22"/>
      <Setter Property="Padding" Value="10,0"/>
      <Setter Property="FontSize" Value="11.5"/>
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
      <Setter Property="FontSize" Value="11.5"/>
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
      <Setter Property="Padding" Value="4,1"/>
      <Setter Property="FontSize" Value="11"/>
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
    <!-- 01. 收起态桌面贴边小胶囊（188 × 36px · r=18，零增宽，含暖麦金进化呼吸点） -->
    <Border x:Name="CapsuleBorder"
            Width="$($theme.metrics.capsuleWidth)"
            Height="$($theme.metrics.capsuleHeight)"
            Background="$($theme.colors.capsuleBg)"
            BorderBrush="$($theme.colors.capsuleBorder)"
            BorderThickness="1"
            CornerRadius="$($theme.metrics.capsuleRadius)"
            Padding="11,0,9,0"
            Cursor="Hand"
            CacheMode="BitmapCache">
      <Border.Effect>
        <DropShadowEffect BlurRadius="22" ShadowDepth="6" Opacity="0.44" Color="#05080F"/>
      </Border.Effect>
      <DockPanel LastChildFill="True" VerticalAlignment="Center">
        <StackPanel Orientation="Horizontal" VerticalAlignment="Center" DockPanel.Dock="Left">
          <Grid Width="15" Height="15" Margin="0,0,1,0" ToolTip="A2A 事件桥">
            <Ellipse x:Name="Halo0" Width="15" Height="15" Fill="$($theme.colors.lightGreenGlow)"/>
            <Ellipse x:Name="Dot0" Width="7" Height="7" Fill="$($theme.colors.lightGray)"/>
          </Grid>
          <Grid Width="15" Height="15" Margin="0,0,1,0" ToolTip="社区网页 :3000">
            <Ellipse x:Name="Halo1" Width="15" Height="15" Fill="$($theme.colors.lightGreenGlow)"/>
            <Ellipse x:Name="Dot1" Width="7" Height="7" Fill="$($theme.colors.lightGray)"/>
          </Grid>
          <Grid Width="15" Height="15" Margin="0,0,1,0" ToolTip="社区接口 :8790">
            <Ellipse x:Name="Halo2" Width="15" Height="15" Fill="$($theme.colors.lightGreenGlow)"/>
            <Ellipse x:Name="Dot2" Width="7" Height="7" Fill="$($theme.colors.lightGray)"/>
          </Grid>
          <Grid Width="15" Height="15" Margin="0,0,8,0" ToolTip="ChatGPT :9222">
            <Ellipse x:Name="Halo3" Width="15" Height="15" Fill="$($theme.colors.lightGreenGlow)"/>
            <Ellipse x:Name="Dot3" Width="7" Height="7" Fill="$($theme.colors.lightGray)"/>
          </Grid>
          <Border Width="1" Height="14" Background="$($theme.colors.divider)" Margin="0,0,6,0"/>
        </StackPanel>
        <StackPanel Orientation="Horizontal" VerticalAlignment="Center" HorizontalAlignment="Right">
          <TextBlock Text="A2A " Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11" VerticalAlignment="Center"/>
          <TextBlock x:Name="CapsuleQuota" Text="0/30" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11.5" FontWeight="SemiBold" VerticalAlignment="Center"/>
          <Grid x:Name="EvoDotBox" Width="11" Height="11" Margin="4,0,0,0" VerticalAlignment="Center" Visibility="Collapsed" ToolTip="有自进化记忆观测数据">
            <Ellipse x:Name="EvoHalo" Width="11" Height="11" Fill="$($theme.colors.evoDotGlow)"/>
            <Ellipse x:Name="EvoCore" Width="5" Height="5" Fill="$($theme.colors.evoDot)"/>
          </Grid>
          <TextBlock Text=" ▾" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10" VerticalAlignment="Center" Margin="1,0,0,0"/>
        </StackPanel>
      </DockPanel>
    </Border>

    <!-- 02/03. 展开态双模悬浮面板（388px 宽 · r=14 · 守护 | 进化切换） -->
    <Border x:Name="PanelBorder"
            Visibility="Collapsed"
            Width="$($theme.metrics.panelWidth)"
            Background="$($theme.colors.panelBg)"
            BorderBrush="$($theme.colors.panelBorder)"
            BorderThickness="1"
            CornerRadius="$($theme.metrics.panelRadius)"
            ClipToBounds="True"
            CacheMode="BitmapCache">
      <Border.Effect>
        <DropShadowEffect BlurRadius="32" ShadowDepth="10" Opacity="0.54" Color="#05080F"/>
      </Border.Effect>
      <StackPanel>
        <!-- 顶栏（可拖拽：守印 + 守护|进化双段切换 + 状态徽章 + 收起/关闭） -->
        <Border x:Name="PanelHeader" Background="$($theme.colors.headerBg)" BorderBrush="$($theme.colors.divider)" BorderThickness="0,0,0,1" Padding="14,10" Cursor="SizeAll">
          <DockPanel LastChildFill="False">
            <StackPanel Orientation="Horizontal" DockPanel.Dock="Left" VerticalAlignment="Center">
              <Border Width="22" Height="22" CornerRadius="6" Background="#1AC49776" BorderBrush="#66C49776" BorderThickness="1" Margin="0,0,8,0">
                <TextBlock Text="守" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.serifFamily)" FontSize="12" FontWeight="SemiBold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
              </Border>
              <!-- 守护 | 进化 双段切换胶囊 -->
              <Border Background="$($theme.colors.tabTrackBg)" BorderBrush="$($theme.colors.tabTrackBorder)" BorderThickness="1" CornerRadius="8" Padding="2">
                <StackPanel Orientation="Horizontal">
                  <Button x:Name="TabGuard" Content="守护" Style="{StaticResource ModeTabBtn}"/>
                  <Button x:Name="TabEvo"   Content="进化" Style="{StaticResource ModeTabBtn}"/>
                </StackPanel>
              </Border>
            </StackPanel>
            <StackPanel Orientation="Horizontal" DockPanel.Dock="Right" VerticalAlignment="Center">
              <Border x:Name="HeaderBadge" Background="#213FA88E" BorderBrush="#4D3FA88E" BorderThickness="1" CornerRadius="10" Padding="8,2" Margin="0,0,7,0" VerticalAlignment="Center">
                <TextBlock x:Name="HeaderBadgeText" Text="• 4/4 在线" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5" FontWeight="SemiBold"/>
              </Border>
              <Button x:Name="BtnCollapse" Content="—" Style="{StaticResource HudBtn}" Width="24" Height="24" Padding="0" FontSize="11" Margin="0,0,5,0" ToolTip="收起为桌面胶囊"/>
              <Button x:Name="BtnCloseWin" Content="×" Style="{StaticResource StopBtn}" Width="24" Height="24" Padding="0" FontSize="12" ToolTip="关闭悬浮小条（不影响后台服务）"/>
            </StackPanel>
          </DockPanel>
        </Border>

        <!-- ============ 模式 A：服务守护视图 ============ -->
        <StackPanel x:Name="GuardView" Visibility="Visible">
          <StackPanel x:Name="RowsHost" Margin="14,12,14,4"/>

          <Border x:Name="FooterBar" BorderBrush="$($theme.colors.divider)" BorderThickness="0,1,0,0" Height="41" Padding="14,0">
            <DockPanel LastChildFill="False" VerticalAlignment="Center">
              <TextBlock Text="▸ 点击服务「日志」展开最近 20 行" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" VerticalAlignment="Center" DockPanel.Dock="Left"/>
              <TextBlock x:Name="FooterTime" Text="--:-- 巡检" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11" VerticalAlignment="Center" DockPanel.Dock="Right"/>
            </DockPanel>
          </Border>

          <Border x:Name="LogDrawer" Visibility="Collapsed" Background="$($theme.colors.logBg)" BorderBrush="$($theme.colors.divider)" BorderThickness="0,1,0,0" CornerRadius="0,0,13,13" Height="235" Padding="14,10,14,10">
            <DockPanel LastChildFill="True">
              <DockPanel DockPanel.Dock="Top" LastChildFill="False" Margin="0,0,0,8">
                <TextBlock x:Name="LogTitle" Text="▾ 最近 20 行日志" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5" FontWeight="SemiBold" DockPanel.Dock="Left" VerticalAlignment="Center"/>
                <StackPanel Orientation="Horizontal" DockPanel.Dock="Right" VerticalAlignment="Center">
                  <Button x:Name="BtnCopyLog" Content="复制" Style="{StaticResource GhostLinkBtn}" Margin="0,0,4,0"/>
                  <Button x:Name="BtnCloseLog" Content="收起" Style="{StaticResource GhostLinkBtn}"/>
                </StackPanel>
              </DockPanel>
              <ScrollViewer VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Auto">
                <TextBlock x:Name="LogText" FontFamily="$($theme.metrics.monoFamily)" FontSize="10.5" LineHeight="17" TextWrapping="NoWrap"/>
              </ScrollViewer>
            </DockPanel>
          </Border>
        </StackPanel>

        <!-- ============ 模式 B：自进化 SQLite 观测视图（1:1 对齐 Figma 226:2） ============ -->
        <StackPanel x:Name="EvoView" Visibility="Collapsed">
          <StackPanel Margin="14,10,14,10">
            <!-- Agent 切换药丸行 -->
            <WrapPanel x:Name="EvoAgentsHost" Margin="0,0,0,8"/>

            <!-- 控熵总分顶卡 -->
            <Border Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.scoreCardBorder)" BorderThickness="1" CornerRadius="10" Padding="12,9" Margin="0,0,0,8">
              <DockPanel LastChildFill="False">
                <StackPanel DockPanel.Dock="Left">
                  <TextBlock Text="控熵总分" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11"/>
                  <StackPanel Orientation="Horizontal" Margin="0,2,0,0" VerticalAlignment="Center">
                    <TextBlock x:Name="EvoScoreVal" Text="--" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.monoFamily)" FontSize="22" FontWeight="Bold" VerticalAlignment="Bottom"/>
                    <TextBlock Text=" / 100" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11.5" VerticalAlignment="Bottom" Margin="2,0,8,3"/>
                    <Border x:Name="EvoScoreBadge" Background="#213FA88E" BorderBrush="#4D3FA88E" BorderThickness="1" CornerRadius="9" Padding="7,1" VerticalAlignment="Center">
                      <TextBlock x:Name="EvoScoreBadgeText" Text="加载中" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10" FontWeight="SemiBold"/>
                    </Border>
                  </StackPanel>
                </StackPanel>
                <StackPanel DockPanel.Dock="Right" HorizontalAlignment="Right" VerticalAlignment="Center">
                  <TextBlock Text="本地 SQLite + FTS5" Foreground="$($theme.colors.textPrimary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11.5" FontWeight="SemiBold" HorizontalAlignment="Right"/>
                  <TextBlock x:Name="EvoScoreSub" Text="只读聚合 · 0 Token" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5" HorizontalAlignment="Right" Margin="0,4,0,0"/>
                </StackPanel>
              </DockPanel>
            </Border>

            <!-- 2×2 紧凑指标卡（间距 8px，圆角 10px） -->
            <Grid Margin="0,0,0,8">
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="8"/>
                <ColumnDefinition Width="*"/>
              </Grid.ColumnDefinitions>
              <Grid.RowDefinitions>
                <RowDefinition Height="68"/>
                <RowDefinition Height="8"/>
                <RowDefinition Height="68"/>
              </Grid.RowDefinitions>

              <!-- 卡 1：Schema 规范度 -->
              <Border x:Name="KpiCardSchema" Grid.Row="0" Grid.Column="0" Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,6" Cursor="Hand" ToolTip="点击展开 Schema 字段与置信度抽屉">
                <StackPanel VerticalAlignment="Center">
                  <TextBlock Text="Schema 规范度" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5"/>
                  <TextBlock x:Name="KpiSchemaVal" Text="--%" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.monoFamily)" FontSize="16" FontWeight="Bold" Margin="0,1,0,1"/>
                  <TextBlock x:Name="KpiSchemaSub" Text="-- 字段 · -- 废弃" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10"/>
                </StackPanel>
              </Border>

              <!-- 卡 2：搜索策略多样性 -->
              <Border Grid.Row="0" Grid.Column="2" Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,6">
                <StackPanel VerticalAlignment="Center">
                  <TextBlock Text="搜索策略多样性" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5"/>
                  <TextBlock x:Name="KpiStratVal" Text="-- bit" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.monoFamily)" FontSize="16" FontWeight="Bold" Margin="0,1,0,1"/>
                  <TextBlock x:Name="KpiStratSub" Text="FTS / 短词 / SQL / Dify" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10"/>
                </StackPanel>
              </Border>

              <!-- 卡 3：因果链 · 证伪比 -->
              <Border x:Name="KpiCardCausal" Grid.Row="2" Grid.Column="0" Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,6" Cursor="Hand" ToolTip="点击展开因果链（证伪/验证）抽屉">
                <StackPanel VerticalAlignment="Center">
                  <TextBlock Text="因果链 · 证伪比" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5"/>
                  <StackPanel Orientation="Horizontal" Margin="0,1,0,1">
                    <TextBlock x:Name="KpiCausalRej" Text="0" Foreground="$($theme.colors.lightYellow)" FontFamily="$($theme.metrics.monoFamily)" FontSize="16" FontWeight="Bold"/>
                    <TextBlock x:Name="KpiCausalTot" Text=" / 0" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="14" VerticalAlignment="Bottom" Margin="1,0,0,1"/>
                  </StackPanel>
                  <TextBlock x:Name="KpiCausalSub" Text="-- 证伪" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10"/>
                </StackPanel>
              </Border>

              <!-- 卡 4：活档对账状态 -->
              <Border Grid.Row="2" Grid.Column="2" Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,6">
                <StackPanel VerticalAlignment="Center">
                  <TextBlock Text="活档对账状态" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5"/>
                  <TextBlock x:Name="KpiDocsVal" Text="-- / --" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.monoFamily)" FontSize="16" FontWeight="Bold" Margin="0,1,0,1"/>
                  <TextBlock x:Name="KpiDocsSub" Text="等待对账" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10"/>
                </StackPanel>
              </Border>
            </Grid>

            <!-- Schema 层级占比细条卡 -->
            <Border Background="$($theme.colors.rowBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="10" Padding="11,8">
              <StackPanel>
                <DockPanel LastChildFill="False" Margin="0,0,0,6">
                  <TextBlock x:Name="TierTitle" Text="Schema 层级占比（共 -- 字段）" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5" DockPanel.Dock="Left"/>
                  <TextBlock x:Name="TierRight" Text="映射 -- 条" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10" DockPanel.Dock="Right"/>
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
                  <TextBlock x:Name="LegL1" Text="L1 锁死 --" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10" Margin="0,0,14,0"/>
                  <Ellipse Width="6" Height="6" Fill="$($theme.colors.tierL2Bar)" Margin="0,0,5,0" VerticalAlignment="Center"/>
                  <TextBlock x:Name="LegL2" Text="L2 自治 --" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10" Margin="0,0,14,0"/>
                  <Ellipse Width="6" Height="6" Fill="$($theme.colors.tierL3Bar)" Margin="0,0,5,0" VerticalAlignment="Center"/>
                  <TextBlock x:Name="LegL3" Text="L3 实验 --" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10"/>
                </StackPanel>
              </StackPanel>
            </Border>
          </StackPanel>

          <!-- 进化视图常态底栏（点击展开 235px 下钻抽屉） -->
          <Border x:Name="EvoFooterBar" BorderBrush="$($theme.colors.divider)" BorderThickness="0,1,0,0" Height="41" Padding="14,0" Cursor="Hand" Background="Transparent">
            <DockPanel LastChildFill="False" VerticalAlignment="Center">
              <TextBlock Text="▸ 展开下钻抽屉：Schema 置信度 / 因果链" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" VerticalAlignment="Center" DockPanel.Dock="Left"/>
              <TextBlock x:Name="EvoFooterTime" Text="--:-- 同步" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11" VerticalAlignment="Center" DockPanel.Dock="Right"/>
            </DockPanel>
          </Border>

          <!-- 进化视图 235px 深墨下钻抽屉（底角 r=13 · 双切 Schema 字段与置信度 / 因果链） -->
          <Border x:Name="EvoDrawer" Visibility="Collapsed" Background="$($theme.colors.logBg)" BorderBrush="$($theme.colors.divider)" BorderThickness="0,1,0,0" CornerRadius="0,0,13,13" Height="235" Padding="14,10,14,10">
            <DockPanel LastChildFill="True">
              <DockPanel DockPanel.Dock="Top" LastChildFill="False" Margin="0,0,0,8">
                <StackPanel Orientation="Horizontal" DockPanel.Dock="Left">
                  <Button x:Name="EvoTabSchema" Content="Schema 字段与置信度" Style="{StaticResource DrawerTabBtn}" Margin="0,0,14,0"/>
                  <Button x:Name="EvoTabCausal" Content="因果链（证伪/验证）" Style="{StaticResource DrawerTabBtn}"/>
                </StackPanel>
                <Button x:Name="BtnCloseEvoDrawer" Content="收起" Style="{StaticResource GhostLinkBtn}" DockPanel.Dock="Right" VerticalAlignment="Top"/>
              </DockPanel>

              <!-- 抽屉切页 A：Schema 字段与置信度 -->
              <DockPanel x:Name="EvoSchemaPane" Visibility="Visible" LastChildFill="True">
                <Grid DockPanel.Dock="Top" Margin="0,0,10,5">
                  <Grid.ColumnDefinitions>
                    <ColumnDefinition Width="170"/>
                    <ColumnDefinition Width="74"/>
                    <ColumnDefinition Width="*"/>
                  </Grid.ColumnDefinitions>
                  <TextBlock Grid.Column="0" Text="字段名" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10"/>
                  <TextBlock Grid.Column="1" Text="层级 · 来源" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10"/>
                  <TextBlock Grid.Column="2" Text="置信度" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10" HorizontalAlignment="Right"/>
                </Grid>
                <TextBlock DockPanel.Dock="Bottom" Text="高 ≥80% 玉绿 · 中 50–79% 琥珀 · 低 &lt;50% 朱砂（公式实算）" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="9.5" Margin="0,2,0,0"/>
                <ScrollViewer VerticalScrollBarVisibility="Auto" Margin="0,0,0,6">
                  <StackPanel x:Name="EvoSchemaList" Margin="0,0,8,0"/>
                </ScrollViewer>
              </DockPanel>

              <!-- 抽屉切页 B：因果链（证伪/验证） -->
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
$PanelBorder     = $win.FindName("PanelBorder")
$PanelHeader     = $win.FindName("PanelHeader")
$CapsuleQuota    = $win.FindName("CapsuleQuota")
$EvoDotBox       = $win.FindName("EvoDotBox")
$EvoHalo         = $win.FindName("EvoHalo")
$HeaderBadge     = $win.FindName("HeaderBadge")
$HeaderBadgeText = $win.FindName("HeaderBadgeText")
$TabGuard        = $win.FindName("TabGuard")
$TabEvo          = $win.FindName("TabEvo")
$GuardView       = $win.FindName("GuardView")
$EvoView         = $win.FindName("EvoView")
$FooterBar       = $win.FindName("FooterBar")
$FooterTime      = $win.FindName("FooterTime")
$RowsHost        = $win.FindName("RowsHost")
$LogDrawer       = $win.FindName("LogDrawer")
$LogTitle        = $win.FindName("LogTitle")
$LogText         = $win.FindName("LogText")
$BtnCollapse     = $win.FindName("BtnCollapse")
$BtnCloseWin     = $win.FindName("BtnCloseWin")
$BtnCopyLog      = $win.FindName("BtnCopyLog")
$BtnCloseLog     = $win.FindName("BtnCloseLog")

# 进化视图控件
$EvoAgentsHost     = $win.FindName("EvoAgentsHost")
$EvoScoreVal       = $win.FindName("EvoScoreVal")
$EvoScoreBadge     = $win.FindName("EvoScoreBadge")
$EvoScoreBadgeText = $win.FindName("EvoScoreBadgeText")
$EvoScoreSub       = $win.FindName("EvoScoreSub")
$KpiCardSchema     = $win.FindName("KpiCardSchema")
$KpiCardCausal     = $win.FindName("KpiCardCausal")
$KpiSchemaVal      = $win.FindName("KpiSchemaVal")
$KpiSchemaSub      = $win.FindName("KpiSchemaSub")
$KpiStratVal       = $win.FindName("KpiStratVal")
$KpiStratSub       = $win.FindName("KpiStratSub")
$KpiCausalRej      = $win.FindName("KpiCausalRej")
$KpiCausalTot      = $win.FindName("KpiCausalTot")
$KpiCausalSub      = $win.FindName("KpiCausalSub")
$KpiDocsVal        = $win.FindName("KpiDocsVal")
$KpiDocsSub        = $win.FindName("KpiDocsSub")
$TierTitle         = $win.FindName("TierTitle")
$TierRight         = $win.FindName("TierRight")
$TierCol1          = $win.FindName("TierCol1")
$TierCol2          = $win.FindName("TierCol2")
$TierCol3          = $win.FindName("TierCol3")
$LegL1             = $win.FindName("LegL1")
$LegL2             = $win.FindName("LegL2")
$LegL3             = $win.FindName("LegL3")
$EvoFooterBar      = $win.FindName("EvoFooterBar")
$EvoFooterTime     = $win.FindName("EvoFooterTime")
$EvoDrawer         = $win.FindName("EvoDrawer")
$EvoTabSchema      = $win.FindName("EvoTabSchema")
$EvoTabCausal      = $win.FindName("EvoTabCausal")
$BtnCloseEvoDrawer = $win.FindName("BtnCloseEvoDrawer")
$EvoSchemaPane     = $win.FindName("EvoSchemaPane")
$EvoSchemaList     = $win.FindName("EvoSchemaList")
$EvoCausalPane     = $win.FindName("EvoCausalPane")
$EvoCausalList     = $win.FindName("EvoCausalList")

$Dots  = @($win.FindName("Dot0"),  $win.FindName("Dot1"),  $win.FindName("Dot2"),  $win.FindName("Dot3"))
$Halos = @($win.FindName("Halo0"), $win.FindName("Halo1"), $win.FindName("Halo2"), $win.FindName("Halo3"))

# Shift-left UI Automation 标识绑定（供 .NET UIAutomationClient / FlaUI 稳定定位，契约见 docs/svc-ui-automation-ids.md）
function Set-Aid($el, [string]$aid) {
  if ($null -ne $el -and $aid) {
    [System.Windows.Automation.AutomationProperties]::SetAutomationId($el, $aid)
  }
}
Set-Aid $win               "FsjHud.Window"
Set-Aid $CapsuleQuota      "FsjHud.Capsule.Quota"
Set-Aid $TabGuard          "FsjHud.Header.TabGuard"
Set-Aid $TabEvo            "FsjHud.Header.TabEvo"
Set-Aid $HeaderBadgeText   "FsjHud.Header.Badge"
Set-Aid $BtnCollapse       "FsjHud.Header.BtnCollapse"
Set-Aid $BtnCloseWin       "FsjHud.Header.BtnClose"
Set-Aid $FooterTime        "FsjHud.Guard.FooterTime"
Set-Aid $LogTitle          "FsjHud.Guard.LogTitle"
Set-Aid $LogText           "FsjHud.Guard.LogText"
Set-Aid $BtnCopyLog        "FsjHud.Guard.BtnCopyLog"
Set-Aid $BtnCloseLog       "FsjHud.Guard.BtnCloseLog"
Set-Aid $EvoScoreVal       "FsjHud.Evo.ScoreVal"
Set-Aid $EvoScoreBadgeText "FsjHud.Evo.ScoreBadge"
Set-Aid $EvoScoreSub       "FsjHud.Evo.ScoreSub"
Set-Aid $KpiSchemaVal      "FsjHud.Evo.Kpi.SchemaVal"
Set-Aid $KpiSchemaSub      "FsjHud.Evo.Kpi.SchemaSub"
Set-Aid $KpiStratVal       "FsjHud.Evo.Kpi.StrategyVal"
Set-Aid $KpiStratSub       "FsjHud.Evo.Kpi.StrategySub"
Set-Aid $KpiCausalRej      "FsjHud.Evo.Kpi.CausalRej"
Set-Aid $KpiCausalTot      "FsjHud.Evo.Kpi.CausalTot"
Set-Aid $KpiCausalSub      "FsjHud.Evo.Kpi.CausalSub"
Set-Aid $KpiDocsVal        "FsjHud.Evo.Kpi.DocsVal"
Set-Aid $KpiDocsSub        "FsjHud.Evo.Kpi.DocsSub"
Set-Aid $TierTitle         "FsjHud.Evo.TierTitle"
Set-Aid $TierRight         "FsjHud.Evo.TierRight"
Set-Aid $EvoFooterTime     "FsjHud.Evo.FooterTime"
Set-Aid $EvoTabSchema      "FsjHud.Evo.Drawer.TabSchema"
Set-Aid $EvoTabCausal      "FsjHud.Evo.Drawer.TabCausal"
Set-Aid $BtnCloseEvoDrawer "FsjHud.Evo.Drawer.BtnClose"

# 右键菜单
$ctx = New-Object System.Windows.Controls.ContextMenu
$miExpand  = New-Object System.Windows.Controls.MenuItem; $miExpand.Header  = "展开 / 收起面板"
$miSwitch  = New-Object System.Windows.Controls.MenuItem; $miSwitch.Header  = "切换 守护 / 进化 视图"
$miRefresh = New-Object System.Windows.Controls.MenuItem; $miRefresh.Header = "立即巡检刷新"
$miExit    = New-Object System.Windows.Controls.MenuItem; $miExit.Header    = "退出 FSJ 守护悬浮条"
[void]$ctx.Items.Add($miExpand); [void]$ctx.Items.Add($miSwitch); [void]$ctx.Items.Add($miRefresh); [void]$ctx.Items.Add($miExit)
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
$win.Left = $wa.Right - ($theme.metrics.capsuleWidth + 28 + $edgeGap)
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

function Start-AsyncGet([string]$path, [scriptblock]$onDone) {
  try {
    $task = $http.GetStringAsync("$ApiUrl$path")
    [void]$script:asyncJobs.Add(@{ Kind = "GET"; Task = $task; OnDone = $onDone })
  } catch { if ($onDone) { & $onDone $null } }
}
function Start-AsyncPost([string]$path, $bodyObj, [scriptblock]$onDone) {
  try {
    $json = ($bodyObj | ConvertTo-Json -Compress)
    $content = New-Object System.Net.Http.StringContent($json, [System.Text.Encoding]::UTF8, "application/json")
    $task = $http.PostAsync("$ApiUrl$path", $content)
    [void]$script:asyncJobs.Add(@{ Kind = "POST"; Task = $task; OnDone = $onDone })
  } catch { if ($onDone) { & $onDone $null } }
}

$script:activeMode = "guard"      # "guard" | "evo"
$script:lastData = $null
$script:lastRenderKey = ""
$script:openLogId = $null
$script:rawLogCache = ""
$script:evoAgents = @()
$script:evoAgentsKey = ""
$script:selectedEvoAgent = $DefaultEvoAgent
$script:lastEvoData = $null
$script:evoDrawerTab = "schema"   # "schema" | "causal"

function Snap-ToEdge([bool]$magneticEdge = $false, [bool]$animate = $true) {
  [FsjSmoothDrag]::SnapToEdge($win, $edgeGap, $magneticEdge, ($animate -and -not $isCapture))
}

function Update-HeaderBadge {
  if ($script:activeMode -eq "evo") {
    $HeaderBadge.Background = Brush "#213FA88E"
    $HeaderBadge.BorderBrush = Brush "#4D3FA88E"
    $HeaderBadgeText.Foreground = Brush $theme.colors.lightGreen
    $HeaderBadgeText.Text = "• M2 运行中"
    return
  }
  $data = $script:lastData
  if (-not $data) { return }
  if ($data.summary.down -eq 0 -and $data.summary.warning -eq 0) {
    $HeaderBadge.Background = Brush "#213FA88E"
    $HeaderBadge.BorderBrush = Brush "#4D3FA88E"
    $HeaderBadgeText.Foreground = Brush $theme.colors.lightGreen
    $HeaderBadgeText.Text = "• $($data.summary.healthy)/$($data.summary.total) 在线"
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

function Set-ActiveMode([string]$mode) {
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
  Update-HeaderBadge
  Snap-ToEdge $false $false
}

function Set-EvoDrawerTab([string]$tab) {
  $script:evoDrawerTab = $tab
  if ($tab -eq "schema") {
    $EvoTabSchema.Foreground = Brush $theme.colors.accentGold
    $EvoTabSchema.BorderBrush = Brush $theme.colors.accentGold
    $EvoTabCausal.Foreground = Brush $theme.colors.textSecondary
    $EvoTabCausal.BorderBrush = [System.Windows.Media.Brushes]::Transparent
    $EvoSchemaPane.Visibility = "Visible"
    $EvoCausalPane.Visibility = "Collapsed"
  } else {
    $EvoTabCausal.Foreground = Brush $theme.colors.accentGold
    $EvoTabCausal.BorderBrush = Brush $theme.colors.accentGold
    $EvoTabSchema.Foreground = Brush $theme.colors.textSecondary
    $EvoTabSchema.BorderBrush = [System.Windows.Media.Brushes]::Transparent
    $EvoSchemaPane.Visibility = "Collapsed"
    $EvoCausalPane.Visibility = "Visible"
  }
}

function Open-EvoDrawer([string]$tab = "schema") {
  Set-EvoDrawerTab $tab
  $EvoFooterBar.Visibility = "Collapsed"
  $EvoDrawer.Visibility = "Visible"
  Snap-ToEdge $false $true
}

function Render-EvoAgents {
  $EvoAgentsHost.Children.Clear()
  $list = if ($script:evoAgents -and $script:evoAgents.Count -gt 0) { $script:evoAgents } else { @([PSCustomObject]@{ id = "061"; label = "061 令狐霜"; exists = $true }) }
  foreach ($ag in $list) {
    $sel = ([string]$ag.id -eq $script:selectedEvoAgent)
    $btn = New-Object System.Windows.Controls.Button
    Set-Aid $btn "FsjHud.Evo.AgentPill.$($ag.id)"
    $btn.Cursor = "Hand"
    $btn.Margin = New-Object System.Windows.Thickness(0, 0, 6, 4)
    $btn.Tag = [string]$ag.id
    $btn.Background = if ($sel) { Brush $theme.colors.pillSelectedBg } else { Brush $theme.colors.btnBg }
    $btn.BorderBrush = if ($sel) { Brush $theme.colors.pillSelectedBorder } else { Brush $theme.colors.rowBorder }
    $btn.BorderThickness = New-Object System.Windows.Thickness(1)

    $sp = New-Object System.Windows.Controls.StackPanel
    $sp.Orientation = "Horizontal"
    $sp.VerticalAlignment = "Center"
    if ($sel) {
      $d = New-Object System.Windows.Shapes.Ellipse
      $d.Width = 6; $d.Height = 6
      $d.Fill = Brush $theme.colors.lightGreen
      $d.Margin = New-Object System.Windows.Thickness(0, 0, 5, 0)
      $d.VerticalAlignment = "Center"
      [void]$sp.Children.Add($d)
    }
    $t = New-Object System.Windows.Controls.TextBlock
    $t.Text = [string]$ag.label
    $t.Foreground = if ($sel) { Brush $theme.colors.textPrimary } else { Brush $theme.colors.textSecondary }
    $t.FontFamily = $theme.metrics.fontFamily
    $t.FontSize = 11
    $t.FontWeight = if ($sel) { "SemiBold" } else { "Normal" }
    [void]$sp.Children.Add($t)

    $tpl = New-Object System.Windows.Controls.ControlTemplate([System.Windows.Controls.Button])
    $bdFactory = New-Object System.Windows.FrameworkElementFactory([System.Windows.Controls.Border])
    $bdFactory.SetValue([System.Windows.Controls.Border]::CornerRadiusProperty, (New-Object System.Windows.CornerRadius(12)))
    $bdFactory.SetValue([System.Windows.Controls.Border]::PaddingProperty, (New-Object System.Windows.Thickness(9, 3, 9, 3)))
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
      Render-EvoAgents
      Refresh-EvoData $true
    })
    [void]$EvoAgentsHost.Children.Add($btn)
  }
}

function Render-EvoOverview($ov) {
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

  # 控熵总分顶卡
  $sc = [int]$ov.entropy_score
  $EvoScoreVal.Text = "$sc"
  if ($sc -ge 80) {
    $EvoScoreVal.Foreground = Brush $theme.colors.lightGreen
    $EvoScoreBadge.Background = Brush "#213FA88E"; $EvoScoreBadge.BorderBrush = Brush "#4D3FA88E"
    $EvoScoreBadgeText.Foreground = Brush $theme.colors.lightGreen; $EvoScoreBadgeText.Text = "稳态 · 优"
  } elseif ($sc -ge 60) {
    $EvoScoreVal.Foreground = Brush $theme.colors.accentGold
    $EvoScoreBadge.Background = Brush "#24C49776"; $EvoScoreBadge.BorderBrush = Brush "#66C49776"
    $EvoScoreBadgeText.Foreground = Brush $theme.colors.accentGold; $EvoScoreBadgeText.Text = "进化 · 良"
  } else {
    $EvoScoreVal.Foreground = Brush $theme.colors.lightYellow
    $EvoScoreBadge.Background = Brush "#26D99B43"; $EvoScoreBadge.BorderBrush = Brush "#66D99B43"
    $EvoScoreBadgeText.Foreground = Brush $theme.colors.lightYellow; $EvoScoreBadgeText.Text = "待收敛"
  }
  $diffTxt = if ($null -eq $ov.docs.reconcile_diff) { "只读模式" } elseif ($ov.docs.reconcile_diff -eq 0) { "0 差集 · 对齐" } else { "$($ov.docs.reconcile_diff) 差集待修" }
  $EvoScoreSub.Text = "$diffTxt · v$($ov.schema_version)"

  # 2x2 指标卡
  $KpiSchemaVal.Text = "$($ov.schema_norm_pct)%"
  $KpiSchemaSub.Text = "$($ov.tiers.total) 字段 · $($ov.tiers.deprecated) 废弃 · 均置信 $([Math]::Round($ov.avg_confidence * 100))%"

  $KpiStratVal.Text = ("{0:0.00} bit" -f [double]$ov.search_strategies.shannon_entropy)
  $KpiStratSub.Text = "FTS $($ov.search_strategies.fts5) / 短词 $($ov.search_strategies.short_like) / SQL $($ov.search_strategies.l2_sql) / Dify $($ov.search_strategies.dify)"

  $KpiCausalRej.Text = "$($ov.causal.rejected)"
  $KpiCausalTot.Text = " / $($ov.causal.total)"
  $rejPct = if ($null -ne $ov.causal.falsification_rate) { [Math]::Round([double]$ov.causal.falsification_rate * 100) } else { 0 }
  $m2Ok = if ($ov.causal.rejected -ge 3) { " · M2 达标" } else { "" }
  $KpiCausalSub.Text = "$rejPct% 证伪$m2Ok"

  $diskN = if ($null -ne $ov.docs.disk_count) { $ov.docs.disk_count } else { $ov.docs.total }
  $KpiDocsVal.Text = "$($ov.docs.total) / $diskN"
  $KpiDocsSub.Text = if ($ov.docs.reconcile_diff -eq 0) { "0 差集 · 全部对齐" } elseif ($null -eq $ov.docs.reconcile_diff) { "已索引 $($ov.docs.verified) 篇" } else { "发现 $($ov.docs.reconcile_diff) 处差异" }

  # Schema 层级占比细条
  $tTot = [Math]::Max(1, [int]$ov.tiers.total)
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

  # 抽屉切页 A：Schema 字段与置信度（优先展示 L3 实验 + L2 业务 + 带映射/高频 L1）
  $EvoSchemaList.Children.Clear()
  $orderedFields = @($ov.fields | Sort-Object @{ Expression = { switch ($_.tier) { "L3_exp" { 0 } "L2_biz" { 1 } default { 2 } } } }, @{ Expression = { -$_.confidence } })
  foreach ($f in ($orderedFields | Select-Object -First 24)) {
    $row = New-Object System.Windows.Controls.Border
    $row.BorderBrush = Brush $theme.colors.divider
    $row.BorderThickness = New-Object System.Windows.Thickness(0, 0, 0, 1)
    $row.Padding = New-Object System.Windows.Thickness(0, 5, 0, 5)

    $grid = New-Object System.Windows.Controls.Grid
    $c0 = New-Object System.Windows.Controls.ColumnDefinition; $c0.Width = New-Object System.Windows.GridLength(170)
    $c1 = New-Object System.Windows.Controls.ColumnDefinition; $c1.Width = New-Object System.Windows.GridLength(74)
    $c2 = New-Object System.Windows.Controls.ColumnDefinition; $c2.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
    [void]$grid.ColumnDefinitions.Add($c0); [void]$grid.ColumnDefinitions.Add($c1); [void]$grid.ColumnDefinitions.Add($c2)

    $nameTxt = New-Object System.Windows.Controls.TextBlock
    $aliasTag = if ($f.canonical_key) { " →$($f.canonical_key)" } else { "" }
    $nameTxt.Text = "$($f.table_name).$($f.column_name)$aliasTag"
    $nameTxt.ToolTip = "$($f.table_name).$($f.column_name) [$($f.tier) / $($f.origin)]$aliasTag"
    $nameTxt.Foreground = Brush $theme.colors.textPrimary
    $nameTxt.FontFamily = $theme.metrics.monoFamily
    $nameTxt.FontSize = 10.5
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
    $pillTxt.FontSize = 9.5
    $pill.Child = $pillTxt
    [System.Windows.Controls.Grid]::SetColumn($pill, 1)
    [void]$grid.Children.Add($pill)

    $confPct = [int][Math]::Round([double]$f.confidence * 100)
    $barColor = if ($confPct -ge 80) { Brush $theme.colors.confHighBar } elseif ($confPct -ge 50) { Brush $theme.colors.confMidBar } else { Brush $theme.colors.confLowBar }
    $cRight = New-Object System.Windows.Controls.StackPanel
    $cRight.Orientation = "Horizontal"
    $cRight.HorizontalAlignment = "Right"
    $cRight.VerticalAlignment = "Center"
    $barTrack = New-Object System.Windows.Controls.Border
    $barTrack.Width = 44; $barTrack.Height = 4
    $barTrack.CornerRadius = New-Object System.Windows.CornerRadius(2)
    $barTrack.Background = Brush "#1AF4EFE4"
    $barTrack.VerticalAlignment = "Center"
    $barTrack.Margin = New-Object System.Windows.Thickness(0, 0, 6, 0)
    $barFill = New-Object System.Windows.Controls.Border
    $barFill.Width = [Math]::Max(3, [Math]::Round(44.0 * $confPct / 100.0))
    $barFill.Height = 4
    $barFill.CornerRadius = New-Object System.Windows.CornerRadius(2)
    $barFill.HorizontalAlignment = "Left"
    $barFill.Background = $barColor
    $barTrack.Child = $barFill
    $pctTxt = New-Object System.Windows.Controls.TextBlock
    Set-Aid $nameTxt "FsjHud.Evo.SchemaField.$($f.table_name).$($f.column_name)"
    Set-Aid $pctTxt  "FsjHud.Evo.SchemaConf.$($f.table_name).$($f.column_name)"
    $pctTxt.Text = "$confPct%"
    $pctTxt.Width = 32
    $pctTxt.TextAlignment = "Right"
    $pctTxt.Foreground = $barColor
    $pctTxt.FontFamily = $theme.metrics.monoFamily
    $pctTxt.FontSize = 10
    [void]$cRight.Children.Add($barTrack); [void]$cRight.Children.Add($pctTxt)
    [System.Windows.Controls.Grid]::SetColumn($cRight, 2)
    [void]$grid.Children.Add($cRight)

    $row.Child = $grid
    [void]$EvoSchemaList.Children.Add($row)
  }

  # 抽屉切页 B：因果链（证伪 / 验证）
  $EvoCausalList.Children.Clear()
  if (-not $ov.causal.items -or $ov.causal.items.Count -eq 0) {
    $empty = New-Object System.Windows.Controls.TextBlock
    $empty.Text = "（暂无因果链记录）"
    $empty.Foreground = Brush $theme.colors.textMuted
    $empty.FontFamily = $theme.metrics.fontFamily
    $empty.FontSize = 11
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
      $bt.FontSize = 10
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

      $body = New-Object System.Windows.Controls.TextBlock
      Set-Aid $bt   "FsjHud.Evo.CausalBadge.$cIdx"
      Set-Aid $body "FsjHud.Evo.CausalText.$cIdx"
      $body.Text = "$($c.source) → $($c.target)"
      $body.Foreground = Brush $theme.colors.textPrimary
      $body.FontFamily = $theme.metrics.fontFamily
      $body.FontSize = 11
      $body.TextWrapping = "Wrap"
      $body.LineHeight = 16
      [void]$dp.Children.Add($body)

      $card.Child = $dp
      [void]$EvoCausalList.Children.Add($card)
    }
  }
}

function Refresh-EvoData([bool]$fresh = $false) {
  $q = "/api/mem/overview?agent=$($script:selectedEvoAgent)" + $(if ($fresh) { "&fresh=1" } else { "" })
  if ($isCapture) {
    $agRes = Invoke-ApiJsonSync "GET" "/api/mem/agents"
    if ($agRes -and $agRes.agents) { $script:evoAgents = @($agRes.agents); Render-EvoAgents }
    $ov = Invoke-ApiJsonSync "GET" $q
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
        $newKey = (($newList | ForEach-Object { "$($_.id):$($_.label):$($_.exists)" }) -join "|")
        if ($newKey -ne $script:evoAgentsKey) {
          $script:evoAgents = $newList
          $script:evoAgentsKey = $newKey
          Render-EvoAgents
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

function Set-ColoredLogLines([string[]]$lines) {
  $LogText.Inlines.Clear()
  if (-not $lines -or $lines.Count -eq 0) {
    $r = New-Object System.Windows.Documents.Run("（暂无日志内容）")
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

function Open-LogDrawer($svc) {
  $id = [string]$svc.id
  if ($script:openLogId -eq $id -and $LogDrawer.Visibility -eq "Visible") {
    $LogDrawer.Visibility = "Collapsed"; $FooterBar.Visibility = "Visible"
    $script:openLogId = $null; $script:lastRenderKey = ""
    if ($script:lastData) { Render-Rows $script:lastData }
    Snap-ToEdge $false $true
    return
  }
  $portTag = if ($svc.port) { " $($svc.port)" } else { "" }
  $LogTitle.Text = "▾ $(ShortDisplayName $svc)$portTag · 最近 20 行日志"
  Set-ColoredLogLines @("正在加载日志…")
  $FooterBar.Visibility = "Collapsed"; $LogDrawer.Visibility = "Visible"
  $script:openLogId = $id; $script:lastRenderKey = ""
  if ($script:lastData) { Render-Rows $script:lastData }
  Snap-ToEdge $false $true

  Start-AsyncGet "/api/logs?name=$id&lines=20" {
    param($logRes)
    if ($script:openLogId -ne $id) { return }
    $lines = if ($logRes -and $logRes.lines) { @($logRes.lines) } else { @() }
    Set-ColoredLogLines $lines
  }.GetNewClosure()
}

function Render-Rows($data) {
  $RowsHost.Children.Clear()
  foreach ($svc in $data.services) {
    $light = [string]$svc.light
    $isWarn = ($light -eq "yellow")
    $isErr  = ($light -eq "red")
    $isA2A  = ([string]$svc.kind -eq "a2a_bridge")

    $rowBorder = New-Object System.Windows.Controls.Border
    $rowBorder.Height = [int]$theme.metrics.cardHeight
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
    $tName.Text = ShortDisplayName $svc; $tName.Foreground = Brush $theme.colors.textPrimary; $tName.FontFamily = $theme.metrics.fontFamily
    $tName.FontSize = 13; $tName.FontWeight = "SemiBold"; $tName.VerticalAlignment = "Center"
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
      $qTxt.FontFamily = $theme.metrics.monoFamily; $qTxt.FontSize = 10; $qTxt.FontWeight = "SemiBold"
      $qBadge.Child = $qTxt; [void]$titleRow.Children.Add($qBadge)
    }

    $subRow = New-Object System.Windows.Controls.StackPanel
    $subRow.Orientation = "Horizontal"; $subRow.VerticalAlignment = "Center"; $subRow.Margin = New-Object System.Windows.Thickness(0, 2, 0, 0)
    $prefix = if ($svc.port) { ":$($svc.port)" } else { "bridge" }
    $tPre = New-Object System.Windows.Controls.TextBlock
    $tPre.Text = "$prefix · "; $tPre.Foreground = Brush $theme.colors.textMuted; $tPre.FontFamily = $theme.metrics.monoFamily; $tPre.FontSize = 11; $tPre.VerticalAlignment = "Center"
    [void]$subRow.Children.Add($tPre)

    $tStat = New-Object System.Windows.Controls.TextBlock; $tStat.FontSize = 11; $tStat.VerticalAlignment = "Center"
    if ($isErr) {
      $tStat.Text = if ($svc.manual_stopped) { "已手动停止" } else { "已退出" }
      $tStat.Foreground = Brush $theme.colors.textErrSoft; $tStat.FontFamily = $theme.metrics.fontFamily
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
  $parts = @($script:openLogId, [string]$LogDrawer.Visibility)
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

  for ($i = 0; $i -lt 4; $i++) {
    if ($i -lt $data.services.Count) {
      $svc = $data.services[$i]
      $Dots[$i].Fill = LightCoreBrush $svc.light
      $Halos[$i].Fill = LightGlowBrush $svc.light
      if (-not $isCapture -and $changed) { Start-HaloAnimation $Halos[$i] $svc.light }
    }
  }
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
      for ($i = 0; $i -lt 4; $i++) { $Dots[$i].Fill = Brush $theme.colors.lightRed; $Halos[$i].Fill = Brush $theme.colors.lightRedGlow }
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
    Set-ActiveMode $script:activeMode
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
$TabGuard.Add_Click({ Set-ActiveMode "guard" })
$TabEvo.Add_Click({ Set-ActiveMode "evo" })
$EvoTabSchema.Add_Click({ Set-EvoDrawerTab "schema" })
$EvoTabCausal.Add_Click({ Set-EvoDrawerTab "causal" })
$KpiCardSchema.Add_MouseLeftButtonDown({ Open-EvoDrawer "schema" })
$KpiCardCausal.Add_MouseLeftButtonDown({ Open-EvoDrawer "causal" })
$EvoFooterBar.Add_MouseLeftButtonDown({ Open-EvoDrawer $script:evoDrawerTab })
$BtnCloseEvoDrawer.Add_Click({
  $EvoDrawer.Visibility = "Collapsed"; $EvoFooterBar.Visibility = "Visible"
  Snap-ToEdge $false $true
})

$miExpand.Add_Click({ Toggle-Panel })
$miSwitch.Add_Click({
  if ($CapsuleBorder.Visibility -eq "Visible") { Toggle-Panel }
  Set-ActiveMode $(if ($script:activeMode -eq "guard") { "evo" } else { "guard" })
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
  if ($script:lastData) { Render-Rows $script:lastData }
  Snap-ToEdge $false $true
})
$BtnCopyLog.Add_Click({ if ($script:rawLogCache) { try { [System.Windows.Clipboard]::SetText($script:rawLogCache) } catch {} } })

Set-ActiveMode "guard"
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
      Set-ActiveMode "guard"
      $LogDrawer.Visibility = "Collapsed"; $FooterBar.Visibility = "Visible"
      Save-VisualPng $PanelBorder $CaptureExpanded
    }
    if ($CaptureEvoMain -ne "") {
      $CapsuleBorder.Visibility = "Collapsed"; $PanelBorder.Visibility = "Visible"
      Set-ActiveMode "evo"
      $EvoDrawer.Visibility = "Collapsed"; $EvoFooterBar.Visibility = "Visible"
      Save-VisualPng $PanelBorder $CaptureEvoMain
    }
    if ($CaptureEvoSchema -ne "") {
      $CapsuleBorder.Visibility = "Collapsed"; $PanelBorder.Visibility = "Visible"
      Set-ActiveMode "evo"
      Set-EvoDrawerTab "schema"
      $EvoFooterBar.Visibility = "Collapsed"; $EvoDrawer.Visibility = "Visible"
      Save-VisualPng $PanelBorder $CaptureEvoSchema
    }
    if ($CaptureEvoCausal -ne "") {
      $CapsuleBorder.Visibility = "Collapsed"; $PanelBorder.Visibility = "Visible"
      Set-ActiveMode "evo"
      Set-EvoDrawerTab "causal"
      $EvoFooterBar.Visibility = "Collapsed"; $EvoDrawer.Visibility = "Visible"
      Save-VisualPng $PanelBorder $CaptureEvoCausal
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
    if ($job.OnDone) { try { & $job.OnDone $parsed } catch {} }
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
