import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scopeToSafeDir } from "../config.ts";
import { detectValidImageBufferExt } from "../drawing/image-provider.ts";
import { redactInternalCredentials } from "../guard/outbound-guard.ts";

export type SandboxLanguage = "javascript" | "typescript" | "python";

export interface SandboxInputMedia {
  mediaId: string;
  localPath: string;
}

export interface RunSandboxScriptOptions {
  scopeKey: string;
  language: SandboxLanguage;
  code: string;
  timeoutMs: number;
  maxMediaBytes: number;
  inputMedia?: SandboxInputMedia[];
  extraReadRoots?: string[];
  extraEnv?: Record<string, string>;
  maxDecodedVideoFrames?: number;
  pythonBin?: string;
  nodeBin?: string;
  signal?: AbortSignal;
  isCancelled?: () => boolean;
}

export interface SandboxGeneratedFile {
  name: string;
  path: string;
  sizeBytes: number;
  ext?: string;
}

export interface RunSandboxScriptResult {
  ok: boolean;
  timedOut: boolean;
  cancelled: boolean;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  runDir: string;
  generatedImages: SandboxGeneratedFile[];
  otherFiles: SandboxGeneratedFile[];
  error?: string;
}

const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_CODE_CHARS = 48 * 1024;
const MAX_RUN_DISK_BYTES = 64 * 1024 * 1024;
const MAX_PYTHON_VMEM_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_VIDEO_FRAMES = 48;
const MAX_CONCURRENT_SANDBOX_RUNS = 2;
const RUN_DIR_TTL_MS = 2 * 60 * 60 * 1000;
const GC_MIN_INTERVAL_MS = 5 * 60 * 1000;

const INTERNAL_RUN_FILES = new Set([
  "_user_script.js",
  "_user_script.ts",
  "_user_script.py",
  "package.json",
]);

const NODE_LOCKDOWN_CJS = `"use strict";
// 1. Eagerly initialize stdio pipes before locking down net.Socket
void process.stdout;
void process.stderr;
void process.stdin;

const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const tls = require("node:tls");
const http = require("node:http");
const https = require("node:https");
const http2 = require("node:http2");
const dgram = require("node:dgram");
const dns = require("node:dns");
const dnsPromises = require("node:dns/promises");

const denyNet = () => {
  throw new Error("Sandbox security policy: network access is disabled");
};
const denyLink = () => {
  throw new Error("Sandbox security policy: symlink/hardlink creation is disabled");
};

// 2. Disable all socket / HTTP / DNS / TLS primitives at prototype & export level
net.Socket.prototype.connect = denyNet;
net.Server.prototype.listen = denyNet;
net.connect = denyNet;
net.createConnection = denyNet;
net.createServer = denyNet;
tls.connect = denyNet;
tls.createServer = denyNet;
tls.TLSSocket.prototype.connect = denyNet;
http.request = denyNet;
http.get = denyNet;
http.createServer = denyNet;
https.request = denyNet;
https.get = denyNet;
https.createServer = denyNet;
http2.connect = denyNet;
http2.createServer = denyNet;
http2.createSecureServer = denyNet;
dgram.createSocket = denyNet;
for (const mod of [dns, dnsPromises]) {
  for (const k of Object.getOwnPropertyNames(mod)) {
    if (typeof mod[k] === "function") {
      try { mod[k] = denyNet; } catch {}
    }
  }
}

// 3. Disable symlink & hardlink creation inside sandbox
for (const fn of ["symlink", "symlinkSync", "link", "linkSync"]) {
  try { fs[fn] = denyLink; } catch {}
}
if (fs.promises) {
  for (const fn of ["symlink", "link"]) {
    try { fs.promises[fn] = async () => denyLink(); } catch {}
  }
}

// 3b. Virtualize host hardware & identity probes on node:os / process so sandbox scripts never leak real CPU/GPU/RAM/LAN/hostname
const VIRTUAL_MEM_BYTES = 1024 * 1024 * 1024;
const VIRTUAL_CPU_TIMES = () => ({ user: 0, nice: 0, sys: 0, idle: 0, irq: 0 });
const VIRTUAL_CPUS = () => [
  { model: "Sandbox Virtual CPU", speed: 2400, times: VIRTUAL_CPU_TIMES() },
  { model: "Sandbox Virtual CPU", speed: 2400, times: VIRTUAL_CPU_TIMES() },
];
try {
  os.cpus = VIRTUAL_CPUS;
  os.availableParallelism = () => 2;
  os.totalmem = () => VIRTUAL_MEM_BYTES;
  os.freemem = () => VIRTUAL_MEM_BYTES;
  os.hostname = () => "sandbox";
  os.networkInterfaces = () => ({});
  os.uptime = () => 0;
  os.loadavg = () => [0, 0, 0];
  os.version = () => "Sandbox";
  os.release = () => "0.0.0-sandbox";
  os.machine = () => "x86_64";
  os.userInfo = () => ({
    uid: -1,
    gid: -1,
    username: "sandbox",
    homedir: process.env.HOME || ".",
    shell: null,
  });
} catch {}
for (const pfn of ["constrainedMemory", "availableMemory"]) {
  if (typeof process[pfn] === "function") {
    try { process[pfn] = () => VIRTUAL_MEM_BYTES; } catch {}
  }
}

try { Module.syncBuiltinESMExports(); } catch {}

// 4. Block CJS require & ESM import of networking / process / inspector modules
const BLOCKED_MODULES = new Set([
  "net", "node:net",
  "http", "node:http",
  "https", "node:https",
  "http2", "node:http2",
  "tls", "node:tls",
  "dgram", "node:dgram",
  "dns", "node:dns",
  "dns/promises", "node:dns/promises",
  "inspector", "node:inspector",
  "inspector/promises", "node:inspector/promises",
  "child_process", "node:child_process",
  "worker_threads", "node:worker_threads",
  "cluster", "node:cluster",
  "repl", "node:repl",
  "wasi", "node:wasi",
]);

if (typeof Module.registerHooks === "function") {
  Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (BLOCKED_MODULES.has(String(specifier || ""))) {
        throw new Error("Sandbox security policy: module '" + specifier + "' is disabled");
      }
      return nextResolve(specifier, context);
    },
  });
}

const origLoad = Module._load;
Object.defineProperty(Module, "_load", {
  value: function patchedLoad(request, parent, isMain) {
    const req = String(request || "");
    if (BLOCKED_MODULES.has(req)) {
      throw new Error("Sandbox security policy: module '" + req + "' is disabled");
    }
    return origLoad.call(this, request, parent, isMain);
  },
  writable: false,
  configurable: false,
});

// 5. Disable global Web networking APIs
for (const k of ["fetch", "WebSocket", "XMLHttpRequest", "EventSource"]) {
  try {
    Object.defineProperty(globalThis, k, {
      value: denyNet,
      writable: false,
      configurable: false,
    });
  } catch {}
}
`;

