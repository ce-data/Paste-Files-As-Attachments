/* global ExtensionAPI, ExtensionCommon, ChromeUtils, Cc, Ci, Cu, Services, IOUtils, PathUtils */

"use strict";

// The paste event (and nsIClipboard) only ever return the first file of a file
// list on the clipboard, because Gecko reads clipboard data at item index 0
// only. This API asks Windows directly for the complete list (CF_HDROP), and
// is also able to put a file list onto the clipboard.

var { AppConstants } = ChromeUtils.importESModule(
  "resource://gre/modules/AppConstants.sys.mjs"
);

try {
  Cu.importGlobalProperties(["File", "IOUtils", "PathUtils"]);
} catch (ex) {
  // Already available.
}

const CF_HDROP = 15;
const QUERY_FILE_COUNT = 0xffffffff;
const OPEN_CLIPBOARD_ATTEMPTS = 5;
const GMEM_MOVEABLE = 0x0002;
const GMEM_ZEROINIT = 0x0040;
const DROPFILES_HEADER_SIZE = 20;
const DROPEFFECT_COPY = 1;
// Folder in the temp directory holding the files put on the clipboard.
const TEMP_FOLDER_NAME = "paste-files-as-attachments-clipboard";

function withWindowsClipboard(callback) {
  const { ctypes } = ChromeUtils.importESModule(
    "resource://gre/modules/ctypes.sys.mjs"
  );
  const user32 = ctypes.open("user32.dll");
  const shell32 = ctypes.open("shell32.dll");
  const kernel32 = ctypes.open("kernel32.dll");
  try {
    const abi = ctypes.winapi_abi;
    const api = {
      ctypes,
      IsClipboardFormatAvailable: user32.declare(
        "IsClipboardFormatAvailable",
        abi,
        ctypes.int32_t,
        ctypes.uint32_t
      ),
      OpenClipboard: user32.declare(
        "OpenClipboard",
        abi,
        ctypes.int32_t,
        ctypes.voidptr_t
      ),
      CloseClipboard: user32.declare("CloseClipboard", abi, ctypes.int32_t),
      EmptyClipboard: user32.declare("EmptyClipboard", abi, ctypes.int32_t),
      GetClipboardData: user32.declare(
        "GetClipboardData",
        abi,
        ctypes.voidptr_t,
        ctypes.uint32_t
      ),
      SetClipboardData: user32.declare(
        "SetClipboardData",
        abi,
        ctypes.voidptr_t,
        ctypes.uint32_t,
        ctypes.voidptr_t
      ),
      RegisterClipboardFormatW: user32.declare(
        "RegisterClipboardFormatW",
        abi,
        ctypes.uint32_t,
        ctypes.char16_t.ptr
      ),
      DragQueryFileW: shell32.declare(
        "DragQueryFileW",
        abi,
        ctypes.uint32_t,
        ctypes.voidptr_t,
        ctypes.uint32_t,
        ctypes.char16_t.ptr,
        ctypes.uint32_t
      ),
      GlobalAlloc: kernel32.declare(
        "GlobalAlloc",
        abi,
        ctypes.voidptr_t,
        ctypes.uint32_t,
        ctypes.size_t
      ),
      GlobalLock: kernel32.declare(
        "GlobalLock",
        abi,
        ctypes.voidptr_t,
        ctypes.voidptr_t
      ),
      GlobalUnlock: kernel32.declare(
        "GlobalUnlock",
        abi,
        ctypes.int32_t,
        ctypes.voidptr_t
      ),
      GlobalFree: kernel32.declare(
        "GlobalFree",
        abi,
        ctypes.voidptr_t,
        ctypes.voidptr_t
      ),
    };
    return callback(api);
  } finally {
    user32.close();
    shell32.close();
    kernel32.close();
  }
}

function openClipboard(api, hwnd) {
  // Another process may hold the clipboard for a moment.
  for (let i = 0; i < OPEN_CLIPBOARD_ATTEMPTS; i++) {
    if (api.OpenClipboard(hwnd)) {
      return true;
    }
  }
  return false;
}

function readWindowsClipboardFilePaths() {
  return withWindowsClipboard(api => {
    const paths = [];
    if (!api.IsClipboardFormatAvailable(CF_HDROP) || !openClipboard(api, null)) {
      return paths;
    }
    try {
      // The handle is owned by the clipboard and must not be freed.
      const hDrop = api.GetClipboardData(CF_HDROP);
      if (hDrop.isNull()) {
        return paths;
      }
      const count = api.DragQueryFileW(hDrop, QUERY_FILE_COUNT, null, 0);
      for (let i = 0; i < count; i++) {
        const length = api.DragQueryFileW(hDrop, i, null, 0);
        if (!length) {
          continue;
        }
        const buffer = api.ctypes.char16_t.array(length + 1)();
        api.DragQueryFileW(hDrop, i, buffer, length + 1);
        paths.push(buffer.readString());
      }
    } finally {
      api.CloseClipboard();
    }
    return paths;
  });
}

