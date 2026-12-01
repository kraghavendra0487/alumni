// AlumniSetup.exe: the installer for the Alumni app, and also its uninstaller.
//
// It is one small program with the app's files attached to its end as a zip:
//
//   [ this program ][ zip of installer/stage ][ zip size, 8 bytes ][ marker, 16 bytes ]
//
// Built by installer/build.mjs with the C# compiler that is part of Windows
// (.NET Framework 4), so it must stay within C# 5 and needs no extra tools.
//
//   AlumniSetup.exe                         the normal installer window
//   AlumniSetup.exe /silent [/dir=PATH] [/noshortcuts]    install without a window (used to test)
//   Uninstall.exe [/silent]                 the same program without the zip, in the install folder
//   setup-stub.exe /pack STAGE OUTPUT       attach the files (used by the build)
//   AlumniSetup.exe /picture FILE.png       save a picture of the window (used to check the layout)

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Alumni Setup")]
[assembly: AssemblyProduct("Alumni")]
[assembly: AssemblyCompany("Alumni Office")]

// A part of a file, read as if it were a file of its own.
sealed class Slice : Stream
{
    readonly Stream inner;
    readonly long start, length;
    long position;

    public Slice(Stream inner, long start, long length)
    {
        this.inner = inner;
        this.start = start;
        this.length = length;
    }

    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return true; } }
    public override bool CanWrite { get { return false; } }
    public override long Length { get { return length; } }
    public override long Position { get { return position; } set { position = value; } }

    public override int Read(byte[] buffer, int offset, int count)
    {
        long left = length - position;
        if (left <= 0) return 0;
        if (count > left) count = (int)left;
        inner.Position = start + position;
        int n = inner.Read(buffer, offset, count);
        position += n;
        return n;
    }

    public override long Seek(long offset, SeekOrigin origin)
    {
        if (origin == SeekOrigin.Begin) position = offset;
        else if (origin == SeekOrigin.Current) position += offset;
        else position = length + offset;
        return position;
    }

    public override void Flush() { }
    public override void SetLength(long value) { throw new NotSupportedException(); }
    public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
}

// A problem worth showing to the person as it is, without technical detail.
sealed class Problem : Exception
{
    public Problem(string message) : base(message) { }
}

static class Files
{
    const int TailSize = 24;
    static readonly byte[] MarkerBytes = Encoding.ASCII.GetBytes("ALUMNI-PAYLOAD-1"); // 16 characters

    public static string Self { get { return Application.ExecutablePath; } }

    // Where the attached zip starts in this program's own file, or -1 if nothing is attached.
    public static long ZipStart(FileStream file, out long zipSize)
    {
        zipSize = 0;
        if (file.Length <= TailSize) return -1;
        byte[] tail = new byte[TailSize];
        file.Seek(-TailSize, SeekOrigin.End);
        int got = 0;
        while (got < TailSize)
        {
            int n = file.Read(tail, got, TailSize - got);
            if (n <= 0) return -1;
            got += n;
        }
        for (int i = 0; i < 16; i++) if (tail[8 + i] != MarkerBytes[i]) return -1;
        zipSize = BitConverter.ToInt64(tail, 0);
        long start = file.Length - TailSize - zipSize;
        return zipSize > 0 && start > 0 ? start : -1;
    }

