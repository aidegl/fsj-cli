param(
  [string]$ApiUrl = "http://127.0.0.1:8799",
  [string]$ThemePath = "D:\Item\fsj-cli\config\svc-ui-theme.json",
  [string]$CaptureCollapsed = "",
  [string]$CaptureExpanded = ""
)

$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Net.Http

$isCapture = ($CaptureCollapsed -ne "" -or $CaptureExpanded -ne "")
$mutex = $null
if (-not $isCapture) {
  $createdNew = $false
  $mutex = New-Object System.Threading.Mutex($true, "Global\FSJ_SVC_FLOATING_HUD_V1", [ref]$createdNew)
  if (-not $createdNew) { exit 0 }
}

# Load theme tokens (decoupled so 061 visual spec tokens drop right in 1:1)
$theme = @{
  colors = @{
    capsuleBg      = "#F2231A11"
    capsuleBorder  = "#59E3BC6D"
    panelBg        = "#FA1D160F"
    panelBorder    = "#66B7A88D"
    rowBg          = "#FF2A2118"
    rowBorder      = "#33B7A88D"
    logBg          = "#FF14100B"
    textPrimary    = "#FFFBF1DB"
    textSecondary  = "#FFB7A88D"
    textMuted      = "#FF8C7B65"
    accentGold     = "#FFE3BC6D"
    btnBg          = "#FF34291E"
    btnHover       = "#FF473828"
    btnDangerBg    = "#FF5B2D20"
    btnDangerHover = "#FF7A3B28"
    lightGreen     = "#FF52C47F"
    lightYellow    = "#FFE3BC6D"
    lightRed       = "#FFE05A47"
    lightGray      = "#FF7A7368"
  }
  metrics = @{
    capsuleWidth  = 176
    capsuleHeight = 36
    capsuleRadius = 18
    dotSize       = 10
    panelWidth    = 430
    panelRadius   = 12
    fontFamily    = "Microsoft YaHei UI"
    monoFamily    = "Consolas"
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
function LightBrush([string]$light) {
  switch ($light) {
    "green"  { return Brush $theme.colors.lightGreen }
    "yellow" { return Brush $theme.colors.lightYellow }
    "red"    { return Brush $theme.colors.lightRed }
    default  { return Brush $theme.colors.lightGray }
  }
}
function FmtUptime($s) {
  if ($null -eq $s) { return "-" }
  $v = [int]$s
  if ($v -ge 3600) { return ("{0}h{1}m" -f [Math]::Floor($v / 3600), [Math]::Floor(($v % 3600) / 60)) }
  if ($v -ge 60) { return ("{0}m{1}s" -f [Math]::Floor($v / 60), ($v % 60)) }
  return ("{0}s" -f $v)
}

$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="FSJ 服务守护"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        SizeToContent="WidthAndHeight"
        UseLayoutRounding="True"
        SnapsToDevicePixels="True"
        TextOptions.TextFormattingMode="Display">
  <Window.Resources>
    <Style x:Key="HudBtn" TargetType="Button">
      <Setter Property="Background" Value="$($theme.colors.btnBg)"/>
      <Setter Property="Foreground" Value="$($theme.colors.textPrimary)"/>
      <Setter Property="BorderBrush" Value="$($theme.colors.rowBorder)"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Padding" Value="8,3"/>
      <Setter Property="FontSize" Value="11"/>
      <Setter Property="FontFamily" Value="$($theme.metrics.fontFamily)"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="5" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="$($theme.colors.btnHover)"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="DangerBtn" TargetType="Button" BasedOn="{StaticResource HudBtn}">
      <Setter Property="Background" Value="$($theme.colors.btnDangerBg)"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" CornerRadius="5" Padding="{TemplateBinding Padding}">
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
  </Window.Resources>

  <Grid Margin="10">
    <!-- 1. Collapsed Capsule -->
    <Border x:Name="CapsuleBorder"
            Background="$($theme.colors.capsuleBg)"
            BorderBrush="$($theme.colors.capsuleBorder)"
            BorderThickness="1"
            CornerRadius="$($theme.metrics.capsuleRadius)"
            Height="$($theme.metrics.capsuleHeight)"
            Padding="13,0,13,0"
            Cursor="Hand">
      <Border.Effect>
        <DropShadowEffect BlurRadius="14" ShadowDepth="3" Opacity="0.42" Color="#000000"/>
      </Border.Effect>
      <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
        <Ellipse x:Name="Dot0" Width="$($theme.metrics.dotSize)" Height="$($theme.metrics.dotSize)" Fill="$($theme.colors.lightGray)" Margin="0,0,7,0" ToolTip="A2A 事件唤醒桥"/>
        <Ellipse x:Name="Dot1" Width="$($theme.metrics.dotSize)" Height="$($theme.metrics.dotSize)" Fill="$($theme.colors.lightGray)" Margin="0,0,7,0" ToolTip="东城社区网页 :3000"/>
        <Ellipse x:Name="Dot2" Width="$($theme.metrics.dotSize)" Height="$($theme.metrics.dotSize)" Fill="$($theme.colors.lightGray)" Margin="0,0,7,0" ToolTip="东城社区接口 :8790"/>
        <Ellipse x:Name="Dot3" Width="$($theme.metrics.dotSize)" Height="$($theme.metrics.dotSize)" Fill="$($theme.colors.lightGray)" Margin="0,0,10,0" ToolTip="ChatGPT 通道窗 :9222"/>
        <Border Width="1" Height="14" Background="$($theme.colors.rowBorder)" Margin="0,0,10,0"/>
        <TextBlock x:Name="CapsuleQuota" Text="A2A 0/30" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.monoFamily)" FontSize="12" FontWeight="SemiBold" VerticalAlignment="Center"/>
      </StackPanel>
    </Border>

    <!-- 2. Expanded Panel -->
    <Border x:Name="PanelBorder"
            Visibility="Collapsed"
            Width="$($theme.metrics.panelWidth)"
            Background="$($theme.colors.panelBg)"
            BorderBrush="$($theme.colors.panelBorder)"
            BorderThickness="1"
            CornerRadius="$($theme.metrics.panelRadius)"
            Padding="14">
      <Border.Effect>
        <DropShadowEffect BlurRadius="20" ShadowDepth="5" Opacity="0.5" Color="#000000"/>
      </Border.Effect>
      <StackPanel>
        <!-- Header (draggable) -->
        <DockPanel x:Name="PanelHeader" LastChildFill="False" Margin="0,0,0,10" Cursor="SizeAll" Background="Transparent">
          <StackPanel Orientation="Horizontal" DockPanel.Dock="Left" VerticalAlignment="Center">
            <TextBlock Text="FSJ 服务守护" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.fontFamily)" FontSize="14" FontWeight="Bold" VerticalAlignment="Center"/>
            <Border Background="$($theme.colors.rowBg)" CornerRadius="8" Padding="7,2" Margin="8,0,0,0">
              <TextBlock x:Name="PanelQuota" Text="A2A 0/30 · 0 Token" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11"/>
            </Border>
          </StackPanel>
          <StackPanel Orientation="Horizontal" DockPanel.Dock="Right" VerticalAlignment="Center">
            <Button x:Name="BtnCollapse" Content="收起" Style="{StaticResource HudBtn}" Margin="0,0,6,0"/>
            <Button x:Name="BtnExit" Content="×" Style="{StaticResource HudBtn}" Padding="7,2"/>
          </StackPanel>
        </DockPanel>

        <!-- 4 Service Rows -->
        <StackPanel x:Name="RowsHost"/>

        <!-- Action Footer -->
        <DockPanel LastChildFill="False" Margin="0,8,0,0">
          <TextBlock x:Name="FooterStatus" Text="每 3 秒本地探活 · 0 LLM Token" Foreground="$($theme.colors.textMuted)" FontFamily="$($theme.metrics.monoFamily)" FontSize="10.5" VerticalAlignment="Center" DockPanel.Dock="Left"/>
          <StackPanel Orientation="Horizontal" DockPanel.Dock="Right">
            <Button x:Name="BtnResetA2A" Content="重置 A2A 熔断" Style="{StaticResource HudBtn}" Margin="0,0,6,0"/>
            <Button x:Name="BtnRefresh" Content="刷新" Style="{StaticResource HudBtn}"/>
          </StackPanel>
        </DockPanel>

        <!-- Collapsible 20-line Log Drawer -->
        <Border x:Name="LogDrawer" Visibility="Collapsed" Background="$($theme.colors.logBg)" BorderBrush="$($theme.colors.rowBorder)" BorderThickness="1" CornerRadius="7" Padding="10" Margin="0,10,0,0">
          <StackPanel>
            <DockPanel LastChildFill="False" Margin="0,0,0,6">
              <TextBlock x:Name="LogTitle" Text="日志" Foreground="$($theme.colors.accentGold)" FontFamily="$($theme.metrics.monoFamily)" FontSize="11" FontWeight="SemiBold" DockPanel.Dock="Left" VerticalAlignment="Center"/>
              <Button x:Name="BtnCloseLog" Content="关日志" Style="{StaticResource HudBtn}" Padding="6,1" FontSize="10" DockPanel.Dock="Right"/>
            </DockPanel>
            <ScrollViewer MaxHeight="165" VerticalScrollBarVisibility="Auto">
              <TextBlock x:Name="LogText" Text="" Foreground="$($theme.colors.textSecondary)" FontFamily="$($theme.metrics.monoFamily)" FontSize="10.5" TextWrapping="Wrap"/>
            </ScrollViewer>
          </StackPanel>
        </Border>
      </StackPanel>
    </Border>
  </Grid>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader ([xml]$xaml)