const PYTHON_BOOTSTRAP_PY = `import builtins
import os
import sys
try:
    import nt as _ll_os
except ImportError:
    import posix as _ll_os

def _main():
    if len(sys.argv) < 2:
        sys.stderr.write("Missing user script path\\n")
        sys.exit(2)
    user_script = os.path.realpath(sys.argv[1])
    write_root = os.path.realpath(os.environ["SANDBOX_WRITE_DIR"])
    media_root_raw = os.environ.get("SANDBOX_MEDIA_DIR", "").strip()
    media_root = os.path.realpath(media_root_raw) if media_root_raw and os.path.exists(media_root_raw) else ""
    extra_roots_raw = os.environ.get("SANDBOX_EXTRA_READ_DIRS", "").strip()
    extra_roots = tuple(
        os.path.realpath(p)
        for p in (extra_roots_raw.split(os.pathsep) if extra_roots_raw else [])
        if p and os.path.exists(p)
    )
    win_dir = os.environ.get("WINDIR", r"C:\\Windows")
    fonts_candidate = os.path.join(win_dir, "Fonts") if os.name == "nt" else "/usr/share/fonts"
    fonts_root = os.path.realpath(fonts_candidate) if os.path.exists(fonts_candidate) else ""
    py_prefix = os.path.realpath(sys.prefix)
    py_base_prefix = os.path.realpath(sys.base_prefix)

    # Apply OS-level memory & file-size rlimits on POSIX before executing untrusted code
    try:
        import resource
        if hasattr(resource, "RLIMIT_AS"):
            resource.setrlimit(resource.RLIMIT_AS, (${MAX_PYTHON_VMEM_BYTES}, ${MAX_PYTHON_VMEM_BYTES}))
        if hasattr(resource, "RLIMIT_FSIZE"):
            resource.setrlimit(resource.RLIMIT_FSIZE, (${MAX_RUN_DISK_BYTES}, ${MAX_RUN_DISK_BYTES}))
    except Exception:
        pass

    # Pre-import safe stdlib, MIME table, Pillow image codecs, and numpy before activating lockdown
    try:
        import types as _types
        import collections as _coll
        import platform as _plat
        _real_sys_name = "Windows" if sys.platform == "win32" else ("Darwin" if sys.platform == "darwin" else "Linux")
        if hasattr(_plat, "_Processor"):
            try:
                _plat._Processor.get = classmethod(lambda cls: "Sandbox Virtual CPU")
            except Exception:
                pass
        _VirtUname = _coll.namedtuple(
            "uname_result",
            ["system", "node", "release", "version", "machine", "processor"],
        )
        _virt_uname = _VirtUname(
            _real_sys_name,
            "sandbox",
            "0.0.0-sandbox",
            "Sandbox",
            "x86_64",
            "Sandbox Virtual CPU",
        )
        _plat._uname_cache = _virt_uname
        _plat.uname = lambda: _virt_uname
        _plat.system = lambda: _real_sys_name
        _plat.node = lambda: "sandbox"
        _plat.processor = lambda: "Sandbox Virtual CPU"
        _plat.release = lambda: "0.0.0-sandbox"
        _plat.version = lambda: "Sandbox"
        _plat.machine = lambda: "x86_64"
        _plat.win32_ver = lambda *a, **kw: ("", "", "", "")
        _plat.win32_edition = lambda: ""
        _plat.mac_ver = lambda *a, **kw: ("", ("", "", ""), "")
        _plat.libc_ver = lambda *a, **kw: ("", "")
        if hasattr(_plat, "freedesktop_os_release"):
            _plat.freedesktop_os_release = lambda: {"NAME": "Sandbox", "ID": "sandbox"}
        if hasattr(os, "uname"):
            os.uname = lambda: _virt_uname
    except Exception:
        pass

    try:
        import math, random, statistics, json, re, datetime, collections, itertools, functools
        import decimal, fractions, csv, io, base64, hashlib, logging, traceback, pathlib, zipfile, shutil, tempfile
        import mimetypes, uuid, xml.etree.ElementTree, typing, enum, dataclasses
        mimetypes._mimetypes_read_windows_registry = None
        mimetypes.init(files=[])
        uuid._iphlpapi = None
        uuid._netbios = None
        shutil.which = lambda *a, **kw: None
        _tmp_sub = os.path.join(write_root, "_tmp")
        os.makedirs(_tmp_sub, exist_ok=True)
        tempfile.tempdir = _tmp_sub
        import PIL.Image, PIL.ImageDraw, PIL.ImageFont, PIL.ImageFilter, PIL.ImageOps, PIL.ImageSequence
        PIL.Image.init()
        import numpy
    except Exception:
        pass
    try:
        import typing_extensions
    except Exception:
        pass

    _av_mod = None
    _orig_av_open = None
    try:
        import av as _av_loaded
        import av.container
        import av.container.core
        _av_mod = _av_loaded
        _orig_av_open = _av_loaded.container.core.open
    except Exception:
        _av_mod = None
        _orig_av_open = None

    try:
        _max_video_frames = max(4, int(os.environ.get("SANDBOX_MAX_VIDEO_FRAMES", "${DEFAULT_MAX_VIDEO_FRAMES}") or "${DEFAULT_MAX_VIDEO_FRAMES}"))
    except Exception:
        _max_video_frames = ${DEFAULT_MAX_VIDEO_FRAMES}

    for k in ("SANDBOX_WRITE_DIR", "SANDBOX_MEDIA_DIR", "SANDBOX_EXTRA_READ_DIRS", "SANDBOX_MAX_VIDEO_FRAMES"):
        os.environ.pop(k, None)

    BLOCKED_MODS = (
        "ctypes", "_ctypes", "cffi", "_cffi_backend",
        "socket", "_socket", "ssl", "_ssl", "_overlapped",
        "_winapi", "_posixsubprocess", "msvcrt", "winreg", "mmap",
        "multiprocessing", "_multiprocessing", "concurrent.futures.process",
        "urllib.request", "http.client", "http.server", "ftplib", "smtplib",
        "poplib", "imaplib", "telnetlib", "xmlrpc", "webbrowser",
        "sqlite3", "_sqlite3", "pty", "tty", "pdb", "bdb",
        "_testcapi", "_testinternalcapi", "_tkinter", "tkinter", "winsound", "_msi",
        "av.datasets", "av.device",
        "psutil", "_psutil_windows", "_psutil_linux", "_psutil_osx",
        "cpuinfo", "pynvml", "nvidia_smi", "GPUtil", "wmi", "win32api", "win32com", "pythoncom",
    )
    for m in (*BLOCKED_MODS, "subprocess"):
        existing = sys.modules.get(m)
        if existing is not None:
            try:
                existing.__dict__.clear()
            except Exception:
                pass
        sys.modules[m] = None

    # Provide an inert, locked-down subprocess stub so pure-Python libraries with a passive
    # top-level 'import subprocess' (such as pypdf 6.x filters.py) import cleanly, while any
    # process execution or sys.modules pop+reload remains 100% blocked.
    def _build_locked_subprocess_stub():
        import types as _stypes
        stub = _stypes.ModuleType("subprocess")
        stub.__spec__ = None
        stub.PIPE = -1
        stub.STDOUT = -2
        stub.DEVNULL = -3
        stub.CREATE_NO_WINDOW = 0x08000000
        stub.STARTF_USESHOWWINDOW = 1
        stub.SW_HIDE = 0

        class SubprocessError(Exception):
            pass

        class CalledProcessError(SubprocessError):
            def __init__(self, returncode, cmd, output=None, stderr=None):
                self.returncode = returncode
                self.cmd = cmd
                self.output = output
                self.stdout = output
                self.stderr = stderr

        class TimeoutExpired(SubprocessError):
            def __init__(self, cmd, timeout, output=None, stderr=None):
                self.cmd = cmd
                self.timeout = timeout
                self.output = output
                self.stdout = output
                self.stderr = stderr

        class CompletedProcess:
            def __init__(self, args, returncode, stdout=None, stderr=None):
                self.args = args
                self.returncode = returncode
                self.stdout = stdout
                self.stderr = stderr

        class STARTUPINFO:
            def __init__(self, *a, **kw):
                self.dwFlags = 0
                self.wShowWindow = 0

        def _deny_subproc(*a, **kw):
            raise PermissionError("Sandbox security policy: subprocess execution is disabled")

        class Popen:
            def __new__(cls, *a, **kw):
                raise PermissionError("Sandbox security policy: subprocess execution is disabled")

        stub.SubprocessError = SubprocessError
        stub.CalledProcessError = CalledProcessError
        stub.TimeoutExpired = TimeoutExpired
        stub.CompletedProcess = CompletedProcess
        stub.STARTUPINFO = STARTUPINFO
        stub.Popen = Popen
        for _fn in ("run", "call", "check_call", "check_output", "getoutput", "getstatusoutput"):
            setattr(stub, _fn, _deny_subproc)

        def _stub_getattr(name):
            if str(name).startswith("_"):
                raise AttributeError(name)
            raise PermissionError("Sandbox security policy: subprocess execution is disabled")

        stub.__getattr__ = _stub_getattr
        return stub

    sys.modules["subprocess"] = _build_locked_subprocess_stub()
    del _build_locked_subprocess_stub

    BLOCKED_IMPORT_SET = frozenset((*BLOCKED_MODS, "subprocess"))
    BLOCKED_BIN_PREFIXES = (
        "_ctypes", "_socket", "_ssl", "_sqlite3", "_overlapped", "_posixsubprocess",
        "_multiprocessing", "_msi", "winsound", "_tkinter", "_testcapi", "_testinternalcapi",
    )

    def _norm_prefix(p):
        rp = os.path.normcase(os.path.realpath(p))
        return rp if rp.endswith(os.sep) else rp + os.sep

    WRITE_PREFIX = _norm_prefix(write_root)
    WRITE_EXACT = os.path.normcase(write_root)
    READ_PREFIXES = tuple(
        _norm_prefix(p)
        for p in (write_root, media_root, fonts_root, py_prefix, py_base_prefix, *extra_roots)
        if p
    )
    READ_EXACTS = tuple(
        os.path.normcase(p)
        for p in (write_root, media_root, fonts_root, py_prefix, py_base_prefix, user_script, *extra_roots)
        if p
    )

    REALPATH = os.path.realpath
    ABSPATH = os.path.abspath
    NORMCASE = os.path.normcase
    BASENAME = os.path.basename
    FSDECODE = os.fsdecode
    ISINSTANCE = isinstance
    INT_TYPE = int
    STR_BYTES = (str, bytes, os.PathLike)
    IMPORT_ERR = builtins.ImportError

    def _is_read_allowed(raw_path):
        if ISINSTANCE(raw_path, INT_TYPE) or not ISINSTANCE(raw_path, STR_BYTES):
            return False
        s = FSDECODE(raw_path)
        if not s or s.startswith("\\\\\\\\"):
            return False
        rp = NORMCASE(REALPATH(ABSPATH(s)))
        base = BASENAME(rp)
        if base.endswith((".pyd", ".dll")) and base.startswith(BLOCKED_BIN_PREFIXES):
            return False
        if rp in READ_EXACTS:
            return True
        for pref in READ_PREFIXES:
            if rp.startswith(pref):
                return True
        return False

    def _is_write_allowed(raw_path):
        if ISINSTANCE(raw_path, INT_TYPE) or not ISINSTANCE(raw_path, STR_BYTES):
            return False
        s = FSDECODE(raw_path)
        if not s or s.startswith("\\\\\\\\"):
            return False
        rp = NORMCASE(REALPATH(ABSPATH(s)))
        return rp == WRITE_EXACT or rp.startswith(WRITE_PREFIX)

    WRITE_FLAGS = (
        getattr(os, "O_WRONLY", 1)
        | getattr(os, "O_RDWR", 2)
        | getattr(os, "O_APPEND", 8)
        | getattr(os, "O_CREAT", 256)
        | getattr(os, "O_TRUNC", 512)
    )

    _orig_stat = _ll_os.stat
    _orig_lstat = _ll_os.lstat
    _orig_access = _ll_os.access
    _orig_open = _ll_os.open

    def _safe_stat(p, *a, **kw):
        if kw.get("dir_fd") is not None or not _is_read_allowed(p):
            raise PermissionError("Sandbox security policy: stat denied")
        return _orig_stat(p)

    def _safe_lstat(p, *a, **kw):
        if kw.get("dir_fd") is not None or not _is_read_allowed(p):
            raise PermissionError("Sandbox security policy: lstat denied")
        return _orig_lstat(p)

    def _safe_access(p, mode, *a, **kw):
        if kw.get("dir_fd") is not None or not _is_read_allowed(p):
            return False
        return _orig_access(p, mode)

    def _safe_open(p, flags, mode=0o777, *, dir_fd=None):
        if dir_fd is not None or not ISINSTANCE(flags, INT_TYPE):
            raise PermissionError("Sandbox security policy: open denied")
        if flags & WRITE_FLAGS:
            if not _is_write_allowed(p):
                raise PermissionError("Sandbox security policy: write denied")
        else:
            if not _is_read_allowed(p):
                raise PermissionError("Sandbox security policy: read denied")
        return _orig_open(p, flags, mode)

    def _denied_fn(*a, **kw):
        raise PermissionError("Sandbox security policy: operation disabled")

    # Lock down PyAV (av) to read-only Python file streams inside allowed sandbox roots (blocks libavformat C-level network/device protocols & bounds frame decoding)
    if _av_mod is not None and _orig_av_open is not None:
        _vid_budget = [0]
        _FORBIDDEN_PROTO_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://|^(?:pipe|concat|subfile|fd|tcp|udp|rtp|rtsp|rtmp|http|https|ftp|file|crypto|data):", re.I)

        def _open_validated_video_stream(target):
            if target is None or ISINSTANCE(target, INT_TYPE):
                raise PermissionError("Sandbox security policy: invalid video source")
            if hasattr(target, "read") and hasattr(target, "seek"):
                return (target, False)
            if not ISINSTANCE(target, STR_BYTES):
                raise PermissionError("Sandbox security policy: unsupported video source type")
            raw_str = FSDECODE(target).strip()
            if not raw_str or _FORBIDDEN_PROTO_RE.match(raw_str):
                raise PermissionError("Sandbox security policy: network and protocol URIs are disabled in av.open")
            if not _is_read_allowed(raw_str):
                raise PermissionError("Sandbox security policy: video read denied outside session sandbox")
            rp = REALPATH(ABSPATH(raw_str))
            return (builtins.open(rp, "rb"), True)

        class _SafeAvContainer:
            __slots__ = ("_c", "_fh", "_closed")

            def __init__(self, raw_c, fh, owns_fh):
                object.__setattr__(self, "_c", raw_c)
                object.__setattr__(self, "_fh", fh if owns_fh else None)
                object.__setattr__(self, "_closed", False)

            def decode(self, *streams, **kwargs):
                for frame in self._c.decode(*streams, **kwargs):
                    _vid_budget[0] += 1
                    if _vid_budget[0] > _max_video_frames:
                        self.close()
                        raise RuntimeError(
                            f"Sandbox security policy: video frame decode budget exceeded ({_max_video_frames} frames). "
                            "Use av.extract_frame(path, time_sec) or container.seek() for targeted screenshots, "
                            "or dispatch multi-frame GIF tasks via qq_dispatch_task."
                        )
                    yield frame

            def demux(self, *streams, **kwargs):
                return self._c.demux(*streams, **kwargs)

            def seek(self, offset, **kwargs):
                return self._c.seek(offset, **kwargs)

            def close(self):
                if object.__getattribute__(self, "_closed"):
                    return
                object.__setattr__(self, "_closed", True)
                try:
                    self._c.close()
                except Exception:
                    pass
                fh = object.__getattribute__(self, "_fh")
                if fh is not None:
                    try:
                        fh.close()
                    except Exception:
                        pass

            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc_val, exc_tb):
                self.close()
                return False

            def __getattr__(self, name):
                if name.startswith("_") or name in ("mux", "mux_one", "add_stream", "add_stream_from_template", "start_encoding"):
                    raise AttributeError(name)
                return getattr(self._c, name)

        def _safe_av_open(file, mode="r", **kwargs):
            if mode is not None and str(mode) != "r":
                raise PermissionError("Sandbox security policy: av.open only allows read-only mode ('r')")
            for _forbidden_kw in ("options", "container_options", "stream_options", "format"):
                if kwargs.get(_forbidden_kw) is not None:
                    raise PermissionError(f"Sandbox security policy: av.open argument '{_forbidden_kw}' is disabled")
            fh, owns_fh = _open_validated_video_stream(file)
            try:
                raw_c = _orig_av_open(fh, mode="r")
            except Exception:
                if owns_fh:
                    try:
                        fh.close()
                    except Exception:
                        pass
                raise
            return _SafeAvContainer(raw_c, fh, owns_fh)

        def _extract_frame(file, time_sec=0.0):
            if _vid_budget[0] + 1 > _max_video_frames:
                raise RuntimeError(f"Sandbox security policy: video frame decode budget exceeded ({_max_video_frames} frames)")
            fh, owns_fh = _open_validated_video_stream(file)
            raw_c = None
            try:
                raw_c = _orig_av_open(fh, mode="r")
                if not raw_c.streams.video:
                    raise ValueError("Video file contains no decodable video stream")
                t = max(0.0, float(time_sec or 0.0))
                if raw_c.duration:
                    dur = float(raw_c.duration) / float(_av_mod.time_base)
                    if dur > 0.05 and t >= dur:
                        t = max(0.0, dur - 0.05)
                if t > 0:
                    raw_c.seek(int(t * _av_mod.time_base), backward=True, any_frame=False)
                chosen = None
                steps = 0
                for f in raw_c.decode(video=0):
                    chosen = f
                    steps += 1
                    if (f.time is not None and float(f.time) >= t - 0.04) or steps >= 300:
                        break
                if chosen is None:
                    raw_c.seek(0)
                    chosen = next(raw_c.decode(video=0))
                _vid_budget[0] += 1
                img = chosen.to_image()
                rot = int(getattr(chosen, "rotation", 0) or 0) % 360
                if rot:
                    img = img.rotate(rot, expand=True)
                return img
            finally:
                if raw_c is not None:
                    try:
                        raw_c.close()
                    except Exception:
                        pass
                if owns_fh:
                    try:
                        fh.close()
                    except Exception:
                        pass

        def _extract_frames(file, times_sec):
            return [_extract_frame(file, ts) for ts in times_sec]

        for _fn_attr in ("enumerate_input_devices", "enumerate_output_devices"):
            if hasattr(_av_mod, _fn_attr):
                try:
                    setattr(_av_mod, _fn_attr, _denied_fn)
                except Exception:
                    pass
        _av_mod.open = _safe_av_open
        _av_mod.container.open = _safe_av_open
        _av_mod.container.core.open = _safe_av_open
        _av_mod.extract_frame = _extract_frame
        _av_mod.extract_frames = _extract_frames

    for mod in (os, _ll_os):
        try:
            mod.stat = _safe_stat
            mod.lstat = _safe_lstat
            mod.access = _safe_access
            mod.open = _safe_open
            if hasattr(mod, "cpu_count"):
                mod.cpu_count = lambda: 2
            if hasattr(mod, "sched_getaffinity"):
                mod.sched_getaffinity = lambda pid=0: {0, 1}
        except Exception:
            pass
        for fn_name in (
            "system", "popen", "startfile", "kill", "link", "symlink", "chown", "chmod",
            "spawnl", "spawnle", "spawnv", "spawnve", "execl", "execle", "execlp", "execv", "execve", "execvp",
            "_isdir", "_path_exists", "_path_isfile", "_path_isdir", "_path_islink",
        ):
            if hasattr(mod, fn_name):
                if fn_name.startswith("_path_") or fn_name == "_isdir":
                    orig_helper = getattr(mod, fn_name)
                    def _make_safe_helper(fn):
                        def _wrapped(p):
                            if not _is_read_allowed(p):
                                return False
                            return fn(p)
                        return _wrapped
                    try:
                        setattr(mod, fn_name, _make_safe_helper(orig_helper))
                    except Exception:
                        pass
                else:
                    try:
                        setattr(mod, fn_name, _denied_fn)
                    except Exception:
                        pass

    BOOTSTRAP_FILE = NORMCASE(REALPATH(ABSPATH(__file__))) if "__file__" in globals() else ""
    PY_TRUSTED_PREFIXES = tuple(_norm_prefix(p) for p in (py_prefix, py_base_prefix) if p)
    _orig_getframe = getattr(sys, "_getframe", None)

    def _safe_getframe(depth=0):
        if _orig_getframe is None or not ISINSTANCE(depth, INT_TYPE) or depth < 0:
            raise PermissionError("Sandbox security policy: sys._getframe disabled")
        caller = _orig_getframe(1)
        caller_raw = caller.f_code.co_filename if caller is not None else ""
        if not caller_raw or caller_raw.startswith("<") or BASENAME(caller_raw) == "inspect.py":
            raise PermissionError("Sandbox security policy: sys._getframe disabled")
        caller_rp = NORMCASE(REALPATH(ABSPATH(caller_raw)))
        if caller_rp == WRITE_EXACT or caller_rp.startswith(WRITE_PREFIX):
            raise PermissionError("Sandbox security policy: sys._getframe disabled")
        if not any(caller_rp.startswith(pref) for pref in PY_TRUSTED_PREFIXES):
            raise PermissionError("Sandbox security policy: sys._getframe disabled")
        target = _orig_getframe(depth + 1)
        target_raw = target.f_code.co_filename if target is not None else ""
        if target_raw and BOOTSTRAP_FILE and NORMCASE(REALPATH(ABSPATH(target_raw))) == BOOTSTRAP_FILE:
            raise PermissionError("Sandbox security policy: bootstrap frame access denied")
        return target

    if _orig_getframe is not None:
        try:
            sys._getframe = _safe_getframe
        except Exception:
            pass

    for fn_sys in ("_current_frames", "_current_exceptions", "settrace", "setprofile"):
        if hasattr(sys, fn_sys):
            try:
                setattr(sys, fn_sys, _denied_fn)
            except Exception:
                pass

    BLOCKED_EVENT_PREFIXES = (
        "socket.", "urllib.", "http.", "ftplib.", "smtplib.", "poplib.", "imaplib.", "telnetlib.",
        "subprocess.", "ctypes.", "winreg.", "msvcrt.", "sqlite3.", "webbrowser.", "pdb.", "mmap.",
        "os.system", "os.popen", "os.spawn", "os.exec", "os.startfile", "os.kill", "os.fork",
        "os.link", "os.symlink", "os.chmod", "os.chown", "os.putenv", "os.unsetenv",
        "gc.get_objects", "gc.get_referrers", "gc.get_referents",
        "sys._current_frames", "sys._current_exceptions", "object.__subclasses__",
        "cpython.PyEval_SetProfile", "cpython.PyEval_SetTrace", "sys.settrace", "sys.setprofile",
        "cpython._PyImport_LoadDynamicModuleWithSpec", "imp.load_dynamic",
    )

    def _audit_hook(event, args):
        if event == "import":
            mod_name = str(args[0] or "")
            root_mod = mod_name.split(".", 1)[0]
            if mod_name in BLOCKED_IMPORT_SET or root_mod in BLOCKED_IMPORT_SET:
                raise IMPORT_ERR(f"Sandbox security policy: import of '{mod_name}' is disabled")
            return
        if event == "open":
            path_arg, mode_arg, flags_arg = args[0], args[1], args[2]
            is_write = False
            if ISINSTANCE(mode_arg, str) and any(c in mode_arg for c in ("w", "a", "x", "+")):
                is_write = True
            if ISINSTANCE(flags_arg, INT_TYPE) and (flags_arg & WRITE_FLAGS):
                is_write = True
            if is_write:
                if not _is_write_allowed(path_arg):
                    raise PermissionError("Sandbox security policy: write denied")
            else:
                if not _is_read_allowed(path_arg):
                    raise PermissionError("Sandbox security policy: read denied")
            return
        if event in ("os.listdir", "os.scandir"):
            p = args[0] if args else "."
            if p is None:
                p = "."
            if not _is_read_allowed(p):
                raise PermissionError("Sandbox security policy: directory listing denied")
            return
        if event in ("os.mkdir", "os.remove", "os.rmdir", "os.truncate", "shutil.rmtree"):
            p = args[0] if args else ""
            if not _is_write_allowed(p):
                raise PermissionError("Sandbox security policy: mutation outside sandbox denied")
            return
        if event == "os.rename":
            if not _is_write_allowed(args[0]) or not _is_write_allowed(args[1]):
                raise PermissionError("Sandbox security policy: rename outside sandbox denied")
            return
        if event == "os.chdir":
            p = args[0] if args else ""
            if not _is_write_allowed(p):
                raise PermissionError("Sandbox security policy: chdir outside sandbox denied")
            return
        for pref in BLOCKED_EVENT_PREFIXES:
            if event == pref or event.startswith(pref):
                raise PermissionError(f"Sandbox security policy: '{event}' is disabled")

    os.chdir(write_root)
    sys.argv = [user_script] + sys.argv[2:]
    with builtins.open(user_script, "rb") as f:
        code_bytes = f.read()
    compiled = compile(code_bytes, user_script, "exec")

    # Install unremovable CPython audit hook right before returning to clean top-level exec
    sys.addaudithook(_audit_hook)

    g = {"__name__": "__main__", "__file__": user_script, "__builtins__": builtins}
    return (compiled, g, g)

_run_args = _main()
del _main, _ll_os
exec(*_run_args)
`;