    // Used by the build: writes OUTPUT = this program + a zip of everything in STAGE.
    public static int Pack(string stage, string output)
    {
        stage = Path.GetFullPath(stage).TrimEnd('\\');
        output = Path.GetFullPath(output);
        string zipPath = output + ".zip.part";
        string partPath = output + ".part";
        int count = 0;
        long plain = 0;

        using (FileStream zipFile = new FileStream(zipPath, FileMode.Create, FileAccess.ReadWrite))
        using (ZipArchive zip = new ZipArchive(zipFile, ZipArchiveMode.Create))
        {
            foreach (string path in Directory.GetFiles(stage, "*", SearchOption.AllDirectories))
            {
                string name = path.Substring(stage.Length + 1).Replace('\\', '/');
                // The model file does not get smaller when compressed: storing it as it is saves minutes.
                CompressionLevel level = name.StartsWith("models/blobs/") ? CompressionLevel.NoCompression : CompressionLevel.Optimal;
                ZipArchiveEntry entry = zip.CreateEntry(name, level);
                entry.LastWriteTime = File.GetLastWriteTime(path);
                using (Stream to = entry.Open())
                using (FileStream from = File.OpenRead(path))
                {
                    from.CopyTo(to, 1 << 20);
                    plain += from.Length;
                }
                count++;
            }
        }

        using (FileStream outFile = new FileStream(partPath, FileMode.Create, FileAccess.Write))
        {
            using (FileStream self = new FileStream(Self, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                long ignored;
                if (ZipStart(self, out ignored) >= 0) throw new Problem("This program already has files attached; pack with the plain one.");
                self.Position = 0;
                self.CopyTo(outFile);
            }
            long zipSize;
            using (FileStream zipFile = File.OpenRead(zipPath))
            {
                zipSize = zipFile.Length;
                zipFile.CopyTo(outFile, 1 << 20);
            }
            outFile.Write(BitConverter.GetBytes(zipSize), 0, 8);
            outFile.Write(MarkerBytes, 0, 16);
        }
        File.Delete(zipPath);
        if (File.Exists(output)) File.Delete(output);
        File.Move(partPath, output);
        Console.WriteLine("attached {0} files ({1:0.0} MB before compression)", count, plain / 1048576.0);
        return 0;
    }
}

static class Installer
{
    public const string AppName = "Alumni";
    const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Alumni";

