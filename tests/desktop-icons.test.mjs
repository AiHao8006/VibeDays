import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { scriptsRoot as root } from '../shared/paths.mjs';

function execute(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', bytes => { output += bytes; }); child.stderr.on('data', bytes => { output += bytes; });
    child.once('error', reject); child.once('close', code => code === 0 ? resolve(output) : reject(new Error(output)));
  });
}

test('tray resources contain small/high-DPI frames and a transparent macOS template', async () => {
  for (const theme of ['light', 'dark']) {
    const ico = await fs.readFile(path.join(root, 'desktop', 'assets', `tray-${theme}.ico`));
    assert.equal(ico.readUInt16LE(2), 1);
    const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + i * 16] || 256);
    assert.deepEqual(sizes, [16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 64]);
    for (let i = 0; i < sizes.length; i++) {
      const length = ico.readUInt32LE(6 + i * 16 + 8), offset = ico.readUInt32LE(6 + i * 16 + 12);
      assert.ok(length > 0 && offset + length <= ico.length);
    }
  }
  const png = await fs.readFile(path.join(root, 'desktop', 'assets', 'tray-template.png'));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), 72); assert.equal(png.readUInt32BE(20), 72);
  assert.ok([4, 6].includes(png[25]), 'The template must retain alpha, including its gray area.');
});

test('Windows switches the real NotifyIcon resource without restart and selects matching DPI frames', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const parent = path.join(root, '.local', 'tests'); await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parent, 'tray-icons-'));
  t.after(async () => {
    const relative = path.relative(parent, directory);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const harness = path.join(directory, 'IconTest.cs'), executable = path.join(directory, 'IconTest.exe');
  await fs.writeFile(harness, `using System; using System.Drawing; using System.Windows.Forms; using System.Runtime.InteropServices;
class IconTest {
  [DllImport("shcore.dll")] static extern int GetProcessDpiAwareness(IntPtr process,out int awareness);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string className,string title);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] static extern int GetSystemMetricsForDpi(int index,uint dpi);
  static void Check(bool value) { if (!value) throw new Exception("Tray icon behavior failed."); }
  static double Brightness(Icon icon) {
    using (var bitmap = icon.ToBitmap()) { double total=0,weight=0;
      for(int y=0;y<bitmap.Height;y++) for(int x=0;x<bitmap.Width;x++) { var p=bitmap.GetPixel(x,y); total+=(p.R+p.G+p.B)*p.A/3.0; weight+=p.A; }
      Check(weight>0); Check(bitmap.GetPixel(0,0).A==0); return total/weight;
    }
  }
  [STAThread] static void Main() {
    int awareness; Check(GetProcessDpiAwareness(IntPtr.Zero,out awareness)==0 && awareness==2);
    IntPtr taskbar=FindWindow("Shell_TrayWnd",null); uint dpi=taskbar!=IntPtr.Zero?GetDpiForWindow(taskbar):GetDpiForSystem();
    int physicalWidth=GetSystemMetricsForDpi(49,dpi),physicalHeight=GetSystemMetricsForDpi(50,dpi);
    Check(TrayIcons.ReadSize()==new Size(physicalWidth,physicalHeight));
    using(var actualIcon=new NotifyIcon()) using(var actualController=new TrayIcons(actualIcon)) {
      Check(actualIcon.Icon.Width==physicalWidth && actualIcon.Icon.Height==physicalHeight);
    }
    Check(TrayIcons.ResolveLightBackground(0,false,Color.Black)==false);
    Check(TrayIcons.ResolveLightBackground(1,false,Color.White)==true);
    Check(TrayIcons.ResolveLightBackground(1,true,Color.White)==false);
    Check(TrayIcons.ResolveLightBackground(0,true,Color.Black)==true);
    Check(TrayIcons.ResolveLightBackground(null,false,Color.Black)==true);
    Check(TrayIcons.ResolveLightBackground(null,false,Color.White)==false);
    foreach(int size in new[]{16,20,24,28,32,36,40,44,48,52,56,60,64}) {
      using(var light=TrayIcons.Load(true,new Size(size,size))) using(var dark=TrayIcons.Load(false,new Size(size,size))) {
        Check(light.Width==size && light.Height==size && dark.Width==size && dark.Height==size);
        Check(Brightness(light)<170 && Brightness(dark)>170);
        using(var a=light.ToBitmap()) using(var b=dark.ToBitmap())
          for(int y=0;y<size;y++) for(int x=0;x<size;x++) Check(a.GetPixel(x,y).A==b.GetPixel(x,y).A);
      }
    }
    bool lightBackground=true; int pixels=16;
    using(var icon=new NotifyIcon()) {
      using(var controller=new TrayIcons(icon,delegate{return lightBackground;},delegate{return new Size(pixels,pixels);})) {
        icon.Visible=true; Check(controller.LightBackground && Brightness(icon.Icon)<170);
        Icon same=icon.Icon; controller.Refresh(); Check(Object.ReferenceEquals(same,icon.Icon));
        lightBackground=false; controller.Refresh(); Check(!controller.LightBackground && Brightness(icon.Icon)>170);
        pixels=36; controller.Refresh(); Check(icon.Icon.Width==36 && !controller.LightBackground);
        Icon ordinary=icon.Icon; controller.SetWarning(true); Check(!Object.ReferenceEquals(ordinary,icon.Icon));
        using(var marked=icon.Icon.ToBitmap()) { var p=marked.GetPixel(27,27); Check(p.R>200 && p.G>150 && p.B<80); }
        Icon warning=icon.Icon; controller.Refresh(); Check(Object.ReferenceEquals(warning,icon.Icon));
        controller.SetWarning(false); Check(!Object.ReferenceEquals(warning,icon.Icon));
        using(var restored=icon.Icon.ToBitmap()) using(var original=TrayIcons.Load(false,new Size(36,36))) using(var expected=original.ToBitmap())
          for(int y=0;y<36;y++) for(int x=0;x<36;x++) Check(restored.GetPixel(x,y)==expected.GetPixel(x,y));
        for(int i=0;i<40;i++){lightBackground=!lightBackground; controller.Refresh(); Check(controller.LightBackground==lightBackground);}
        icon.Visible=false;
      }
      Check(icon.Icon==null);
    }
    Console.WriteLine("theme-switch,dpi,transparency,system-mode,high-contrast: passed");
    Console.WriteLine("Physical taskbar DPI="+dpi+", selected frame="+physicalWidth+", process awareness="+awareness);
  }
}`);
  const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const resources = ['light', 'dark'].map(theme => '/resource:' + path.join(root, 'desktop', 'assets', `tray-${theme}.ico`) + ',VibeDays.Tray.' + (theme === 'light' ? 'Light' : 'Dark') + '.ico');
  await execute(compiler, ['/nologo', '/target:exe', '/out:' + executable, '/win32manifest:' + path.join(root, 'desktop', 'windows', 'app.manifest'), '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll', ...resources, path.join(root, 'desktop', 'windows', 'TrayIcons.cs'), harness], root);
  const result = await execute(executable, [], directory);
  assert.match(result, /theme-switch,dpi,transparency,system-mode,high-contrast: passed/);
  t.diagnostic(result.trim());
});
