/* global ExtensionAPI, ExtensionCommon, ChromeUtils, Cc, Ci, Cu, Services, IOUtils, PathUtils */

"use strict";

// The paste event (and nsIClipboard) only ever return the first file of a file
// list on the clipboard, because Gecko reads clipboard data at item index 0
// only. This API asks Windows directly for the complete list (CF_HDROP), and
// is also able to put a file list onto the clipboard.

var { AppConstants } = ChromeUtils.importESModule(
  "resource://gre/modules/AppConstants.sys.mjs"
);
var { ExtensionSupport } = ChromeUtils.importESModule(
  "resource:///modules/ExtensionSupport.sys.mjs"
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
// Folder in the temp directory holding the files put on the clipboard and the
// archives created from pasted folders.
const TEMP_FOLDER_NAME = "paste-files-as-attachments";
const TEMP_CLIPBOARD_FOLDER_NAME = "clipboard";
const TEMP_ARCHIVE_FOLDER_NAME = "archives";
// PR_RDWR | PR_CREATE_FILE | PR_TRUNCATE
const ZIP_OPEN_FLAGS = 0x04 | 0x08 | 0x20;
const COMPOSE_WINDOW_URL =
  "chrome://messenger/content/messengercompose/messengercompose.xhtml";
const FILE_FLAVOR = "application/x-moz-file";
// Windows displaying messages: the main window and the standalone message
// window. The message itself is shown in a nested about:message document.
const MESSAGE_WINDOW_URLS = [
  "chrome://messenger/content/messenger.xhtml",
  "chrome://messenger/content/messageWindow.xhtml",
];
const MESSAGE_DOCUMENT_URL = "about:message";
// Windows with the copy key listener installed, and their listener.
const messageWindowListeners = new Map();
// Listeners of the onCopyRequested event.
const copyRequestListeners = new Set();
// Compose windows with the drop listeners installed, and their listeners.
const composeWindowListeners = new Map();
// Number of running archive operations per compose window.
const busyWindows = new Map();
// Set on startup, used to look up localized texts.
let gExtension = null;

// Packing a large folder takes a while: show a text and an indeterminate
// progress bar in the status bar of the compose window, and a busy cursor.
// Returns a function, which ends the indication.
function showArchiveProgress(win, folderName) {
  if (!win || win.closed) {
    return () => {};
  }
  let text = "";
  try {
    text = gExtension.localeData.localizeMessage("statusZippingFolder", [
      folderName,
    ]);
  } catch (ex) {
    console.error(ex);
  }
  const statusText = win.document.getElementById("statusText");
  const progressMeter = win.document.getElementById("compose-progressmeter");
  try {
    busyWindows.set(win, (busyWindows.get(win) || 0) + 1);
    if (statusText) {
      statusText.textContent = text;
    }
    if (progressMeter) {
      progressMeter.removeAttribute("value");
      progressMeter.hidden = false;
    }
    win.setCursor("progress");
  } catch (ex) {
    console.error(ex);
  }
  return () => {
    try {
      const count = (busyWindows.get(win) || 1) - 1;
      if (count > 0) {
        busyWindows.set(win, count);
        return;
      }
      busyWindows.delete(win);
      if (win.closed) {
        return;
      }
      win.setCursor("auto");
      // Leave the status bar alone, if something else took it over.
      if (statusText && statusText.textContent == text) {
        statusText.textContent = "";
        if (progressMeter) {
          progressMeter.hidden = true;
          progressMeter.value = 0;
        }
      }
    } catch (ex) {
      console.error(ex);
    }
  };
}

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

// Packs the given folder (including the folder itself as the root entry) into
// the given zip file. Resolves to the number of files added.
function zipFolder(folder, zipFile) {
  const zipWriter = Cc["@mozilla.org/zipwriter;1"].createInstance(
    Ci.nsIZipWriter
  );
  zipWriter.open(zipFile, ZIP_OPEN_FLAGS);
  let fileCount = 0;
  const addFolder = (current, prefix) => {
    zipWriter.addEntryDirectory(prefix, current.lastModifiedTime * 1000, true);
    for (const entry of current.directoryEntries) {
      if (entry.isSymlink()) {
        continue;
      }
      if (entry.isDirectory()) {
        addFolder(entry, `${prefix}${entry.leafName}/`);
      } else if (entry.isFile()) {
        zipWriter.addEntryFile(
          `${prefix}${entry.leafName}`,
          Ci.nsIZipWriter.COMPRESSION_DEFAULT,
          entry,
          true
        );
        fileCount++;
      }
    }
  };
  try {
    addFolder(folder, `${folder.leafName}/`);
  } catch (ex) {
    zipWriter.close();
    throw ex;
  }
  return new Promise((resolve, reject) => {
    zipWriter.processQueue(
      {
        onStartRequest() {},
        onStopRequest(request, status) {
          zipWriter.close();
          if (status == 0) {
            resolve(fileCount);
          } else {
            reject(new Error(`Creating the archive failed: ${status}`));
          }
        },
      },
      null
    );
  });
}

// Folders cannot be attached, so they are packed into a zip archive, which is
// kept in the temp directory until the application quits. Returns null for a
// folder without files.
async function createFolderArchiveFile(folder, archiveFolderPath, win) {
  await IOUtils.makeDirectory(archiveFolderPath, { createAncestors: true });
  const zipFile = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  zipFile.initWithPath(
    PathUtils.join(archiveFolderPath, `${folder.leafName}.zip`)
  );
  const endProgress = showArchiveProgress(win, folder.leafName);
  let fileCount;
  try {
    // Let the window paint the progress indication first.
    await new Promise(resolve =>
      ChromeUtils.idleDispatch(resolve, { timeout: 50 })
    );
    fileCount = await zipFolder(folder, zipFile);
  } finally {
    endProgress();
  }
  if (!fileCount) {
    zipFile.remove(false);
    return null;
  }
  return zipFile;
}

async function createFolderArchive(folder, archiveFolderPath, win) {
  const zipFile = await createFolderArchiveFile(
    folder,
    archiveFolderPath,
    win
  );
  return zipFile
    ? File.createFromNsIFile(zipFile, { type: "application/zip" })
    : null;
}

// Returns the folders and the number of files of a drag-and-drop operation.
function getDraggedEntries(dataTransfer) {
  const folders = [];
  let fileCount = 0;
  if (!dataTransfer) {
    return { folders, fileCount };
  }
  for (let i = 0; i < dataTransfer.mozItemCount; i++) {
    if (!dataTransfer.mozTypesAt(i).contains(FILE_FLAVOR)) {
      continue;
    }
    try {
      const data = dataTransfer.mozGetDataAt(FILE_FLAVOR, i);
      if (!(data instanceof Ci.nsIFile)) {
        continue;
      }
      if (data.isDirectory()) {
        folders.push(data);
      } else if (data.isFile()) {
        fileCount++;
      }
    } catch (ex) {
      // Not accessible, ignore the entry.
    }
  }
  return { folders, fileCount };
}

// Thunderbird ignores folders dropped onto the compose window. Attach each of
// them as a zip archive, the dropped files are still handled by Thunderbird.
async function attachDroppedFolders(win, folders) {
  const archiveFolderPath = PathUtils.join(
    getTempFolderPath(),
    TEMP_ARCHIVE_FOLDER_NAME,
    `${Date.now()}`
  );
  const attachments = [];
  for (let i = 0; i < folders.length; i++) {
    try {
      const zipFile = await createFolderArchiveFile(
        folders[i],
        PathUtils.join(archiveFolderPath, `${i}`),
        win
      );
      if (zipFile) {
        attachments.push(win.FileToAttachment(zipFile));
      }
    } catch (ex) {
      console.error(`ClipboardFiles: skipping "${folders[i].path}"`, ex);
    }
  }
  if (attachments.length && !win.closed) {
    await win.AddAttachments(attachments);
  }
}

function installDropListeners(win) {
  if (composeWindowListeners.has(win)) {
    return;
  }
  const isFromOutside = () => {
    // Drags started inside the compose window never carry folders.
    try {
      return !win.gDragService.getCurrentSession()?.sourceNode;
    } catch (ex) {
      return true;
    }
  };
  const listeners = {
    // Thunderbird only accepts a drag carrying at least one file, so a drag
    // of folders alone has to be accepted here.
    dragover(event) {
      if (!isFromOutside()) {
        return;
      }
      const { folders, fileCount } = getDraggedEntries(event.dataTransfer);
      if (folders.length && !fileCount) {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
      }
    },
    drop(event) {
      if (!isFromOutside()) {
        return;
      }
      const { folders, fileCount } = getDraggedEntries(event.dataTransfer);
      if (!folders.length) {
        return;
      }
      if (!fileCount) {
        // Nothing left for Thunderbird or the editor to handle.
        event.preventDefault();
        event.stopPropagation();
      }
      attachDroppedFolders(win, folders).catch(console.error);
    },
  };
  for (const [type, listener] of Object.entries(listeners)) {
    win.addEventListener(type, listener, true);
  }
  composeWindowListeners.set(win, listeners);
  win.addEventListener(
    "unload",
    () => composeWindowListeners.delete(win),
    { once: true }
  );
}

// Thunderbird has no copy command for the attachment list of a displayed
// message. Report Ctrl+C (Cmd+C on macOS) pressed there, together with the
// selected attachments, so the background script can copy them.
function installCopyKeyListener(win) {
  if (messageWindowListeners.has(win)) {
    return;
  }
  const listener = event => {
    const accelKey =
      AppConstants.platform == "macosx" ? event.metaKey : event.ctrlKey;
    if (
      !accelKey ||
      event.altKey ||
      event.shiftKey ||
      event.key.toLowerCase() != "c" ||
      !copyRequestListeners.size
    ) {
      return;
    }
    const target = event.composedTarget || event.target;
    if (target?.ownerDocument?.URL != MESSAGE_DOCUMENT_URL) {
      return;
    }
    const list = target.closest?.("#attachmentList");
    if (!list) {
      return;
    }
    // In the order of the list, not in the order of selecting.
    const partNames = [...list.selectedItems]
      .sort((a, b) => list.getIndexOfItem(a) - list.getIndexOfItem(b))
      .map(item => item.attachment?.partID)
      .filter(Boolean);
    if (!partNames.length) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    for (const fire of copyRequestListeners) {
      fire.async(partNames);
    }
  };
  win.addEventListener("keydown", listener, true);
  messageWindowListeners.set(win, listener);
  win.addEventListener(
    "unload",
    () => messageWindowListeners.delete(win),
    { once: true }
  );
}

function removeCopyKeyListeners() {
  for (const [win, listener] of messageWindowListeners) {
    try {
      win.removeEventListener("keydown", listener, true);
    } catch (ex) {
      // Window is gone.
    }
  }
  messageWindowListeners.clear();
}

function removeDropListeners() {
  for (const [win, listeners] of composeWindowListeners) {
    for (const [type, listener] of Object.entries(listeners)) {
      try {
        win.removeEventListener(type, listener, true);
      } catch (ex) {
        // Window is gone.
      }
    }
  }
  composeWindowListeners.clear();
}

var ClipboardFiles = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {
    gExtension = this.extension;
    ExtensionSupport.registerWindowListener(this.windowListenerId, {
      chromeURLs: [COMPOSE_WINDOW_URL],
      onLoadWindow: installDropListeners,
    });
    ExtensionSupport.registerWindowListener(this.copyKeyListenerId, {
      chromeURLs: MESSAGE_WINDOW_URLS,
      onLoadWindow: installCopyKeyListener,
    });
  }

  get copyKeyListenerId() {
    return `${this.extension.id}-copy-key`;
  }

  get windowListenerId() {
    return `${this.extension.id}-drop-folders`;
  }

  onShutdown(isAppShutdown) {
    ExtensionSupport.unregisterWindowListener(this.windowListenerId);
    removeDropListeners();
    ExtensionSupport.unregisterWindowListener(this.copyKeyListenerId);
    removeCopyKeyListeners();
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
        onCopyRequested: new ExtensionCommon.EventManager({
          context,
          name: "ClipboardFiles.onCopyRequested",
          register: fire => {
            copyRequestListeners.add(fire);
            return () => copyRequestListeners.delete(fire);
          },
        }).api(),

        async getFiles(tabId) {
          if (AppConstants.platform != "win") {
            return { files: [], pathCount: 0 };
          }
          gExtension = context.extension;
          // The compose window, which shows the progress of packing folders.
          let win = null;
          try {
            win =
              tabId == null
                ? Services.wm.getMostRecentWindow("msgcompose")
                : context.extension.tabManager.get(tabId).nativeTab;
          } catch (ex) {
            console.error(ex);
          }
          const files = [];
          const paths = readWindowsClipboardFilePaths();
          // Each paste gets its own folder for archives of pasted folders.
          const archiveFolderPath = PathUtils.join(
            getTempFolderPath(),
            TEMP_ARCHIVE_FOLDER_NAME,
            `${Date.now()}`
          );
          for (let i = 0; i < paths.length; i++) {
            const path = paths[i];
            try {
              const nsFile = Cc["@mozilla.org/file/local;1"].createInstance(
                Ci.nsIFile
              );
              nsFile.initWithPath(path);
              if (!nsFile.exists()) {
                continue;
              }
              if (nsFile.isDirectory()) {
                const archive = await createFolderArchive(
                  nsFile,
                  PathUtils.join(archiveFolderPath, `${i}`),
                  win
                );
                if (archive) {
                  files.push(archive);
                }
                continue;
              }
              files.push(await File.createFromNsIFile(nsFile));
            } catch (ex) {
              console.error(`ClipboardFiles: skipping "${path}"`, ex);
            }
          }
          return { files, pathCount: paths.length };
        },

        async setFiles(files) {
          if (AppConstants.platform != "win" || !files.length) {
            return false;
          }
          // The clipboard only holds paths, so the files have to exist on
          // disk. Each call gets its own folder, older ones are removed.
          const parent = PathUtils.join(
            getTempFolderPath(),
            TEMP_CLIPBOARD_FOLDER_NAME
          );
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
