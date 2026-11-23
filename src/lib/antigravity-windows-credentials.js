const path = require("node:path");
const { runCommand } = require("./command-runner");

// agy stores its UTF-8 payload as a generic Windows credential. Send the blob
// straight to the parent pipe so PowerShell cannot re-encode it or log its value.
const READ_CREDENTIAL = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class AntigravityCredential {
    [StructLayout(LayoutKind.Sequential)]
    private struct Entry {
        public uint Flags, Type;
        public IntPtr TargetName, Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll")]
    private static extern void CredFree(IntPtr credential);

    public static void CopyToStdout() {
        const uint GenericCredential = 1;
        IntPtr credential;
        if (!CredReadW("gemini:antigravity", GenericCredential, 0, out credential)) return;
        try {
            var entry = (Entry)Marshal.PtrToStructure(credential, typeof(Entry));
            if (entry.CredentialBlobSize == 0) return;
            var bytes = new byte[entry.CredentialBlobSize];
            Marshal.Copy(entry.CredentialBlob, bytes, 0, bytes.Length);
            Console.OpenStandardOutput().Write(bytes, 0, bytes.Length);
        } finally {
            CredFree(credential);
        }
    }
}
'@
[AntigravityCredential]::CopyToStdout()
`, "utf16le").toString("base64");

async function readAntigravityWindowsCredential({ commandRunner, timeoutMs, signal }) {
  if (timeoutMs <= 0 || signal?.aborted) return null;
  const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const result = await runCommand(commandRunner, powershell,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", READ_CREDENTIAL],
      { timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 16 * 1024 });
    return result?.status === 0 && !result.error ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

module.exports = { readAntigravityWindowsCredential };
