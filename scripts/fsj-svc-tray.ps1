param(
  [string]$ApiUrl = "http://127.0.0.1:8799",
  [string]$ThemePath = "D:\Item\fsj-cli\config\svc-ui-theme.json",
  [string]$CaptureCollapsed = "",
  [string]$CaptureExpanded = "",
  [string]$CaptureAlertLog = ""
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

$isCapture = ($CaptureCollapsed -ne "" -or $CaptureExpanded -ne "" -or $CaptureAlertLog -ne "")
$mutex = $null
if (-not $isCapture) {
  $createdNew = $false
  $mutex = New-Object System.Threading.Mutex($true, "Global\FSJ_SVC_FLOATING_HUD_V1", [ref]$createdNew)
  if (-not $createdNew) { exit 0 }
}

# 061 令狐霜「东方克制暗色微磨砂」1:1 默认令牌（与 config/svc-ui-theme.json 完全对齐）
$theme = @{
  colors = @{
    capsuleBg          = "#EB151922"
    capsuleHoverBg     = "#F21B212D"
    capsuleBorder      = "#24F4EFE4"
    capsuleHoverBorder = "#6BC49776"
    panelBg            = "#F0151922"
    panelBorder        = "#21F4EFE4"
    headerBg           = "#08F4EFE4"
    divider            = "#12F4EFE4"
    rowBg              = "#0CF4EFE4"
    rowBorder          = "#14F4EFE4"
    rowWarnBg          = "#12D99B43"
    rowWarnBorder      = "#47D99B43"
    rowErrBg           = "#17CF5B4E"
    rowErrBorder       = "#52CF5B4E"
    logBg              = "#F20D1017"
    textPrimary        = "#FFF4EFE4"
    textSecondary      = "#FFA8A298"
    textMuted          = "#FF706B63"
    textErrSoft        = "#FFE38B81"
    accentGold         = "#FFC49776"
    btnBg              = "#0EF4EFE4"
    btnHover           = "#1CF4EFE4"
    btnGoldBg          = "#33C49776"
    btnGoldBorder      = "#A6C49776"
    btnDangerBg        = "#3DCF5B4E"
    btnDangerHover     = "#61CF5B4E"
    lightGreen         = "#FF3FA88E"
    lightGreenGlow     = "#3D3FA88E"
    lightYellow        = "#FFD99B43"
    lightYellowGlow    = "#42D99B43"
    lightRed           = "#FFCF5B4E"
    lightRedGlow       = "#47CF5B4E"
    lightGray          = "#FF6E6A63"
  }
  metrics = @{
    capsuleWidth  = 188
    capsuleHeight = 36
    capsuleRadius = 18
    dotSize       = 8
    panelWidth    = 388
    panelRadius   = 14
    cardHeight    = 60
    cardRadius    = 10
    edgeGap       = 12
    fontFamily    = "Noto Sans SC, Microsoft YaHei UI"
    serifFamily   = "Noto Serif SC, SimSun"
    monoFamily    = "JetBrains Mono, Cascadia Mono, Consolas"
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
    $anim.From = 0.45
    $anim.To = 1.0
    $anim.Duration = [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(1600))
    $anim.AutoReverse = $true
    $anim.RepeatBehavior = [System.Windows.Media.Animation.RepeatBehavior]::Forever
    $halo.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $anim)
  } elseif ($light -eq "red") {
    $anim = New-Object System.Windows.Media.Animation.DoubleAnimation
    $anim.From = 0.35
    $anim.To = 1.0
    $anim.Duration = [System.Windows.Duration]::new([TimeSpan]::FromMilliseconds(900))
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
    <!-- 01. 收起态桌面贴边小胶囊（188 × 36px · r=18） -->
    <Border x:Name="CapsuleBorder"
            Width="$($theme.metrics.capsuleWidth)"
            Height="$($theme.metrics.capsuleHeight)"
            Background="$($theme.colors.capsuleBg)"
            BorderBrush="$($theme.colors.capsuleBorder)"
            BorderThickness="1"
            CornerRadius="$($theme.metrics.capsuleRadius)"
            Padding="12,0,10,0"
            Cursor="Hand"
            CacheMode="BitmapCache">
      <Border.Effect>
        <DropShadowEffect BlurRadius="22" ShadowDepth="6" Opacity="0.44" Color="#05080F"/>
      </Border.Effect>
      <DockPanel LastChildFill="True" VerticalAlignment="Center">
        <!-- 4 颗玉石灯 + 外圈柔光 -->
        <StackPanel Orientation="Horizontal" VerticalAlignment="Center" DockPanel.Dock="Left">
          <Grid Width="15" Height="15" Margin="0,0,2,0" ToolTip="A2A 事件桥">
            <Ellipse x:Name="Halo0" Width="15" Height="15" Fill="$($theme.colors.lightGreenGlow)"/>
            <Ellipse x:Name="Dot0" Width="7" Height="7" Fill="$($theme.colors.lightGray)"/>
          </Grid>
          <Grid Width="15" Height="15" Margin="0,0,2,0" ToolTip="社区网页 :3000">
            <Ellipse x:Name="Halo1" Width="15" Height="15" Fill="$($theme.colors.lightGreenGlow)"/>
            <Ellipse x:Name="Dot1" Width="7" Height="7" Fill="$($theme.colors.lightGray)"/>
          </Grid>
          <Grid Width="15" Height="15" Margin="0,0,2,0" ToolTip="社区接口 :8790">
            <Ellipse x:Name="Halo2" Width="15" Height="15" Fill="$($theme.colors.lightGreenGlow)"/>
            <Ellipse x:Name="Dot2" Width="7" Height="7" Fill="$($theme.colors.lightGray)"/>
          </Grid>
          <Grid Width="15" Height="15" Margin="0,0,10,0" ToolTip="ChatGPT :9222">
            <Ellipse x:Name="Halo3" Width="15" Height="15" Fill="$($theme.colors.lightGreenGlow)"/>
            <Ellipse x:Name="Dot3" Width="7" Height="7" Fill="$($theme.colors.lightGray)"/>
          </Grid>
          <Border Width="1" Height="14" Background="$($theme.colors.divider)" Margin="0,0,6,0"/>
        </StackPanel>
        <!-- 右侧 A2A 计数 + 展开小三角 -->
        <StackPanel Orientation="Horizontal" VerticalAlignment="Center" HorizontalAlignment="Right">
          <TextBlock Text="A2A " Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11" VerticalAlignment="Center"/>
          <TextBlock x:Name="CapsuleQuota" Text="0/30" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11.5" FontWeight="SemiBold" VerticalAlignment="Center"/>
          <TextBlock Text=" ▾" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10" VerticalAlignment="Center" Margin="2,0,0,0"/>
        </StackPanel>
      </DockPanel>
    </Border>

    <!-- 02/03. 展开态悬浮面板（352px 宽 · r=14） -->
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
        <!-- 顶栏（可拖拽） -->
        <Border x:Name="PanelHeader" Background="$($theme.colors.headerBg)" BorderBrush="$($theme.colors.divider)" BorderThickness="0,0,0,1" Padding="14,10" Cursor="SizeAll">
          <DockPanel LastChildFill="False">
            <StackPanel Orientation="Horizontal" DockPanel.Dock="Left" VerticalAlignment="Center">
              <!-- 「守」印记 -->
              <Border Width="22" Height="22" CornerRadius="6" Background="#1AC49776" BorderBrush="#66C49776" BorderThickness="1" Margin="0,0,8,0">
                <TextBlock Text="守" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.serifFamily)" FontSize="12" FontWeight="SemiBold" HorizontalAlignment="Center" VerticalAlignment="Center"/>
              </Border>
              <TextBlock Text="FSJ 守护" Foreground="$($theme.colors.textPrimary)" FontFamily="$($theme.metrics.fontFamily)" FontSize="13.5" FontWeight="SemiBold" VerticalAlignment="Center"/>
              <Border x:Name="HeaderBadge" Background="#213FA88E" BorderBrush="#4D3FA88E" BorderThickness="1" CornerRadius="10" Padding="8,2" Margin="9,0,0,0" VerticalAlignment="Center">
                <TextBlock x:Name="HeaderBadgeText" Text="• 4/4 在线" Foreground="$($theme.colors.lightGreen)" FontFamily="$($theme.metrics.fontFamily)" FontSize="10.5" FontWeight="SemiBold"/>
              </Border>
            </StackPanel>
            <StackPanel Orientation="Horizontal" DockPanel.Dock="Right" VerticalAlignment="Center">
              <Button x:Name="BtnCollapse" Content="—" Style="{StaticResource HudBtn}" Width="24" Height="24" Padding="0" FontSize="11" Margin="0,0,5,0" ToolTip="收起为桌面胶囊"/>
              <Button x:Name="BtnCloseWin" Content="×" Style="{StaticResource StopBtn}" Width="24" Height="24" Padding="0" FontSize="12" ToolTip="关闭悬浮小条（不影响后台服务）"/>
            </StackPanel>
          </DockPanel>
        </Border>

        <!-- 4 项核心服务行（内边距 14px，行间距 8px） -->
        <StackPanel x:Name="RowsHost" Margin="14,12,14,4"/>

        <!-- 常态底栏（41px，日志折叠时显示） -->
        <Border x:Name="FooterBar" BorderBrush="$($theme.colors.divider)" BorderThickness="0,1,0,0" Height="41" Padding="14,0">
          <DockPanel LastChildFill="False" VerticalAlignment="Center">
            <TextBlock Text="▸ 点击服务「日志」展开最近 20 行" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.fontFamily)" FontSize="11" VerticalAlignment="Center" DockPanel.Dock="Left"/>
            <TextBlock x:Name="FooterTime" Text="--:-- 巡检" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11" VerticalAlignment="Center" DockPanel.Dock="Right"/>
          </DockPanel>
        </Border>

        <!-- 可展开等宽 20 行日志抽屉（235px 深墨底，底角 r=13 与面板圆角衔接） -->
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
    </Border>
  </Grid>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader ([xml]$xaml)