$win = [Windows.Markup.XamlReader]::Load($reader)

$CapsuleBorder = $win.FindName("CapsuleBorder")
$PanelBorder   = $win.FindName("PanelBorder")
$PanelHeader   = $win.FindName("PanelHeader")
$CapsuleQuota  = $win.FindName("CapsuleQuota")
$PanelQuota    = $win.FindName("PanelQuota")
$FooterStatus  = $win.FindName("FooterStatus")
$RowsHost      = $win.FindName("RowsHost")
$LogDrawer     = $win.FindName("LogDrawer")
$LogTitle      = $win.FindName("LogTitle")
$LogText       = $win.FindName("LogText")
$BtnCollapse   = $win.FindName("BtnCollapse")
$BtnExit       = $win.FindName("BtnExit")
$BtnResetA2A   = $win.FindName("BtnResetA2A")
$BtnRefresh    = $win.FindName("BtnRefresh")
$BtnCloseLog   = $win.FindName("BtnCloseLog")
$Dots = @($win.FindName("Dot0"), $win.FindName("Dot1"), $win.FindName("Dot2"), $win.FindName("Dot3"))

# Position near top-right work area
$wa = [System.Windows.SystemParameters]::WorkArea
$win.Left = $wa.Right - 220
$win.Top  = $wa.Top + 18

