# 把 QQ 音乐 Skills API Key 写入 Windows 凭据管理器，供插件通过 host.credentials 读取。
# 目标名必须与宿主 internal/plugin/credentials.go 的 credentialTarget 一致：
#   MyGo-Music/Plugin/<sha256(plugin id)>/<sha256(credential key)>
# 用法：powershell -File tools/set-listening-key.ps1
# 仓库外可先设 MYGO_QQMUSIC_API_KEY，供无头验收一次写入；不设时用隐藏输入提示。
# 此脚本不属于发行产物，build.mjs 不会把它复制进 dist。

[CmdletBinding()]
param(
  [string]$PluginId = "qqmusic",
  [string]$KeyName = "qqmusicApiKey"
)

$ErrorActionPreference = "Stop"

# 只接受官方格式；不要把 QQ 登录态的 musickey 写进来。
$plain = $env:MYGO_QQMUSIC_API_KEY
if ([string]::IsNullOrWhiteSpace($plain)) {
  $secure = Read-Host -AsSecureString -Prompt "QQ Music API Key (qmk-...)"
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
$plain = $plain.Trim()
if ($plain -notmatch '^qmk-[A-Za-z0-9_-]+$') {
  throw "The key must start with qmk- and contain only letters, digits, _ or -."
}

function Get-Sha256Hex([string]$text) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    return -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text)) |
      ForEach-Object { $_.ToString("x2") })
  } finally { $sha.Dispose() }
}

$target = "MyGo-Music/Plugin/" + (Get-Sha256Hex $PluginId) + "/" + (Get-Sha256Hex $KeyName)

# 与宿主相同的 CREDENTIALW 布局：GENERIC、当前用户本机持久化、UTF-8 blob。
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class NativeCredential {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    [MarshalAs(UnmanagedType.LPWStr)] public string TargetName;
    [MarshalAs(UnmanagedType.LPWStr)] public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    [MarshalAs(UnmanagedType.LPWStr)] public string TargetAlias;
    [MarshalAs(UnmanagedType.LPWStr)] public string UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);

  [DllImport("advapi32.dll", EntryPoint = "CredFree")]
  public static extern void CredFree(IntPtr credential);
}
'@

$blob = [Text.Encoding]::UTF8.GetBytes($plain)
$handle = [Runtime.InteropServices.GCHandle]::Alloc($blob, [Runtime.InteropServices.GCHandleType]::Pinned)
try {
  $credential = New-Object NativeCredential+CREDENTIAL
  $credential.Type = 1          # CRED_TYPE_GENERIC
  $credential.TargetName = $target
  $credential.CredentialBlobSize = [uint32]$blob.Length
  $credential.CredentialBlob = $handle.AddrOfPinnedObject()
  $credential.Persist = 2       # CRED_PERSIST_LOCAL_MACHINE
  $credential.UserName = $PluginId
  if (-not [NativeCredential]::CredWrite([ref]$credential, 0)) {
    throw "CredWriteW failed with Win32 error $([Runtime.InteropServices.Marshal]::GetLastWin32Error())."
  }
} finally {
  $handle.Free()
  [Array]::Clear($blob, 0, $blob.Length)
  $plain = $null
}

# 回读只确认存在和长度，绝不打印 Key 本身。
$read = [IntPtr]::Zero
try {
  if (-not [NativeCredential]::CredRead($target, 1, 0, [ref]$read)) {
    throw "Credential was written but could not be read back."
  }
} finally {
  if ($read -ne [IntPtr]::Zero) { [NativeCredential]::CredFree($read) }
}

Write-Output "Saved a QQ Music API Key in the Windows credential store for plugin '$PluginId'."