$win = [Windows.Markup.XamlReader]::Load($reader)

$CapsuleBorder   = $win.FindName("CapsuleBorder")
$PanelBorder     = $win.FindName("PanelBorder")
$PanelHeader     = $win.FindName("PanelHeader")
$CapsuleQuota    = $win.FindName("CapsuleQuota")
$HeaderBadge     = $win.FindName("HeaderBadge")
$HeaderBadgeText = $win.FindName("HeaderBadgeText")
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

$Dots  = @($win.FindName("Dot0"),  $win.FindName("Dot1"),  $win.FindName("Dot2"),  $win.FindName("Dot3"))
$Halos = @($win.FindName("Halo0"), $win.FindName("Halo1"), $win.FindName("Halo2"), $win.FindName("Halo3"))

# 右键菜单（零界面噪音：提供刷新、退出悬浮条）
$ctx = New-Object System.Windows.Controls.ContextMenu
$miExpand = New-Object System.Windows.Controls.MenuItem; $miExpand.Header = "展开 / 收起面板"
$miRefresh = New-Object System.Windows.Controls.MenuItem; $miRefresh.Header = "立即巡检刷新"
$miExit = New-Object System.Windows.Controls.MenuItem; $miExit.Header = "退出 FSJ 守护悬浮条"
[void]$ctx.Items.Add($miExpand); [void]$ctx.Items.Add($miRefresh); [void]$ctx.Items.Add($miExit)
$CapsuleBorder.ContextMenu = $ctx
$PanelHeader.ContextMenu = $ctx