    public static string DefaultFolder
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", AppName); }
    }
    static string StartMenuShortcut
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), AppName + ".lnk"); }
    }
    static string DesktopShortcut
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), AppName + ".lnk"); }
    }
    static string NodeExe(string folder) { return Path.Combine(folder, "runtime", "node.exe"); }
    static string Launcher(string folder) { return Path.Combine(folder, "app", "launcher.js"); }

    public static bool LooksInstalled(string folder)
    {
        return File.Exists(NodeExe(folder)) && File.Exists(Launcher(folder));
    }

    // The app is running when its copy of Node cannot be opened for writing.
    public static bool IsRunning(string folder)
    {
        string node = NodeExe(folder);
        if (!File.Exists(node)) return false;
        try
        {
            using (new FileStream(node, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { }
            return false;
        }
        catch (IOException) { return true; }
        catch (UnauthorizedAccessException) { return true; }
    }

    public static string VersionIn(ZipArchive zip)
    {
        ZipArchiveEntry entry = zip.GetEntry("app/config.json");
        if (entry == null) return "";
        using (StreamReader reader = new StreamReader(entry.Open(), Encoding.UTF8))
        {
            Match m = Regex.Match(reader.ReadToEnd(), "\"version\"\\s*:\\s*\"([^\"]+)\"");
            return m.Success ? m.Groups[1].Value : "";
        }
    }

    public static long TotalSize(ZipArchive zip)
    {
        long total = 0;
        foreach (ZipArchiveEntry entry in zip.Entries) total += entry.Length;
        return total;
    }

    // Copies every file out of the zip into "folder". progress(doneBytes, totalBytes) is called often.
    public static void Extract(ZipArchive zip, string folder, Action<long, long> progress)
    {
        folder = Path.GetFullPath(folder).TrimEnd('\\');
        if (IsRunning(folder)) throw new Problem("Alumni is running. Close the Alumni window, then try again.");

        long total = TotalSize(zip);
        string root = Path.GetPathRoot(folder);
        try
        {
            long free = new DriveInfo(root).AvailableFreeSpace;
            long needed = total + (200L << 20);
            if (free < needed)
            {
                throw new Problem(string.Format("Not enough free disk space on {0}. Alumni needs {1:0.0} GB and {2:0.0} GB is free.",
                    root, needed / 1073741824.0, free / 1073741824.0));
            }
        }
        catch (ArgumentException) { } // not a lettered drive: let the copy itself report a full disk

        Directory.CreateDirectory(folder);
        byte[] buffer = new byte[1 << 20];
        long done = 0;
        foreach (ZipArchiveEntry entry in zip.Entries)
        {
            if (entry.FullName.EndsWith("/")) continue;
            string target = Path.GetFullPath(Path.Combine(folder, entry.FullName.Replace('/', '\\')));
            if (!target.StartsWith(folder + "\\", StringComparison.OrdinalIgnoreCase)) throw new Problem("The installer file is damaged. Please copy it again.");
            Directory.CreateDirectory(Path.GetDirectoryName(target));
            if (target.EndsWith(".db", StringComparison.OrdinalIgnoreCase))
            {
                // Updating: working files left beside the old database must not be applied to the new one.
                File.Delete(target + "-wal");
                File.Delete(target + "-shm");
            }
            long written = 0;
            using (Stream from = entry.Open())
            using (FileStream to = new FileStream(target, FileMode.Create, FileAccess.Write))
            {
                int n;
                while ((n = from.Read(buffer, 0, buffer.Length)) > 0)
                {
                    to.Write(buffer, 0, n);
                    written += n;
                    done += n;
                    if (progress != null) progress(done, total);
                }
            }
            if (written != entry.Length) throw new Problem("The installer file is damaged. Please copy it again.");
            File.SetLastWriteTime(target, entry.LastWriteTime.DateTime);
        }
    }

    // The uninstaller is this same program without the attached files.
    public static void WriteUninstaller(string folder, FileStream self, long programSize)
    {
        using (FileStream to = new FileStream(Path.Combine(folder, "Uninstall.exe"), FileMode.Create, FileAccess.Write))
        {
            new Slice(self, 0, programSize).CopyTo(to);
        }
    }

    static void Shortcut(string file, string folder)
    {
        Type type = Type.GetTypeFromProgID("WScript.Shell");
        dynamic shell = Activator.CreateInstance(type);
        dynamic link = shell.CreateShortcut(file);
        link.TargetPath = NodeExe(folder);
        link.Arguments = "\"" + Launcher(folder) + "\"";
        link.WorkingDirectory = folder;
        link.IconLocation = Path.Combine(folder, "alumni.ico");
        link.Description = "Open the Alumni app";
        link.Save();
    }

    // Start menu entry, optional desktop shortcut, and the entry in "Add or remove programs".
    public static void Register(string folder, string version, bool desktop, long sizeBytes)
    {
        Shortcut(StartMenuShortcut, folder);
        if (desktop) Shortcut(DesktopShortcut, folder);
        using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallKey))
        {
            key.SetValue("DisplayName", AppName);
            key.SetValue("DisplayVersion", version);
            key.SetValue("Publisher", "Alumni Office");
            key.SetValue("InstallLocation", folder);
            key.SetValue("DisplayIcon", Path.Combine(folder, "alumni.ico"));
            key.SetValue("UninstallString", "\"" + Path.Combine(folder, "Uninstall.exe") + "\"");
            key.SetValue("NoModify", 1, RegistryValueKind.DWord);
            key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            key.SetValue("EstimatedSize", (int)(sizeBytes / 1024), RegistryValueKind.DWord);
        }
    }

    public static void Start(string folder)
    {
        ProcessStartInfo info = new ProcessStartInfo(NodeExe(folder), "\"" + Launcher(folder) + "\"");
        info.WorkingDirectory = folder;
        info.UseShellExecute = true;
        Process.Start(info);
    }

    // Removes the app. "folder" is where this Uninstall.exe sits.
    public static void Uninstall(string folder)
    {
        folder = Path.GetFullPath(folder).TrimEnd('\\');
        if (!LooksInstalled(folder) || folder.Length <= Path.GetPathRoot(folder).Length)
        {
            throw new Problem("Alumni was not found in this folder, so nothing was removed.");
        }
        if (IsRunning(folder)) throw new Problem("Alumni is running. Close the Alumni window, then try again.");

        // Shortcuts and the Windows entry belong to this copy only if Windows points at this folder.
        using (RegistryKey key = Registry.CurrentUser.OpenSubKey(UninstallKey))
        {
            string registered = key == null ? null : key.GetValue("InstallLocation") as string;
            if (registered != null && string.Equals(registered.TrimEnd('\\'), folder, StringComparison.OrdinalIgnoreCase))
            {
                File.Delete(StartMenuShortcut);
                File.Delete(DesktopShortcut);
                Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false);
            }
        }

        string self = Path.GetFullPath(Files.Self);
        foreach (string dir in Directory.GetDirectories(folder)) Directory.Delete(dir, true);
        foreach (string file in Directory.GetFiles(folder))
        {
            if (!string.Equals(file, self, StringComparison.OrdinalIgnoreCase)) File.Delete(file);
        }

        // A running program cannot delete its own file: a short command does it a moment after this exits.
        if (self.StartsWith(folder + "\\", StringComparison.OrdinalIgnoreCase) && self.IndexOfAny(new char[] { '"', '%' }) < 0)
        {
            string command = string.Format("/c ping -n 3 127.0.0.1 >nul & del \"{0}\" & rmdir \"{1}\"", self, folder);
            ProcessStartInfo info = new ProcessStartInfo("cmd.exe", command);
            info.CreateNoWindow = true;
            info.UseShellExecute = false;
            info.WorkingDirectory = Path.GetTempPath();
            Process.Start(info);
        }
    }
}