$http = New-Object System.Net.Http.HttpClient
$http.Timeout = [TimeSpan]::FromSeconds(4)

function Invoke-ApiJson([string]$method, [string]$path, $bodyObj = $null) {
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

$script:lastData = $null
function Keep-OnScreen {
  $win.UpdateLayout()
  $waNow = [System.Windows.SystemParameters]::WorkArea
  if ($win.Left + $win.ActualWidth -gt $waNow.Right) { $win.Left = [Math]::Max($waNow.Left, $waNow.Right - $win.ActualWidth) }
  if ($win.Top + $win.ActualHeight -gt $waNow.Bottom) { $win.Top = [Math]::Max($waNow.Top, $waNow.Bottom - $win.ActualHeight) }
  if ($win.Left -lt $waNow.Left) { $win.Left = $waNow.Left }
  if ($win.Top -lt $waNow.Top) { $win.Top = $waNow.Top }
}

function Render-Rows($data) {
  $RowsHost.Children.Clear()
  foreach ($svc in $data.services) {
    $rowBorder = New-Object System.Windows.Controls.Border
    $rowBorder.Background = Brush $theme.colors.rowBg
    $rowBorder.BorderBrush = Brush $theme.colors.rowBorder
    $rowBorder.BorderThickness = New-Object System.Windows.Thickness(1)
    $rowBorder.CornerRadius = New-Object System.Windows.CornerRadius(7)
    $rowBorder.Padding = New-Object System.Windows.Thickness(10, 8, 10, 8)
    $rowBorder.Margin = New-Object System.Windows.Thickness(0, 0, 0, 7)

    $dp = New-Object System.Windows.Controls.DockPanel
    $dp.LastChildFill = $true

    # Right buttons
    $btns = New-Object System.Windows.Controls.StackPanel
    $btns.Orientation = "Horizontal"
    $btns.VerticalAlignment = "Center"
    [System.Windows.Controls.DockPanel]::SetDock($btns, "Right")

    $svcId = [string]$svc.id
    $btnRestart = New-Object System.Windows.Controls.Button
    $btnRestart.Content = "重启"
    $btnRestart.Style = $win.FindResource("HudBtn")
    $btnRestart.Margin = New-Object System.Windows.Thickness(0, 0, 5, 0)
    $btnRestart.Tag = $svcId
    $btnRestart.Add_Click({
      param($sender, $e)
      $FooterStatus.Text = "正在重启 $($sender.Tag)..."
      [void](Invoke-ApiJson "POST" "/api/action" @{ action = "restart"; id = $sender.Tag })
      Refresh-Status $true
    })

    $btnToggle = New-Object System.Windows.Controls.Button
    $btnToggle.Content = $(if ($svc.running) { "停" } else { "启" })
    $btnToggle.Style = $win.FindResource($(if ($svc.running) { "DangerBtn" } else { "HudBtn" }))
    $btnToggle.Margin = New-Object System.Windows.Thickness(0, 0, 5, 0)
    $btnToggle.Tag = @{ id = $svcId; action = $(if ($svc.running) { "stop" } else { "start" }) }
    $btnToggle.Add_Click({
      param($sender, $e)
      $t = $sender.Tag
      $FooterStatus.Text = "执行 $($t.action) $($t.id)..."
      [void](Invoke-ApiJson "POST" "/api/action" @{ action = $t.action; id = $t.id })
      Refresh-Status $true
    })

    $btnLog = New-Object System.Windows.Controls.Button
    $btnLog.Content = "日志"
    $btnLog.Style = $win.FindResource("HudBtn")
    $btnLog.Tag = $svcId
    $btnLog.Add_Click({
      param($sender, $e)
      $id = $sender.Tag
      $logRes = Invoke-ApiJson "GET" "/api/logs?name=$id&lines=20"
      $LogTitle.Text = "日志 · $id（最近 20 行）"
      if ($logRes -and $logRes.lines -and $logRes.lines.Count -gt 0) {
        $LogText.Text = ($logRes.lines -join "`n")
      } else {
        $LogText.Text = "（暂无日志内容）"
      }
      $LogDrawer.Visibility = "Visible"
      Keep-OnScreen
    })

    [void]$btns.Children.Add($btnRestart)
    [void]$btns.Children.Add($btnToggle)
    [void]$btns.Children.Add($btnLog)
    [void]$dp.Children.Add($btns)

    # Left status dot + text
    $left = New-Object System.Windows.Controls.StackPanel
    $left.Orientation = "Horizontal"
    $left.VerticalAlignment = "Center"

    $dot = New-Object System.Windows.Shapes.Ellipse
    $dot.Width = 10
    $dot.Height = 10
    $dot.Fill = LightBrush $svc.light
    $dot.Margin = New-Object System.Windows.Thickness(0, 0, 9, 0)
    $dot.VerticalAlignment = "Center"
    [void]$left.Children.Add($dot)

    $txtStack = New-Object System.Windows.Controls.StackPanel
    $tName = New-Object System.Windows.Controls.TextBlock
    $tName.Text = [string]$svc.label
    $tName.Foreground = Brush $theme.colors.textPrimary
    $tName.FontFamily = $theme.metrics.fontFamily
    $tName.FontSize = 12.5
    $tName.FontWeight = "SemiBold"

    $portStr = if ($svc.port) { ":$($svc.port)" } else { "SSE" }
    $pidStr  = if ($svc.pid) { "PID $($svc.pid)" } else { "PID -" }
    $upStr   = FmtUptime $svc.uptime_s
    $shortDetail = ([string]$svc.detail) -replace '^端口 :\d+\s*', '' -replace '^SSE 在线 ·\s*', ''
    $tSub = New-Object System.Windows.Controls.TextBlock
    $tSub.Text = "$portStr · $pidStr · $upStr · $shortDetail"
    $tSub.Foreground = Brush $theme.colors.textSecondary
    $tSub.FontFamily = $theme.metrics.monoFamily
    $tSub.FontSize = 10.5
    $tSub.TextTrimming = "CharacterEllipsis"
    $tSub.MaxWidth = 250

    [void]$txtStack.Children.Add($tName)
    [void]$txtStack.Children.Add($tSub)
    [void]$left.Children.Add($txtStack)
    [void]$dp.Children.Add($left)

    $rowBorder.Child = $dp
    [void]$RowsHost.Children.Add($rowBorder)
  }
}

function Refresh-Status([bool]$fresh = $false) {
  $q = if ($fresh) { "/api/status?fresh=1" } else { "/api/status" }
  $data = Invoke-ApiJson "GET" $q
  if (-not $data) {
    $CapsuleQuota.Text = "API 离线"
    $FooterStatus.Text = "无法连接 $ApiUrl"
    foreach ($d in $Dots) { $d.Fill = Brush $theme.colors.lightRed }
    return
  }
  $script:lastData = $data
  for ($i = 0; $i -lt 4; $i++) {
    if ($i -lt $data.services.Count) {
      $svc = $data.services[$i]
      $Dots[$i].Fill = LightBrush $svc.light
      $Dots[$i].ToolTip = "$($svc.label) · $($svc.detail)"
    }
  }
  $wakeText = [string]$data.summary.a2a_wake_text
  $CapsuleQuota.Text = "A2A $wakeText"
  $brokenNote = if ($data.summary.a2a_broken_count -gt 0) { " · 熔断$($data.summary.a2a_broken_count)" } else { "" }
  $PanelQuota.Text = "A2A $wakeText$brokenNote · 0 Token"
  $FooterStatus.Text = "更新 $($data.ts.Substring(11,8)) · 正常 $($data.summary.healthy)/$($data.summary.total)"

  if ($PanelBorder.Visibility -eq "Visible") {
    Render-Rows $data
  }
}

# Capsule drag vs click detection
$script:dragStart = $null
$CapsuleBorder.Add_MouseLeftButtonDown({
  param($s, $e)
  $script:dragStart = $win.PointToScreen($e.GetPosition($win))
  $win.DragMove()
  $endPt = [System.Windows.Input.Mouse]::GetPosition($win)
  $curScreen = $win.PointToScreen($endPt)
  $dist = [Math]::Sqrt([Math]::Pow($curScreen.X - $script:dragStart.X, 2) + [Math]::Pow($curScreen.Y - $script:dragStart.Y, 2))
  if ($dist -lt 5) {
    $CapsuleBorder.Visibility = "Collapsed"
    $PanelBorder.Visibility = "Visible"
    if ($script:lastData) { Render-Rows $script:lastData } else { Refresh-Status $true }
    Keep-OnScreen
  } else {
    Keep-OnScreen
  }
})

$PanelHeader.Add_MouseLeftButtonDown({
  param($s, $e)
  if ($e.LeftButton -eq "Pressed") { $win.DragMove(); Keep-OnScreen }
})

$BtnCollapse.Add_Click({
  $LogDrawer.Visibility = "Collapsed"
  $PanelBorder.Visibility = "Collapsed"
  $CapsuleBorder.Visibility = "Visible"
  Keep-OnScreen
})
$BtnExit.Add_Click({ $win.Close() })
$BtnCloseLog.Add_Click({ $LogDrawer.Visibility = "Collapsed"; Keep-OnScreen })
$BtnRefresh.Add_Click({ Refresh-Status $true })
$BtnResetA2A.Add_Click({
  $FooterStatus.Text = "正在重置 A2A 熔断..."
  [void](Invoke-ApiJson "POST" "/api/action" @{ action = "circuit-reset"; all = $true })
  Refresh-Status $true
})

function Save-VisualPng([System.Windows.UIElement]$el, [string]$outPath) {
  $win.UpdateLayout()
  $w = [int][Math]::Ceiling($el.ActualWidth + 24)
  $h = [int][Math]::Ceiling($el.ActualHeight + 24)
  if ($w -lt 10 -or $h -lt 10) { return }
  $rtb = New-Object System.Windows.Media.Imaging.RenderTargetBitmap($w, $h, 96, 96, [System.Windows.Media.PixelFormats]::Pbgra32)
  $dv = New-Object System.Windows.Media.DrawingVisual
  $dc = $dv.RenderOpen()
  $dc.DrawRectangle((Brush "#FF14100B"), $null, (New-Object System.Windows.Rect(0, 0, $w, $h)))
  $vb = New-Object System.Windows.Media.VisualBrush($el)
  $vb.Stretch = "None"
  $dc.DrawRectangle($vb, $null, (New-Object System.Windows.Rect(12, 12, $el.ActualWidth, $el.ActualHeight)))
  $dc.Close()
  $rtb.Render($dv)
  $enc = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
  $enc.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($rtb))
  $fs = [System.IO.File]::Open($outPath, [System.IO.FileMode]::Create)
  $enc.Save($fs)
  $fs.Close()
}

if ($isCapture) {
  $win.Left = -2000
  $win.Top = -2000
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
      if ($script:lastData) { Render-Rows $script:lastData }
      Save-VisualPng $PanelBorder $CaptureExpanded
    }
    $win.Close()
  })
  [void]$win.ShowDialog()
  exit 0
}

# Normal live mode: 3s local polling (0 LLM tokens)
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromSeconds(3)
$timer.Add_Tick({ Refresh-Status $false })
$win.Add_Loaded({
  Refresh-Status $true
  $timer.Start()
})
$win.Add_Closed({
  $timer.Stop()
  if ($mutex) { try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {} }
})

[void]$win.ShowDialog()