# 胶囊 Hover 泛暖麦金细边
$CapsuleBorder.Add_MouseEnter({
  $CapsuleBorder.Background = Brush $theme.colors.capsuleHoverBg
  $CapsuleBorder.BorderBrush = Brush $theme.colors.capsuleHoverBorder
})
$CapsuleBorder.Add_MouseLeave({
  $CapsuleBorder.Background = Brush $theme.colors.capsuleBg
  $CapsuleBorder.BorderBrush = Brush $theme.colors.capsuleBorder
})

# 默认停靠右上角距边缘 12px
$edgeGap = [int]$theme.metrics.edgeGap
$wa = [System.Windows.SystemParameters]::WorkArea
$win.Left = $wa.Right - ($theme.metrics.capsuleWidth + 28 + $edgeGap)
$win.Top  = $wa.Top + $edgeGap

$http = New-Object System.Net.Http.HttpClient
$http.Timeout = [TimeSpan]::FromSeconds(4)

# 同步版仅用于离线截图模式（-Capture*）；桌面常驻全程走下方非阻塞异步任务泵，绝不卡死 UI 线程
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
  } catch {
    return $null
  }
}

$script:asyncJobs = New-Object System.Collections.ArrayList
$script:statusInFlight = $false

function Start-AsyncGet([string]$path, [scriptblock]$onDone) {
  try {
    $task = $http.GetStringAsync("$ApiUrl$path")
    [void]$script:asyncJobs.Add(@{ Kind = "GET"; Task = $task; OnDone = $onDone })
  } catch {
    & $onDone $null
  }
}