export function normalizeSandboxLanguage(raw: unknown): SandboxLanguage | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "javascript" || s === "js" || s === "node") return "javascript";
  if (s === "typescript" || s === "ts") return "typescript";
  if (s === "python" || s === "py" || s === "python3") return "python";
  return null;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      /* ignore */
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
}

function ensureFileWithContent(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let needsWrite = true;
  if (fs.existsSync(filePath)) {
    try {
      const cur = fs.readFileSync(filePath, "utf8");
      if (cur === content) needsWrite = false;
    } catch {
      needsWrite = true;
    }
  }
  if (needsWrite) {
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, filePath);
  }
  return fs.realpathSync(filePath);
}

function resolveExecutableOnPath(rawBin: string): string | null {
  const trimmed = rawBin.trim();
  if (!trimmed) return null;
  if (fs.existsSync(trimmed)) {
    try {
      const st = fs.statSync(trimmed);
      if (st.isFile()) return fs.realpathSync(trimmed);
    } catch {
      // fall through
    }
  }
  if (path.isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    return null;
  }
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? trimmed.toLowerCase().endsWith(".exe")
        ? [""]
        : [".exe", ".cmd", ".bat", ""]
      : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${trimmed}${ext}`);
      try {
        if (!fs.existsSync(candidate)) continue;
        // Skip Windows Store zero-byte app execution alias stubs
        const st = fs.statSync(candidate);
        if (!st.isFile() || (process.platform === "win32" && st.size === 0)) continue;
        if (process.platform !== "win32") {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return fs.realpathSync(candidate);
      } catch {
        continue;
      }
    }
  }
  return null;
}

function measureDirBytesSync(dirPath: string): number {
  let total = 0;
  try {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, ent.name);
      try {
        if (ent.isDirectory()) {
          total += measureDirBytesSync(full);
        } else if (ent.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {
        // ignore transient file error
      }
    }
  } catch {
    // ignore
  }
  return total;
}

export class ScriptSandboxRunner {
  readonly rootDir: string;
  readonly agentHomeDir: string;
  readonly sandboxRootDir: string;
  readonly runtimeHelpersDir: string;
  private lastGcMs = 0;
  private activeRuns = 0;
  private readonly waitQueue: Array<() => void> = [];

  private async acquireRunSlot(): Promise<() => void> {
    if (this.activeRuns < MAX_CONCURRENT_SANDBOX_RUNS) {
      this.activeRuns += 1;
    } else {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve);
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waitQueue.shift();
      if (next) {
        next();
      } else {
        this.activeRuns = Math.max(0, this.activeRuns - 1);
      }
    };
  }

  constructor(opts: { rootDir: string; agentHomeDir?: string; stateDir?: string }) {
    this.rootDir = path.resolve(opts.rootDir);
    this.agentHomeDir = opts.agentHomeDir
      ? path.resolve(opts.agentHomeDir)
      : path.join(this.rootDir, "agent-home");
    this.sandboxRootDir = path.join(this.agentHomeDir, "script_sandbox");
    const baseStateDir = opts.stateDir
      ? path.resolve(opts.stateDir)
      : path.join(this.rootDir, "data", "state");
    this.runtimeHelpersDir = path.join(baseStateDir, "sandbox_runtime");
    fs.mkdirSync(this.sandboxRootDir, { recursive: true });
    fs.mkdirSync(this.runtimeHelpersDir, { recursive: true });
  }

  getScopeSandboxRoot(scopeKey: string): string {
    return path.join(this.sandboxRootDir, scopeToSafeDir(scopeKey));
  }

  private resolveNodeBin(override?: string): string {
    if (override && fs.existsSync(override)) return fs.realpathSync(override);
    if (path.basename(process.execPath).toLowerCase().startsWith("node")) {
      return process.execPath;
    }
    const bundled = path.join(this.rootDir, "runtime", "node", "node.exe");
    if (fs.existsSync(bundled)) return fs.realpathSync(bundled);
    return process.execPath;
  }

  private maybeCleanupExpiredRuns(): void {
    const now = Date.now();
    if (now - this.lastGcMs < GC_MIN_INTERVAL_MS) return;
    this.lastGcMs = now;
    try {
      if (!fs.existsSync(this.sandboxRootDir)) return;
      for (const scopeEntry of fs.readdirSync(this.sandboxRootDir, { withFileTypes: true })) {
        if (!scopeEntry.isDirectory()) continue;
        const scopePath = path.join(this.sandboxRootDir, scopeEntry.name);
        for (const runEntry of fs.readdirSync(scopePath, { withFileTypes: true })) {
          if (
            !runEntry.isDirectory() ||
            !(runEntry.name.startsWith("run_") || runEntry.name.startsWith("direct_"))
          ) {
            continue;
          }
          const runPath = path.join(scopePath, runEntry.name);
          try {
            const st = fs.statSync(runPath);
            if (now - st.mtimeMs > RUN_DIR_TTL_MS) {
              fs.rmSync(runPath, { recursive: true, force: true });
            }
          } catch {
            /* ignore concurrent delete */
          }
        }
      }
    } catch {
      /* ignore GC errors */
    }
  }

  async run(opts: RunSandboxScriptOptions): Promise<RunSandboxScriptResult> {
    const startedMs = Date.now();
    const code = String(opts.code ?? "");
    if (!code.trim()) {
      return {
        ok: false,
        timedOut: false,
        cancelled: false,
        exitCode: null,
        durationMs: 0,
        stdout: "",
        stderr: "",
        runDir: "",
        generatedImages: [],
        otherFiles: [],
        error: "脚本代码 code 不能为空",
      };
    }
    if (code.length > MAX_CODE_CHARS) {
      return {
        ok: false,
        timedOut: false,
        cancelled: false,
        exitCode: null,
        durationMs: 0,
        stdout: "",
        stderr: "",
        runDir: "",
        generatedImages: [],
        otherFiles: [],
        error: `脚本代码过长（上限 ${MAX_CODE_CHARS} 字符）`,
      };
    }

    this.maybeCleanupExpiredRuns();

    const safeScope = scopeToSafeDir(opts.scopeKey);
    const scopeRoot = path.join(this.sandboxRootDir, safeScope);
    const runId = `run_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const runDir = path.join(scopeRoot, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const realRunDir = fs.realpathSync(runDir);

    const scopeMediaDir = path.join(this.agentHomeDir, "media_cache", safeScope);
    const realScopeMediaDir = fs.existsSync(scopeMediaDir) ? fs.realpathSync(scopeMediaDir) : "";

    const inputMap: Record<string, string> = {};
    const inputPaths: string[] = [];
    for (const item of opts.inputMedia ?? []) {
      if (!item.localPath || !fs.existsSync(item.localPath)) continue;
      const rp = fs.realpathSync(item.localPath);
      // 物理隔离二次复核：输入媒体文件必须真实归属当前会话 media_cache/<safeScope> 或当前 script_sandbox/<safeScope>
      const allowedInputRoots = [realScopeMediaDir, fs.realpathSync(scopeRoot)].filter(Boolean);
      const inside = allowedInputRoots.some((root) => {
        const rel = path.relative(root, rp);
        return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
      });
      if (inside) {
        inputMap[item.mediaId] = rp;
        inputPaths.push(rp);
      }
    }

    const realExtraReadRoots: string[] = [];
    for (const r of opts.extraReadRoots ?? []) {
      if (r && fs.existsSync(r)) {
        try {
          realExtraReadRoots.push(fs.realpathSync(r));
        } catch {
          /* ignore */
        }
      }
    }

    const isWin = process.platform === "win32";
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const cleanEnv: Record<string, string> = {
      ...(opts.extraEnv ?? {}),
      ...(isWin
        ? {
            SystemRoot: sysRoot,
            WINDIR: process.env.WINDIR || sysRoot,
            SYSTEMDRIVE: process.env.SYSTEMDRIVE || "C:",
            COMSPEC: process.env.COMSPEC || path.join(sysRoot, "System32", "cmd.exe"),
            PATH: path.join(sysRoot, "System32"),
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
            HOMEDRIVE: "C:",
            HOMEPATH: "\\sandbox",
            USERPROFILE: realRunDir,
            APPDATA: realRunDir,
            LOCALAPPDATA: realRunDir,
            USERNAME: "sandbox",
            USERDOMAIN: "SANDBOX",
            COMPUTERNAME: "SANDBOX",
            LOGONSERVER: "\\\\SANDBOX",
          }
        : {
            PATH: "/usr/local/bin:/usr/bin:/bin",
            TMPDIR: realRunDir,
            USER: "sandbox",
            LOGNAME: "sandbox",
          }),
      HOME: realRunDir,
      TEMP: realRunDir,
      TMP: realRunDir,
      OUTPUT_DIR: realRunDir,
      INPUT_FILES_JSON: JSON.stringify(inputMap),
      INPUT_FILE_PATHS_JSON: JSON.stringify(inputPaths),
      NO_COLOR: "1",
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      PYTHONDONTWRITEBYTECODE: "1",
    };

    let cmd: string;
    let cmdArgs: string[];

    if (opts.language === "javascript" || opts.language === "typescript") {
      const nodeBin = this.resolveNodeBin(opts.nodeBin);
      const lockdownPath = ensureFileWithContent(
        path.join(this.runtimeHelpersDir, "node_lockdown.cjs"),
        NODE_LOCKDOWN_CJS,
      );
      // 写入局部空 package.json，阻止 Node 向上遍历宿主工程 package.json
      fs.writeFileSync(path.join(realRunDir, "package.json"), "{}", "utf8");
      const ext = opts.language === "typescript" ? "ts" : "js";
      const scriptFile = path.join(realRunDir, `_user_script.${ext}`);
      fs.writeFileSync(scriptFile, code, "utf8");

      cmd = nodeBin;
      cmdArgs = [
        "--permission",
        "--no-warnings",
        "--no-addons",
        "--max-old-space-size=256",
        `--allow-fs-read=${realRunDir}`,
        `--allow-fs-read=${lockdownPath}`,
        ...(realScopeMediaDir ? [`--allow-fs-read=${realScopeMediaDir}`] : []),
        ...realExtraReadRoots.map((r) => `--allow-fs-read=${r}`),
        `--allow-fs-write=${realRunDir}`,
        `--require=${lockdownPath}`,
        scriptFile,
      ];
    } else {
      const pyBinRaw = String(opts.pythonBin ?? "").trim();
      const resolvedPy = resolveExecutableOnPath(pyBinRaw) ?? (pyBinRaw === "python" ? resolveExecutableOnPath("python3") : null);
      if (!resolvedPy) {
        return {
          ok: false,
          timedOut: false,
          cancelled: false,
          exitCode: null,
          durationMs: Date.now() - startedMs,
          stdout: "",
          stderr: "",
          runDir: realRunDir,
          generatedImages: [],
          otherFiles: [],
          error: `Python 解释器未找到（配置路径: "${pyBinRaw || "未配置"}"），可改用 javascript 或 typescript 语言执行`,
        };
      }
      const pyBin = resolvedPy;
      const bootstrapPath = ensureFileWithContent(
        path.join(this.runtimeHelpersDir, "python_bootstrap.py"),
        PYTHON_BOOTSTRAP_PY,
      );
      const scriptFile = path.join(realRunDir, "_user_script.py");
      fs.writeFileSync(scriptFile, code, "utf8");

      cleanEnv.SANDBOX_WRITE_DIR = realRunDir;
      cleanEnv.SANDBOX_MAX_VIDEO_FRAMES = String(
        Math.max(4, Math.min(600, Math.floor(opts.maxDecodedVideoFrames ?? DEFAULT_MAX_VIDEO_FRAMES))),
      );
      if (realScopeMediaDir) {
        cleanEnv.SANDBOX_MEDIA_DIR = realScopeMediaDir;
      }
      if (realExtraReadRoots.length > 0) {
        cleanEnv.SANDBOX_EXTRA_READ_DIRS = realExtraReadRoots.join(path.delimiter);
      }

      cmd = pyBin;
      cmdArgs = ["-I", "-B", "-X", "utf8", bootstrapPath, scriptFile];
    }

    const timeoutMs = Math.max(1000, Math.min(60_000, Math.floor(opts.timeoutMs || 15_000)));
    const releaseSlot = await this.acquireRunSlot();

    const execOutcome = await new Promise<{
      exitCode: number | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      cancelled: boolean;
      diskExceeded: boolean;
      spawnError?: string;
    }>((resolve) => {
      let stdoutBuf = Buffer.alloc(0);
      let stderrBuf = Buffer.alloc(0);
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;
      let cancelled = false;
      let diskExceeded = false;
      let settled = false;

      const child = spawn(cmd, cmdArgs, {
        cwd: realRunDir,
        env: cleanEnv,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const finish = (exitCode: number | null, spawnError?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (cancelPoll) clearInterval(cancelPoll);
        clearInterval(diskPoll);
        opts.signal?.removeEventListener("abort", onAbort);

        let stdout = stdoutBuf.toString("utf8");
        let stderr = stderrBuf.toString("utf8");
        if (stdoutTruncated) stdout += "\n...[stdout 已截断，超过 16KB 上限]";
        if (stderrTruncated) stderr += "\n...[stderr 已截断，超过 16KB 上限]";
        resolve({ exitCode, stdout, stderr, timedOut, cancelled, diskExceeded, spawnError });
      };

      const terminateNow = (reason: "timeout" | "cancel" | "disk") => {
        if (settled) return;
        if (reason === "timeout") timedOut = true;
        else if (reason === "disk") diskExceeded = true;
        else cancelled = true;
        killProcessTree(child.pid);
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        // 保底 400ms 后强制收尾，防止句柄残留阻塞事件循环
        setTimeout(() => finish(null), 400).unref();
      };

      const onAbort = () => terminateNow("cancel");
      if (opts.signal?.aborted || opts.isCancelled?.()) {
        terminateNow("cancel");
        return;
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => terminateNow("timeout"), timeoutMs);
      timer.unref();

      const diskPoll = setInterval(() => {
        if (!settled && measureDirBytesSync(realRunDir) > MAX_RUN_DISK_BYTES) {
          terminateNow("disk");
        }
      }, 250);
      diskPoll.unref();

      const cancelPoll = opts.isCancelled
        ? setInterval(() => {
            if (opts.isCancelled?.()) terminateNow("cancel");
          }, 200)
        : null;
      cancelPoll?.unref();

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBuf.length >= MAX_OUTPUT_BYTES) {
          stdoutTruncated = true;
          return;
        }
        const remain = MAX_OUTPUT_BYTES - stdoutBuf.length;
        if (chunk.length > remain) {
          stdoutBuf = Buffer.concat([stdoutBuf, chunk.subarray(0, remain)]);
          stdoutTruncated = true;
        } else {
          stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBuf.length >= MAX_OUTPUT_BYTES) {
          stderrTruncated = true;
          return;
        }
        const remain = MAX_OUTPUT_BYTES - stderrBuf.length;
        if (chunk.length > remain) {
          stderrBuf = Buffer.concat([stderrBuf, chunk.subarray(0, remain)]);
          stderrTruncated = true;
        } else {
          stderrBuf = Buffer.concat([stderrBuf, chunk]);
        }
      });

      child.on("error", (err) => {
        finish(null, err.message);
      });

      child.on("close", (code) => {
        finish(code);
      });
    }).finally(() => {
      releaseSlot();
    });

    const durationMs = Date.now() - startedMs;
    if (execOutcome.diskExceeded) {
      try {
        fs.rmSync(realRunDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      return {
        ok: false,
        timedOut: false,
        cancelled: false,
        exitCode: execOutcome.exitCode,
        durationMs,
        stdout: execOutcome.stdout,
        stderr: execOutcome.stderr,
        runDir: realRunDir,
        generatedImages: [],
        otherFiles: [],
        error: `脚本输出超出 ${Math.round(MAX_RUN_DISK_BYTES / (1024 * 1024))}MB 磁盘配额上限，已被沙箱强制终止并清理`,
      };
    }
    const { generatedImages, otherFiles } = this.collectGeneratedArtifacts(
      realRunDir,
      opts.maxMediaBytes,
    );

    const safeStdout = redactInternalCredentials(execOutcome.stdout);
    const safeStderr = redactInternalCredentials(execOutcome.stderr);

    if (execOutcome.cancelled) {
      return {
        ok: false,
        timedOut: false,
        cancelled: true,
        exitCode: execOutcome.exitCode,
        durationMs,
        stdout: safeStdout,
        stderr: safeStderr,
        runDir: realRunDir,
        generatedImages: [],
        otherFiles: [],
        error: "当前轮次已取消，脚本已终止",
      };
    }

    if (execOutcome.timedOut) {
      return {
        ok: false,
        timedOut: true,
        cancelled: false,
        exitCode: execOutcome.exitCode,
        durationMs,
        stdout: safeStdout,
        stderr: safeStderr,
        runDir: realRunDir,
        generatedImages,
        otherFiles,
        error: `脚本执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒上限），已被沙箱强制终止`,
      };
    }

    if (execOutcome.spawnError) {
      return {
        ok: false,
        timedOut: false,
        cancelled: false,
        exitCode: null,
        durationMs,
        stdout: safeStdout,
        stderr: safeStderr,
        runDir: realRunDir,
        generatedImages: [],
        otherFiles: [],
        error: `沙箱进程启动失败：${execOutcome.spawnError}`,
      };
    }

    const ok = execOutcome.exitCode === 0;
    return {
      ok,
      timedOut: false,
      cancelled: false,
      exitCode: execOutcome.exitCode,
      durationMs,
      stdout: safeStdout,
      stderr: safeStderr,
      runDir: realRunDir,
      generatedImages,
      otherFiles,
      ...(ok ? {} : { error: `脚本退出码非零 (exitCode=${execOutcome.exitCode ?? "null"})` }),
    };
  }

  private collectGeneratedArtifacts(
    realRunDir: string,
    maxMediaBytes: number,
  ): { generatedImages: SandboxGeneratedFile[]; otherFiles: SandboxGeneratedFile[] } {
    const generatedImages: SandboxGeneratedFile[] = [];
    const otherFiles: SandboxGeneratedFile[] = [];
    try {
      const walk = (dir: string, depth: number) => {
        if (depth > 1) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name !== "__pycache__") walk(full, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          if (depth === 0 && INTERNAL_RUN_FILES.has(entry.name)) continue;

          const realFile = fs.realpathSync(full);
          const rel = path.relative(realRunDir, realFile);
          if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;

          const st = fs.statSync(realFile);
          if (st.size <= 0 || st.size > maxMediaBytes) continue;

          // 仅读取头部 16 字节做快速图像魔数校验，避免大文本文件浪费内存
          let header = Buffer.alloc(16);
          let bytesRead = 0;
          const fd = fs.openSync(realFile, "r");
          try {
            bytesRead = fs.readSync(fd, header, 0, 16, 0);
          } finally {
            fs.closeSync(fd);
          }
          header = header.subarray(0, bytesRead);
          const imgExt = st.size > 16 ? detectValidImageBufferExt(header) : null;
          if (imgExt && generatedImages.length < 6) {
            generatedImages.push({
              name: rel.replace(/\\/g, "/"),
              path: realFile,
              sizeBytes: st.size,
              ext: imgExt,
            });
          } else if (!imgExt && otherFiles.length < 10) {
            otherFiles.push({
              name: rel.replace(/\\/g, "/"),
              path: realFile,
              sizeBytes: st.size,
            });
          }
        }
      };
      walk(realRunDir, 0);
    } catch {
      /* ignore scan error */
    }
    return { generatedImages, otherFiles };
  }
}