// Allocates a global memory block holding the given bytes. The block is owned
// by the clipboard after a successful SetClipboardData().
function allocGlobal(api, bytes) {
  const handle = api.GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.length);
  if (handle.isNull()) {
    throw new Error("GlobalAlloc failed");
  }
  const pointer = api.GlobalLock(handle);
  if (pointer.isNull()) {
    api.GlobalFree(handle);
    throw new Error("GlobalLock failed");
  }
  const target = api.ctypes.cast(
    pointer,
    api.ctypes.uint8_t.array(bytes.length).ptr
  ).contents;
  for (let i = 0; i < bytes.length; i++) {
    target[i] = bytes[i];
  }
  api.GlobalUnlock(handle);
  return handle;
}

// Builds a DROPFILES structure followed by the double-null-terminated list of
// wide-character paths.
function buildDropFiles(paths) {
  const list = paths.join("\0") + "\0\0";
  const bytes = new Uint8Array(DROPFILES_HEADER_SIZE + list.length * 2);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, DROPFILES_HEADER_SIZE, true); // pFiles
  view.setUint32(16, 1, true); // fWide
  for (let i = 0; i < list.length; i++) {
    view.setUint16(DROPFILES_HEADER_SIZE + i * 2, list.charCodeAt(i), true);
  }
  return bytes;
}

function getNativeWindowHandle(ctypes) {
  try {
    const win = Services.wm.getMostRecentWindow(null);
    const handle = win.docShell.treeOwner.QueryInterface(Ci.nsIBaseWindow)
      .nativeHandle;
    return ctypes.voidptr_t(ctypes.UInt64(handle));
  } catch (ex) {
    return null;
  }
}

function writeWindowsClipboardFilePaths(paths) {
  return withWindowsClipboard(api => {
    if (!openClipboard(api, getNativeWindowHandle(api.ctypes))) {
      return false;
    }
    try {
      api.EmptyClipboard();
      const dropFiles = allocGlobal(api, buildDropFiles(paths));
      if (api.SetClipboardData(CF_HDROP, dropFiles).isNull()) {
        api.GlobalFree(dropFiles);
        return false;
      }
      // Tell the paste target to copy the files, not to move them.
      const effectFormat = api.RegisterClipboardFormatW("Preferred DropEffect");
      if (effectFormat) {
        const effect = allocGlobal(
          api,
          new Uint8Array([DROPEFFECT_COPY, 0, 0, 0])
        );
        if (api.SetClipboardData(effectFormat, effect).isNull()) {
          api.GlobalFree(effect);
        }
      }
      return true;
    } finally {
      api.CloseClipboard();
    }
  });
}

function getTempFolderPath() {
  return PathUtils.join(PathUtils.tempDir, TEMP_FOLDER_NAME);
}

function sanitizeFileName(name) {
  let sanitized = `${name}`
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/, "");
  return sanitized || "attachment";
}

function makeUniqueFileName(name, usedNames) {
  let candidate = name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; usedNames.has(candidate.toLowerCase()); i++) {
    candidate = `${base} (${i})${extension}`;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

var ClipboardFiles = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {}

  onShutdown(isAppShutdown) {
    // Remove the files written for the clipboard.
    try {
      const folder = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
      folder.initWithPath(getTempFolderPath());
      if (folder.exists()) {
        folder.remove(true);
      }
    } catch (ex) {
      // Files may still be in use.
    }
  }

  getAPI(context) {
    return {
      ClipboardFiles: {
        async getFiles() {
          if (AppConstants.platform != "win") {
            return [];
          }
          const files = [];
          for (const path of readWindowsClipboardFilePaths()) {
            try {
              const nsFile = Cc["@mozilla.org/file/local;1"].createInstance(
                Ci.nsIFile
              );
              nsFile.initWithPath(path);
              // Folders cannot be attached.
              if (!nsFile.exists() || nsFile.isDirectory()) {
                continue;
              }
              files.push(await File.createFromNsIFile(nsFile));
            } catch (ex) {
              console.error(`ClipboardFiles: skipping "${path}"`, ex);
            }
          }
          return files;
        },

        async setFiles(files) {
          if (AppConstants.platform != "win" || !files.length) {
            return false;
          }
          // The clipboard only holds paths, so the files have to exist on
          // disk. Each call gets its own folder, older ones are removed.
          const parent = getTempFolderPath();
          await IOUtils.remove(parent, {
            recursive: true,
            ignoreAbsent: true,
          }).catch(() => {});
          const folder = PathUtils.join(parent, `${Date.now()}`);
          await IOUtils.makeDirectory(folder, { createAncestors: true });

          const usedNames = new Set();
          const paths = [];
          for (const file of files) {
            const name = makeUniqueFileName(
              sanitizeFileName(file.name),
              usedNames
            );
            const path = PathUtils.join(folder, name);
            await IOUtils.write(path, new Uint8Array(await file.arrayBuffer()));
            paths.push(path);
          }
          return writeWindowsClipboardFilePaths(paths);
        },
      },
    };
  }
};