function Start-AsyncPost([string]$path, $bodyObj, [scriptblock]$onDone) {
  try {
    $json = ($bodyObj | ConvertTo-Json -Compress)
    $content = New-Object System.Net.Http.StringContent($json, [System.Text.Encoding]::UTF8, "application/json")
    $task = $http.PostAsync("$ApiUrl$path", $content)
    [void]$script:asyncJobs.Add(@{ Kind = "POST"; Task = $task; OnDone = $onDone })
  } catch {
    if ($onDone) { & $onDone $null }
  }
}

$script:lastData = $null
$script:lastRenderKey = ""
$script:openLogId = $null
$script:rawLogCache = ""

function Snap-ToEdge([bool]$magneticEdge = $false, [bool]$animate = $true) {
  [FsjSmoothDrag]::SnapToEdge($win, $edgeGap, $magneticEdge, ($animate -and -not $isCapture))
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
      $rTs = New-Object System.Windows.Documents.Run("$($Matches[1]) ")
      $rTs.Foreground = Brush $theme.colors.textMuted
      $rLv = New-Object System.Windows.Documents.Run("$($Matches[2]) ")
      $rLv.Foreground = switch ($Matches[2]) {
        "INF" { Brush $theme.colors.lightGreen }
        "WRN" { Brush $theme.colors.lightYellow }
        "ERR" { Brush $theme.colors.lightRed }
      }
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
    $LogDrawer.Visibility = "Collapsed"
    $FooterBar.Visibility = "Visible"
    $script:openLogId = $null
    $script:lastRenderKey = ""
    if ($script:lastData) { Render-Rows $script:lastData }
    Snap-ToEdge $false $true
    return
  }
  $portTag = if ($svc.port) { " $($svc.port)" } else { "" }
  $LogTitle.Text = "▾ $(ShortDisplayName $svc)$portTag · 最近 20 行日志"
  Set-ColoredLogLines @("正在加载日志…")
  $FooterBar.Visibility = "Collapsed"
  $LogDrawer.Visibility = "Visible"
  $script:openLogId = $id
  $script:lastRenderKey = ""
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

    # 行右键：手动启停（保持卡片仅 2 颗主按钮，1:1 极简降噪）
    $rowCtx = New-Object System.Windows.Controls.ContextMenu
    $miToggle = New-Object System.Windows.Controls.MenuItem
    $miToggle.Header = if ($svc.running) { "手动停止（守护不强拉）" } else { "启动此服务" }
    $miToggle.Tag = @{ id = [string]$svc.id; action = $(if ($svc.running) { "stop" } else { "start" }) }
    $miToggle.Add_Click({
      param($sender, $e)
      $t = $sender.Tag
      Start-AsyncPost "/api/action" @{ action = $t.action; id = $t.id } {
        param($r)
        Refresh-Status $true
      }
    })
    [void]$rowCtx.Items.Add($miToggle)
    $rowBorder.ContextMenu = $rowCtx

    $dp = New-Object System.Windows.Controls.DockPanel
    $dp.LastChildFill = $true
    $dp.VerticalAlignment = "Center"

    # 右侧操作按钮（严格按 061 降噪守则：常态仅「重启」「日志」，A2A 熔断时替换为暖金「重置熔断」，离线时「重启」升为朱砂高亮）
    $btns = New-Object System.Windows.Controls.StackPanel
    $btns.Orientation = "Horizontal"
    $btns.VerticalAlignment = "Center"
    [System.Windows.Controls.DockPanel]::SetDock($btns, "Right")

    $svcId = [string]$svc.id
    $btnPrimary = New-Object System.Windows.Controls.Button
    if ($isA2A -and $isWarn) {
      $btnPrimary.Content = "重置熔断"
      $btnPrimary.Style = $win.FindResource("GoldBtn")
      $btnPrimary.Tag = @{ id = $svcId; action = "circuit-reset" }
    } else {
      $btnPrimary.Content = "重启"
      $btnPrimary.Style = $win.FindResource($(if ($isErr) { "DangerBtn" } else { "HudBtn" }))
      $btnPrimary.Tag = @{ id = $svcId; action = "restart" }
    }
    $btnPrimary.Margin = New-Object System.Windows.Thickness(0, 0, 6, 0)
    $btnPrimary.Add_Click({
      param($sender, $e)
      $t = $sender.Tag
      $orig = $sender.Content
      $sender.IsEnabled = $false
      $sender.Content = if ($t.action -eq "circuit-reset") { "重置中…" } else { "重启中…" }
      $payload = if ($t.action -eq "circuit-reset") { @{ action = "circuit-reset"; all = $true } } else { @{ action = "restart"; id = $t.id } }
      Start-AsyncPost "/api/action" $payload $null
      $cool = New-Object System.Windows.Threading.DispatcherTimer
      $cool.Interval = [TimeSpan]::FromMilliseconds(1500)
      $btnRef = $sender
      $cool.Add_Tick({
        param($s2, $e2)
        $s2.Stop()
        $btnRef.Content = $orig
        $btnRef.IsEnabled = $true
        $script:lastRenderKey = ""
        Refresh-Status $true
      })
      $cool.Start()
    })

    $btnToggle = New-Object System.Windows.Controls.Button
    $btnToggle.Content = if ($svc.running) { "停" } else { "启" }
    $btnToggle.Style = $win.FindResource($(if ($svc.running) { "StopBtn" } else { "StartBtn" }))
    $btnToggle.ToolTip = if ($svc.running) { "手动停止（守护不强拉）" } else { "启动此服务" }
    $btnToggle.Margin = New-Object System.Windows.Thickness(0, 0, 6, 0)
    $btnToggle.Tag = @{ id = $svcId; action = $(if ($svc.running) { "stop" } else { "start" }) }
    $btnToggle.Add_Click({
      param($sender, $e)
      $t = $sender.Tag
      $sender.IsEnabled = $false
      $sender.Content = if ($t.action -eq "stop") { "…" } else { "…" }
      Start-AsyncPost "/api/action" @{ action = $t.action; id = $t.id } $null
      $cool = New-Object System.Windows.Threading.DispatcherTimer
      $cool.Interval = [TimeSpan]::FromMilliseconds(1200)
      $cool.Add_Tick({
        param($s2, $e2)
        $s2.Stop()
        $script:lastRenderKey = ""
        Refresh-Status $true
      })
      $cool.Start()
    })

    $btnLog = New-Object System.Windows.Controls.Button
    $btnLog.Content = "日志"
    $isLogActive = ($script:openLogId -eq $svcId -and $LogDrawer.Visibility -eq "Visible")
    $btnLog.Style = $win.FindResource($(if ($isLogActive) { "LogActiveBtn" } else { "HudBtn" }))
    $btnLog.Tag = $svc
    $btnLog.Add_Click({
      param($sender, $e)
      Open-LogDrawer $sender.Tag
    })

    [void]$btns.Children.Add($btnPrimary)
    [void]$btns.Children.Add($btnToggle)
    [void]$btns.Children.Add($btnLog)
    [void]$dp.Children.Add($btns)

    # 左侧玉石灯（8px 圆 + 16px 柔光外环）+ 两行文字
    $left = New-Object System.Windows.Controls.StackPanel
    $left.Orientation = "Horizontal"
    $left.VerticalAlignment = "Center"

    $dotBox = New-Object System.Windows.Controls.Grid
    $dotBox.Width = 16; $dotBox.Height = 16
    $dotBox.Margin = New-Object System.Windows.Thickness(0, 0, 9, 0)
    $dotBox.VerticalAlignment = "Center"
    $halo = New-Object System.Windows.Shapes.Ellipse
    $halo.Width = 16; $halo.Height = 16
    $halo.Fill = LightGlowBrush $light
    $core = New-Object System.Windows.Shapes.Ellipse
    $core.Width = [int]$theme.metrics.dotSize; $core.Height = [int]$theme.metrics.dotSize
    $core.Fill = LightCoreBrush $light
    [void]$dotBox.Children.Add($halo)
    [void]$dotBox.Children.Add($core)
    if (-not $isCapture) { Start-HaloAnimation $halo $light }
    [void]$left.Children.Add($dotBox)

    $txtStack = New-Object System.Windows.Controls.StackPanel
    $txtStack.VerticalAlignment = "Center"

    # 第一行：服务名 +（A2A 行挂暖金/琥珀唤醒小徽章）
    $titleRow = New-Object System.Windows.Controls.StackPanel
    $titleRow.Orientation = "Horizontal"
    $titleRow.VerticalAlignment = "Center"

    $tName = New-Object System.Windows.Controls.TextBlock
    $tName.Text = ShortDisplayName $svc
    $tName.Foreground = Brush $theme.colors.textPrimary
    $tName.FontFamily = $theme.metrics.fontFamily
    $tName.FontSize = 13
    $tName.FontWeight = "SemiBold"
    $tName.VerticalAlignment = "Center"
    [void]$titleRow.Children.Add($tName)

    $a2aInfo = if ($svc.extra) { $svc.extra } else { $svc.a2a }
    if ($isA2A -and $a2aInfo) {
      $qBadge = New-Object System.Windows.Controls.Border
      $qBadge.CornerRadius = New-Object System.Windows.CornerRadius(8)
      $qBadge.Padding = New-Object System.Windows.Thickness(6, 1, 6, 1)
      $qBadge.Margin = New-Object System.Windows.Thickness(7, 0, 0, 0)
      $qBadge.VerticalAlignment = "Center"
      $qBadge.Background = if ($isWarn) { Brush "#26D99B43" } else { Brush "#1FC49776" }
      $qBadge.BorderBrush = if ($isWarn) { Brush "#66D99B43" } else { Brush "#59C49776" }
      $qBadge.BorderThickness = New-Object System.Windows.Thickness(1)
      $qTxt = New-Object System.Windows.Controls.TextBlock
      $qTxt.Text = "$($a2aInfo.llm_calls)/$($a2aInfo.max_daily_calls)"
      $qTxt.Foreground = if ($isWarn) { Brush $theme.colors.lightYellow } else { Brush $theme.colors.accentGold }
      $qTxt.FontFamily = $theme.metrics.monoFamily
      $qTxt.FontSize = 10
      $qTxt.FontWeight = "SemiBold"
      $qBadge.Child = $qTxt
      [void]$titleRow.Children.Add($qBadge)
    }

    # 第二行：副信息（中英分字体防缺字 + 垂直居中对齐）
    $subRow = New-Object System.Windows.Controls.StackPanel
    $subRow.Orientation = "Horizontal"
    $subRow.VerticalAlignment = "Center"
    $subRow.Margin = New-Object System.Windows.Thickness(0, 2, 0, 0)

    $prefix = if ($svc.port) { ":$($svc.port)" } else { "bridge" }
    $tPre = New-Object System.Windows.Controls.TextBlock
    $tPre.Text = "$prefix · "
    $tPre.Foreground = Brush $theme.colors.textMuted
    $tPre.FontFamily = $theme.metrics.monoFamily
    $tPre.FontSize = 11
    $tPre.VerticalAlignment = "Center"
    [void]$subRow.Children.Add($tPre)

    $tStat = New-Object System.Windows.Controls.TextBlock
    $tStat.FontSize = 11
    $tStat.VerticalAlignment = "Center"
    if ($isErr) {
      $tStat.Text = if ($svc.manual_stopped) { "已手动停止" } else { "已退出" }
      $tStat.Foreground = Brush $theme.colors.textErrSoft
      $tStat.FontFamily = $theme.metrics.fontFamily
    } elseif ($isA2A -and $isWarn) {
      $tStat.Text = if ($a2aInfo -and $a2aInfo.daily_exhausted) { "今日唤醒上限" } else { "触发熔断" }
      $tStat.Foreground = Brush $theme.colors.lightYellow
      $tStat.FontFamily = $theme.metrics.fontFamily
    } else {
      $tStat.Text = if ($svc.pid) { "PID $($svc.pid)" } else { "在线" }
      $tStat.Foreground = Brush $theme.colors.textMuted
      $tStat.FontFamily = if ($svc.pid) { $theme.metrics.monoFamily } else { $theme.metrics.fontFamily }
    }
    [void]$subRow.Children.Add($tStat)

    [void]$txtStack.Children.Add($titleRow)
    [void]$txtStack.Children.Add($subRow)
    [void]$left.Children.Add($txtStack)
    [void]$dp.Children.Add($left)

    $rowBorder.Child = $dp
    [void]$RowsHost.Children.Add($rowBorder)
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
  $wakeText = [string]$data.summary.a2a_wake_text
  $CapsuleQuota.Text = $wakeText
  $CapsuleQuota.Foreground = if ($data.summary.a2a_broken_count -gt 0 -or $data.summary.warning -gt 0) { Brush $theme.colors.lightYellow } else { Brush $theme.colors.accentGold }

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

  $hm = if ($data.ts -and $data.ts.Length -ge 16) { $data.ts.Substring(11, 5) } else { (Get-Date -Format "HH:mm") }
  $FooterTime.Text = "$hm 巡检"

  # 仅在状态真实变化且当前未拖拽时重绘卡片行，杜绝每 3 秒重建 DOM 造成抖动或误吃点击
  if ($PanelBorder.Visibility -eq "Visible" -and -not [FsjSmoothDrag]::IsDragging -and ($changed -or $RowsHost.Children.Count -eq 0)) {
    $script:lastRenderKey = $newKey
    Render-Rows $data
  } elseif ($changed -and $PanelBorder.Visibility -ne "Visible") {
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
      $CapsuleQuota.Text = "离线"
      $CapsuleQuota.Foreground = Brush $theme.colors.lightRed
      for ($i = 0; $i -lt 4; $i++) {
        $Dots[$i].Fill = Brush $theme.colors.lightRed
        $Halos[$i].Fill = Brush $theme.colors.lightRedGlow
      }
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
    $script:lastRenderKey = ""
    if ($script:lastData) { Render-Rows $script:lastData } else { Refresh-Status $true }
    Snap-ToEdge $false $false
  } else {
    $LogDrawer.Visibility = "Collapsed"
    $FooterBar.Visibility = "Visible"
    $script:openLogId = $null
    $script:lastRenderKey = ""
    $PanelBorder.Visibility = "Collapsed"
    $CapsuleBorder.Visibility = "Visible"
    Snap-ToEdge $true $false
  }
}