sealed class SetupWindow : Form
{
    readonly ZipArchive zip;
    readonly FileStream self;
    readonly long programSize;
    readonly string version;
    readonly string folder = Installer.DefaultFolder;

    readonly CheckBox desktop = new CheckBox();
    readonly ProgressBar bar = new ProgressBar();
    readonly Label status = new Label();
    readonly Button main = new Button();
    readonly Button close = new Button();
    readonly System.ComponentModel.BackgroundWorker worker = new System.ComponentModel.BackgroundWorker();
    bool busy, finished;
    readonly float scale = 1F;

    int Px(int size) { return (int)Math.Round(size * scale); }
    void Place(Control control, int x, int y, int width, int height)
    {
        control.SetBounds(Px(x), Px(y), Px(width), Px(height));
    }

    public SetupWindow(ZipArchive zip, FileStream self, long programSize)
    {
        this.zip = zip;
        this.self = self;
        this.programSize = programSize;
        version = Installer.VersionIn(zip);
        bool update = Installer.LooksInstalled(folder);

        // Sizes below are for a screen at 100%. They are scaled here by hand, because the
        // automatic scaling of Windows Forms stretches a multi-line text box twice.
        using (Graphics g = CreateGraphics()) scale = g.DpiX / 96F;
        SuspendLayout();
        AutoScaleMode = AutoScaleMode.None;
        Font = new Font("Segoe UI", 9F);
        Text = "Alumni Setup";
        ClientSize = new Size(Px(600), Px(500));
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.White;
        try { Icon = Icon.ExtractAssociatedIcon(Files.Self); } catch (Exception) { }

        Label title = new Label();
        title.Text = update ? "Update Alumni" : "Install Alumni";
        title.Font = new Font("Segoe UI Semibold", 16F);
        Place(title, 24, 18, 552, 36);

        Label about = new Label();
        about.Text = string.Format("Version {0}   ·   needs about {1:0.0} GB of disk space   ·   no administrator password needed",
            version, (Installer.TotalSize(zip) + (200L << 20)) / 1073741824.0);
        about.ForeColor = Color.FromArgb(90, 90, 90);
        Place(about, 26, 56, 552, 20);

        TextBox notice = new TextBox();
        notice.Multiline = true;
        notice.ReadOnly = true;
        notice.ScrollBars = ScrollBars.Vertical;
        notice.BackColor = Color.FromArgb(248, 248, 248);
        notice.BorderStyle = BorderStyle.FixedSingle;
        notice.TabStop = false;
        notice.Text = NoticeText();
        Place(notice, 24, 88, 552, 252);

        Label where = new Label();
        where.Text = (update ? "Alumni is already installed and will be updated in:\r\n" : "It will be installed in:\r\n") + folder;
        where.ForeColor = Color.FromArgb(90, 90, 90);
        Place(where, 24, 350, 552, 36);

        desktop.Text = "Create a desktop shortcut";
        desktop.Checked = true;
        Place(desktop, 26, 392, 300, 22);

        Place(bar, 24, 392, 552, 18);
        bar.Maximum = 1000;
        bar.Visible = false;

        Place(status, 24, 416, 552, 20);
        status.ForeColor = Color.FromArgb(90, 90, 90);
        status.Text = update ? "Your saved chats are kept. The student data is replaced by the copy in this installer." : "";

        main.Text = update ? "Update" : "Install";
        Place(main, 356, 452, 106, 30);
        main.Click += MainClicked;

        close.Text = "Cancel";
        Place(close, 470, 452, 106, 30);
        close.Click += delegate { Close(); };

        Controls.AddRange(new Control[] { title, about, notice, where, desktop, bar, status, main, close });
        AcceptButton = main;
        CancelButton = close;
        ResumeLayout(false);
        PerformLayout();

        worker.WorkerReportsProgress = true;
        worker.DoWork += delegate(object sender, System.ComponentModel.DoWorkEventArgs e)
        {
            bool wantDesktop = (bool)e.Argument;
            int last = -1;
            Installer.Extract(zip, folder, delegate(long done, long total)
            {
                int now = total > 0 ? (int)(done * 1000 / total) : 0;
                if (now != last) { last = now; worker.ReportProgress(now); }
            });
            Installer.WriteUninstaller(folder, self, programSize);
            Installer.Register(folder, version, wantDesktop, Installer.TotalSize(zip));
        };
        worker.ProgressChanged += delegate(object sender, System.ComponentModel.ProgressChangedEventArgs e)
        {
            bar.Value = Math.Min(e.ProgressPercentage, 1000);
            status.Text = string.Format("Copying files... {0}%", e.ProgressPercentage / 10);
        };
        worker.RunWorkerCompleted += Completed;

        Shown += delegate { ActiveControl = main; };
        FormClosing += delegate(object sender, FormClosingEventArgs e)
        {
            if (busy) e.Cancel = true; // a half-copied install would not work
        };
    }

