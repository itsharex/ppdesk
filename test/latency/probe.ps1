# 延迟测量探针（在被控端 Windows 的桌面会话里运行）：全屏置顶的灰色窗口，左上角一块「指示块」，
# 鼠标在屏幕左半边时为黑色、右半边时为白色（收到 WM_MOUSEMOVE 立刻同步重画）。
# 控制端逐帧看指示块颜色和光标位置，就能算出「发出鼠标移动 → 画面上看到变化」的时间。
# 每次收到鼠标移动都记一行到日志：收到时刻(ms, 系统时间) 重画完成时刻 x y 半边 是否翻转
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File probe.ps1 [-Minutes 20] [-Log C:\path\probe.log]
# 到时间自动退出；按 Esc 也会退出。
param([int]$Minutes = 20, [string]$Log = "$env:USERPROFILE\pplat\probe.log")
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class PpLatProbe : Form {
  [DllImport("kernel32.dll")] static extern void GetSystemTimePreciseAsFileTime(out long ft);
  public static double NowMs() { long ft; GetSystemTimePreciseAsFileTime(out ft); return (ft - 116444736000000000L) / 10000.0; }
  Panel ind; int side = -1; StreamWriter log; int lastX = -1, lastY = -1;
  public PpLatProbe(string logPath, int minutes) {
    Text = "pp-latency-probe";
    FormBorderStyle = FormBorderStyle.None;
    StartPosition = FormStartPosition.Manual;
    Bounds = Screen.PrimaryScreen.Bounds;
    TopMost = true;
    ShowInTaskbar = false;
    BackColor = Color.FromArgb(128, 128, 128);
    ind = new Panel();
    ind.Bounds = new Rectangle(0, 0, 320, 240);
    ind.BackColor = Color.Black;
    Controls.Add(ind);
    MouseMove += (s, e) => OnMove();
    ind.MouseMove += (s, e) => OnMove();
    Directory.CreateDirectory(Path.GetDirectoryName(logPath));
    log = new StreamWriter(logPath, true);
    log.AutoFlush = true;
    log.WriteLine("# start " + NowMs().ToString("F3") + " screen " + Bounds.Width + "x" + Bounds.Height);
    var t = new Timer();
    t.Interval = Math.Max(1, minutes) * 60000;
    t.Tick += (s, e) => Close();
    t.Start();
    KeyPreview = true;
    KeyDown += (s, e) => { if (e.KeyCode == Keys.Escape) Close(); };
    FormClosed += (s, e) => { try { log.WriteLine("# end " + NowMs().ToString("F3")); log.Close(); } catch { } };
  }
  void OnMove() {
    double t0 = NowMs();
    Point p = Cursor.Position;
    if (p.X == lastX && p.Y == lastY) return;
    lastX = p.X; lastY = p.Y;
    int s = p.X < Bounds.Left + Bounds.Width / 2 ? 0 : 1;
    bool flip = s != side;
    if (flip) {
      side = s;
      ind.BackColor = s == 0 ? Color.Black : Color.White;
      ind.Refresh();
    }
    log.WriteLine(string.Format("{0:F3} {1:F3} {2} {3} {4} {5}", t0, NowMs(), p.X, p.Y, s, flip ? 1 : 0));
  }
}
"@
[System.Windows.Forms.Application]::EnableVisualStyles()
$f = New-Object PpLatProbe($Log, $Minutes)
[System.Windows.Forms.Application]::Run($f)
