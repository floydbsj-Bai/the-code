param(
    [Parameter(Mandatory = $true)][string]$Executable,
    [Parameter(Mandatory = $true)][string]$Icon
)
$ErrorActionPreference = 'Stop'
$Executable = (Resolve-Path -LiteralPath $Executable).Path
$Icon = (Resolve-Path -LiteralPath $Icon).Path
if ([IO.Path]::GetFileName($Executable) -ne 'IndependentAgent.exe') { throw 'Only the independent application executable may be branded.' }
if ((Get-AuthenticodeSignature -LiteralPath $Executable).Status -ne 'NotSigned') { throw 'Refusing to modify a signed or unrecognized executable.' }
if (Get-Process -Name IndependentAgent -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Executable }) { throw 'Close this application before changing its icon.' }

# Native resource APIs avoid downloading a resource editor or adding a package.
if (-not ('IndependentAgent.IconResources' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace IndependentAgent {
    public static class IconResources {
        public static void Commit(string temporary, string executable) { File.Replace(temporary, executable, null); }
        delegate bool NameCallback(IntPtr module, IntPtr type, IntPtr name, IntPtr param);
        delegate bool LanguageCallback(IntPtr module, IntPtr type, IntPtr name, ushort language, IntPtr param);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr LoadLibraryEx(string file, IntPtr reserved, uint flags);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool FreeLibrary(IntPtr module);
        [DllImport("kernel32.dll", EntryPoint="EnumResourceNamesW", SetLastError=true)] static extern bool EnumResourceNames(IntPtr module, IntPtr type, NameCallback callback, IntPtr param);
        [DllImport("kernel32.dll", EntryPoint="EnumResourceLanguagesW", SetLastError=true)] static extern bool EnumResourceLanguages(IntPtr module, IntPtr type, IntPtr name, LanguageCallback callback, IntPtr param);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr BeginUpdateResource(string file, bool deleteExisting);
        [DllImport("kernel32.dll", EntryPoint="UpdateResourceW", SetLastError=true)] static extern bool UpdateResource(IntPtr update, IntPtr type, IntPtr name, ushort language, byte[] data, uint size);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool EndUpdateResource(IntPtr update, bool discard);
        [DllImport("kernel32.dll", EntryPoint="FindResourceExW", SetLastError=true)] static extern IntPtr FindResourceEx(IntPtr module, IntPtr type, IntPtr name, ushort language);
        [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr LoadResource(IntPtr module, IntPtr resource);
        [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr LockResource(IntPtr resource);
        [DllImport("kernel32.dll", SetLastError=true)] static extern uint SizeofResource(IntPtr module, IntPtr resource);
        class Group { public int Id; public string Name; public ushort Language; }
        static void Check(bool condition) { if (!condition) throw new Win32Exception(Marshal.GetLastWin32Error()); }
        static IntPtr Name(Group group) { return group.Name == null ? new IntPtr(group.Id) : Marshal.StringToHGlobalUni(group.Name); }
        static void ReleaseName(Group group, IntPtr name) { if (group.Name != null) Marshal.FreeHGlobal(name); }
        static byte[] Read(IntPtr module, int type, IntPtr name, ushort language) {
            var resource = FindResourceEx(module, new IntPtr(type), name, language); Check(resource != IntPtr.Zero);
            uint size = SizeofResource(module, resource); Check(size > 0);
            var loaded = LoadResource(module, resource); Check(loaded != IntPtr.Zero);
            var pointer = LockResource(loaded); Check(pointer != IntPtr.Zero);
            var bytes = new byte[size]; Marshal.Copy(pointer, bytes, 0, (int)size); return bytes;
        }
        public static string Apply(string file, string icon) {
            byte[] ico = File.ReadAllBytes(icon);
            if (ico.Length < 6 || BitConverter.ToUInt16(ico,0) != 0 || BitConverter.ToUInt16(ico,2) != 1) throw new InvalidDataException("Invalid ICO header.");
            int count = BitConverter.ToUInt16(ico,4);
            if (count < 1 || count > 64 || ico.Length < 6 + 16 * count) throw new InvalidDataException("Invalid ICO directory.");
            var frames = new List<byte[]>();
            byte[] directory;
            using (var stream = new MemoryStream()) using (var writer = new BinaryWriter(stream)) {
                writer.Write((ushort)0); writer.Write((ushort)1); writer.Write((ushort)count);
                for (int i=0; i<count; i++) {
                    int entry = 6 + i * 16;
                    uint size = BitConverter.ToUInt32(ico,entry+8), offset = BitConverter.ToUInt32(ico,entry+12);
                    if (size == 0 || offset < 6+16*count || (ulong)offset+size > (ulong)ico.Length) throw new InvalidDataException("Invalid ICO frame.");
                    byte[] frame = new byte[size]; Buffer.BlockCopy(ico,(int)offset,frame,0,(int)size); frames.Add(frame);
                    writer.Write(ico,entry,12); writer.Write((ushort)(5001+i));
                }
                directory = stream.ToArray();
            }
            var groups = new List<Group>();
            IntPtr module = LoadLibraryEx(file,IntPtr.Zero,2); Check(module != IntPtr.Zero);
            try {
                NameCallback names = (m,t,n,p) => {
                    bool integer = n.ToInt64() <= 65535;
                    LanguageCallback languages = (lm,lt,ln,language,lp) => {
                        groups.Add(new Group { Id=integer ? n.ToInt32() : 0, Name=integer ? null : Marshal.PtrToStringUni(n), Language=language }); return true;
                    };
                    Check(EnumResourceLanguages(m,t,n,languages,IntPtr.Zero)); return true;
                };
                bool found = EnumResourceNames(module,new IntPtr(14),names,IntPtr.Zero);
                int error = Marshal.GetLastWin32Error();
                if (!found && error != 1813 && error != 1814 && error != 1815) throw new Win32Exception(error);
            } finally { FreeLibrary(module); }
            if (groups.Count == 0) groups.Add(new Group { Id=1, Language=1033 });
            IntPtr update = BeginUpdateResource(file,false); Check(update != IntPtr.Zero);
            try {
                foreach (ushort language in groups.Select(g=>g.Language).Distinct()) {
                    for (int i=0; i<count; i++) Check(UpdateResource(update,new IntPtr(3),new IntPtr(5001+i),language,frames[i],(uint)frames[i].Length));
                }
                foreach (var group in groups) {
                    var name = Name(group);
                    try { Check(UpdateResource(update,new IntPtr(14),name,group.Language,directory,(uint)directory.Length)); }
                    finally { ReleaseName(group,name); }
                }
                Check(EndUpdateResource(update,false)); update=IntPtr.Zero;
            } finally { if (update != IntPtr.Zero) EndUpdateResource(update,true); }
            module=LoadLibraryEx(file,IntPtr.Zero,2); Check(module != IntPtr.Zero);
            try {
                foreach (var group in groups) {
                    var name=Name(group);
                    try { if (!Read(module,14,name,group.Language).SequenceEqual(directory)) throw new InvalidDataException("Icon directory verification failed."); }
                    finally { ReleaseName(group,name); }
                    for (int i=0; i<count; i++) if (!Read(module,3,new IntPtr(5001+i),group.Language).SequenceEqual(frames[i])) throw new InvalidDataException("Icon image verification failed.");
                }
            } finally { FreeLibrary(module); }
            return "Verified " + count + " icon sizes across " + groups.Count + " resource groups/languages.";
        }
    }
}
'@
}
$temporary = Join-Path (Split-Path -Parent $Executable) ('.icon-update-' + [guid]::NewGuid().ToString('N') + '.exe')
try {
    Copy-Item -LiteralPath $Executable -Destination $temporary
    $result = [IndependentAgent.IconResources]::Apply($temporary, $Icon)
    [IndependentAgent.IconResources]::Commit($temporary, $Executable)
    Write-Output $result
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
}