    static string NoticeText()
    {
        using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("notice.txt"))
        {
            if (stream == null) return "";
            using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
            {
                return reader.ReadToEnd().Replace("\r\n", "\n").Replace("\n", "\r\n");
            }
        }
    }

    void MainClicked(object sender, EventArgs e)
    {
        if (finished)
        {
            try { Installer.Start(folder); }
            catch (Exception err) { MessageBox.Show(this, "Alumni could not be started: " + err.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning); }
            Close();
            return;
        }
        busy = true;
        main.Enabled = false;
        close.Enabled = false;
        desktop.Visible = false;
        bar.Visible = true;
        status.Text = "Copying files...";
        worker.RunWorkerAsync(desktop.Checked);
    }

    void Completed(object sender, System.ComponentModel.RunWorkerCompletedEventArgs e)
    {
        busy = false;
        close.Enabled = true;
        if (e.Error != null)
        {
            bar.Visible = false;
            desktop.Visible = true;
            main.Enabled = true;
            status.Text = "Not installed.";
            string message = e.Error is Problem ? e.Error.Message : "Alumni could not be installed.\r\n\r\n" + e.Error.Message;
            MessageBox.Show(this, message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        finished = true;
        bar.Value = 1000;
        status.Text = "Alumni is installed. You can open it any time from the Start menu.";
        main.Text = "Start Alumni";
        main.Enabled = true;
        close.Text = "Close";
        ActiveControl = main;
    }
}

static class Program
{
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    static string Option(string[] args, string name)
    {
        foreach (string arg in args)
        {
            if (arg.StartsWith("/" + name + "=", StringComparison.OrdinalIgnoreCase)) return arg.Substring(name.Length + 2);
        }
        return null;
    }
    static bool Flag(string[] args, string name)
    {
        foreach (string arg in args) if (string.Equals(arg, "/" + name, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    [STAThread]
    static int Main(string[] args)
    {
        bool silent = Flag(args, "silent");
        try
        {
            if (args.Length == 3 && args[0] == "/pack") return Files.Pack(args[1], args[2]);

            SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            FileStream self = new FileStream(Files.Self, FileMode.Open, FileAccess.Read, FileShare.Read);
            long zipSize;
            long zipStart = Files.ZipStart(self, out zipSize);
            string here = Path.GetDirectoryName(Path.GetFullPath(Files.Self));

            if (zipStart < 0)
            {
                self.Dispose();
                if (!Installer.LooksInstalled(here))
                {
                    throw new Problem("This copy of the Alumni installer is incomplete. Please copy or download it again.");
                }
                if (!silent)
                {
                    DialogResult answer = MessageBox.Show(
                        "Remove Alumni from this computer?\r\n\r\nThis deletes the program, its copy of the student data and your saved chats.",
                        "Remove Alumni", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
                    if (answer != DialogResult.Yes) return 0;
                }
                Installer.Uninstall(here);
                if (!silent) MessageBox.Show("Alumni has been removed.", "Remove Alumni", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 0;
            }

            if (!Environment.Is64BitOperatingSystem) throw new Problem("Alumni needs a 64-bit version of Windows 10 or 11.");

            using (self)
            using (ZipArchive zip = new ZipArchive(new Slice(self, zipStart, zipSize), ZipArchiveMode.Read))
            {
                if (silent)
                {
                    string folder = Option(args, "dir") ?? Installer.DefaultFolder;
                    Installer.Extract(zip, folder, null);
                    Installer.WriteUninstaller(folder, self, zipStart);
                    if (!Flag(args, "noshortcuts")) Installer.Register(Path.GetFullPath(folder).TrimEnd('\\'), Installer.VersionIn(zip), false, Installer.TotalSize(zip));
                    Console.WriteLine("installed in " + folder);
                    return 0;
                }

                SetupWindow window = new SetupWindow(zip, self, zipStart);
                string picture = Option(args, "picture");
                if (picture != null)
                {
                    // off-screen, so nothing flashes up while the build checks the layout
                    window.StartPosition = FormStartPosition.Manual;
                    window.Location = new Point(-30000, -30000);
                    window.ShowInTaskbar = false;
                    window.Show();
                    Application.DoEvents();
                    using (Bitmap image = new Bitmap(window.Width, window.Height))
                    {
                        window.DrawToBitmap(image, new Rectangle(0, 0, window.Width, window.Height));
                        image.Save(picture, System.Drawing.Imaging.ImageFormat.Png);
                    }
                    window.Close();
                    return 0;
                }
                Application.Run(window);
                return 0;
            }
        }
        catch (Exception err)
        {
            string message = err is Problem ? err.Message : "Something went wrong: " + err.Message;
            if (silent || (args.Length > 0 && args[0] == "/pack")) Console.Error.WriteLine(message);
            else MessageBox.Show(message, "Alumni Setup", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
    }
}