$miExpand.Add_Click({ Toggle-Panel })
$miRefresh.Add_Click({ Refresh-Status $true })
$miExit.Add_Click({ $win.Close() })

# 编译态 C# 60/144fps 原生跟手拖拽（零 PowerShell 闭包作用域坑、零每帧脚本解释开销）
[FsjSmoothDrag]::Attach($win, $CapsuleBorder, $edgeGap, [Action]{ Toggle-Panel })
[FsjSmoothDrag]::Attach($win, $PanelHeader, $edgeGap, $null)

$BtnCollapse.Add_Click({ Toggle-Panel })
$BtnCloseWin.Add_Click({ $win.Close() })
$BtnCloseLog.Add_Click({
  $LogDrawer.Visibility = "Collapsed"
  $FooterBar.Visibility = "Visible"
  $script:openLogId = $null
  $script:lastRenderKey = ""
  if ($script:lastData) { Render-Rows $script:lastData }
  Snap-ToEdge $false $true
})
$BtnCopyLog.Add_Click({
  if ($script:rawLogCache) {
    try { [System.Windows.Clipboard]::SetText($script:rawLogCache) } catch {}
  }
})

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
  $enc.Save($fs)
  $fs.Close()
}

if ($isCapture) {
  $win.Left = -2400
  $win.Top = -2400
  $win.Add_ContentRendered({
    Refresh-Status $true
    if ($CaptureCollapsed -ne "") {
      $CapsuleBorder.Visibility = "Visible"
      $PanelBorder.Visibility = "Collapsed"
      Save-VisualPng $CapsuleBorder $CaptureCollapsed
    }
    if ($CaptureExpanded -ne "") {
      $CapsuleBorder.Visibility = "Collapsed"
      $PanelBorder.Visibility = "Visible"
      $LogDrawer.Visibility = "Collapsed"
      $FooterBar.Visibility = "Visible"
      if ($script:lastData) { Render-Rows $script:lastData }
      Save-VisualPng $PanelBorder $CaptureExpanded
    }
    if ($CaptureAlertLog -ne "") {
      $mockAlert = [PSCustomObject]@{
        ts = "2026-12-12T14:32:00+08:00"
        summary = [PSCustomObject]@{ total = 4; healthy = 2; warning = 1; down = 1; overall = "red"; a2a_wake_text = "30/30"; a2a_broken_count = 1 }
        services = @(
          [PSCustomObject]@{ id = "a2a-bridge"; label = "A2A 事件桥"; kind = "a2a_bridge"; port = $null; running = $true;  light = "yellow"; manual_stopped = $false; pid = 13560; a2a = [PSCustomObject]@{ llm_calls = 30; max_daily_calls = 30; daily_exhausted = $true; broken_count = 1 } },
          [PSCustomObject]@{ id = "dac-web";    label = "社区网页";   kind = "tcp_service"; port = 3000; running = $true;  light = "green";  manual_stopped = $false; pid = 57576 },
          [PSCustomObject]@{ id = "dac-api";    label = "社区接口";   kind = "tcp_service"; port = 8790; running = $false; light = "red";    manual_stopped = $false; pid = $null },
          [PSCustomObject]@{ id = "chrome-cdp"; label = "ChatGPT";    kind = "chrome_cdp";  port = 9222; running = $true;  light = "green";  manual_stopped = $false; pid = 45192 }
        )
      }
      $CapsuleBorder.Visibility = "Collapsed"
      $PanelBorder.Visibility = "Visible"
      $script:openLogId = "dac-api"
      $FooterBar.Visibility = "Collapsed"
      $LogDrawer.Visibility = "Visible"
      Apply-StatusData $mockAlert
      $LogTitle.Text = "▾ 社区接口 8790 · 最近 20 行日志"
      Set-ColoredLogLines @(
        "12:16:04 INF HTTP listening on :8790",
        "12:16:41 INF GET /api/health 200 4ms",
        "12:17:19 WRN sqlite busy retry (1/3)",
        "12:17:52 ERR EADDRINUSE port 8790",
        "12:17:52 ERR process exited code=1",
        "12:17:55 WRN guard waiting manual restart",
        "12:18:02 INF log tail stream attached"
      )
      Save-VisualPng $PanelBorder $CaptureAlertLog
    }
    $win.Close()
  })
  [void]$win.ShowDialog()
  exit 0
}

# 40ms 非阻塞异步 HTTP 完成泵：UI 线程零等待、零卡顿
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
        if ($job.Kind -eq "GET") {
          $raw = $job.Task.Result
          if ($raw) { $parsed = ($raw | ConvertFrom-Json) }
        } else {
          $parsed = @{ ok = $true }
        }
      } catch { $parsed = $null }
    }
    if ($job.OnDone) {
      try { & $job.OnDone $parsed } catch {}
    }
  }
})

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromSeconds(3)
$timer.Add_Tick({
  if (-not [FsjSmoothDrag]::IsDragging) { Refresh-Status $false }
})
$win.Add_Loaded({
  $pumpTimer.Start()
  Refresh-Status $false
  $timer.Start()
})
$win.Add_Closed({
  $timer.Stop()
  $pumpTimer.Stop()
  if ($mutex) { try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {} }
})

[void]$win.ShowDialog()
